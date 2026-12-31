package org.simbridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.mojang.logging.LogUtils;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.protocol.PacketFlow;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.fml.ModList;
import net.neoforged.fml.common.Mod;
import net.neoforged.fml.loading.FMLEnvironment;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.event.server.ServerStartedEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
import net.neoforged.neoforge.network.registration.NetworkRegistry;
import net.neoforged.neoforge.network.registration.PayloadRegistration;
import org.slf4j.Logger;

import java.io.IOException;
import java.lang.reflect.Field;
import java.util.Comparator;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;

@Mod("simbridge")
public final class SimBridge {
    static final Logger LOG = LogUtils.getLogger();
    private SimBridgeWebSocketServer endpoint;
    private CompletableFuture<JsonObject> stopped;

    public SimBridge() {
        NeoForge.EVENT_BUS.addListener(this::start);
        NeoForge.EVENT_BUS.addListener(this::stop);
        if (FMLEnvironment.dist.isClient()) {
            try {
                Class.forName("org.simbridge.JeiDumpSupport")
                        .getDeclaredMethod("registerClient")
                        .invoke(null);
            } catch (ReflectiveOperationException | LinkageError | RuntimeException e) {
                LOG.warn("SIM-Bridge client JEI hook unavailable: {}", e.toString());
            }
        }
    }

    private static String setting(String key, String fallback) {
        String name = "sim.bridge." + key;
        String value = System.getProperty(name);
        if (value == null) value = System.getenv(name.replace('.', '_').toUpperCase(Locale.ROOT));
        return value == null ? fallback : value.trim();
    }

    private void start(ServerStartedEvent event) {
        MinecraftServer server = event.getServer();
        try {
            String host = setting("host", "127.0.0.1");
            int port = Integer.parseInt(setting("port", "4319"));
            String player = setting("player", "SIMCompanion");
            if (host.isBlank() || port < 1 || port > 65535 || player.isBlank())
                throw new IllegalArgumentException("Invalid sim.bridge host, port or player");
            var shutdown = new CompletableFuture<JsonObject>();
            stopped = shutdown;
            BridgeRpc rpc = new BridgeRpc((method, params) -> {
                if (shutdown.isDone()) throw new BridgeRpc.Failure("Server stopping");
                return server.submit(() -> {
                    if (shutdown.isDone() || !server.isSameThread()) throw new BridgeRpc.Failure("Server stopping");
                    try {
                        return dispatch(server, player, method, params);
                    } catch (BridgeRpc.Failure e) {
                        throw e;
                    } catch (RuntimeException | LinkageError e) {
                        LOG.error("SIM-Bridge failed handling {}", method, e);
                        throw new BridgeRpc.Failure(-32603, "Internal error");
                    }
                }).applyToEither(shutdown, value -> value).join();
            });
            endpoint = new SimBridgeWebSocketServer(host, port, rpc::reply);
            LOG.info("SIM-Bridge v1 listening on {}:{} for {}", host, port, player);
            if (!host.equals("127.0.0.1")) LOG.warn("SIM-Bridge is unauthenticated. Only use on a trusted loopback interface!");
        } catch (IOException | IllegalArgumentException e) {
            LOG.error("SIM-Bridge disabled: cannot start listener", e);
        }
    }

    private void stop(ServerStoppingEvent event) {
        if (stopped != null) stopped.completeExceptionally(new BridgeRpc.Failure("Server stopping"));
        if (endpoint != null) endpoint.close();
        endpoint = null;
    }

    private static JsonObject dispatch(MinecraftServer server, String username, String method, JsonObject params) {
        if (method.equals("bridge.handshake") || method.equals("registry.snapshot")) {
            JsonArray mods = new JsonArray();
            ModList.get().getMods().stream().map(mod -> mod.getModId()).distinct().sorted().forEach(mods::add);
            JsonObject result = new JsonObject();
            result.add("loadedMods", mods);
            if (method.equals("bridge.handshake")) {
                result.addProperty("protocolVersion", 1);
                result.addProperty("machineInspection", true);
                result.addProperty("machineConfiguration", true);
                result.addProperty("snapshotExport", true);
                result.addProperty("catalogExport", true);
                result.addProperty("worldTopologyExport", true);
                JsonObject channels = networkChannels();
                if (channels != null) result.add("networkChannels", channels);
            } else {
                RegistrySnapshot.fill(server, result);
            }
            return result;
        }
        if (method.equals("catalog.export")) return CatalogExport.export(server, params);
        ServerPlayer player = server.getPlayerList().getPlayerByName(username);
        if (player == null || player.isRemoved() || !player.isAlive()) throw new BridgeRpc.Failure("Player unavailable");
        if (method.equals("world.interact_face")) return FaceInteraction.use(player, params);
        if (method.equals("machine.inspect")) return MachineInspect.inspect(player, params);
        if (method.equals("machine.configure")) return MachineSideConfig.configure(player, params);
        if (method.equals("snapshot.export")) return SnapshotExport.export(player, params);
        if (method.equals("world_topology.export")) return WorldTopologyExport.export(player, params);
        return Windows.handle(player, method, params);
    }

    private static JsonObject networkChannels() {
        try {
            Field field = NetworkRegistry.class.getDeclaredField("PAYLOAD_REGISTRATIONS");
            field.setAccessible(true);
            @SuppressWarnings("unchecked")
            Map<ConnectionProtocol, Map<ResourceLocation, PayloadRegistration<?>>> regs =
                    (Map<ConnectionProtocol, Map<ResourceLocation, PayloadRegistration<?>>>) field.get(null);
            JsonObject out = new JsonObject();
            out.add("configuration", protocolChannels(regs.get(ConnectionProtocol.CONFIGURATION)));
            out.add("play", protocolChannels(regs.get(ConnectionProtocol.PLAY)));
            return out;
        } catch (ReflectiveOperationException | RuntimeException e) {
            LOG.warn("Could not read NeoForge payload registrations: {}", e.toString());
            return null;
        }
    }

    private static JsonArray protocolChannels(Map<ResourceLocation, PayloadRegistration<?>> map) {
        JsonArray arr = new JsonArray();
        if (map == null) return arr;
        map.entrySet().stream()
                .sorted(Map.Entry.comparingByKey(Comparator.comparing(ResourceLocation::toString)))
                .forEach(entry -> {
                    PayloadRegistration<?> reg = entry.getValue();
                    JsonObject item = new JsonObject();
                    item.addProperty("id", reg.id().toString());
                    item.addProperty("version", reg.version());
                    reg.flow().ifPresent(f -> item.addProperty("flow", f == PacketFlow.SERVERBOUND ? 0 : 1));
                    item.addProperty("optional", reg.optional());
                    arr.add(item);
                });
        return arr;
    }
}
