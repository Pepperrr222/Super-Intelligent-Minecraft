package org.simbridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.mojang.logging.LogUtils;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.fml.ModList;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.event.server.ServerStartedEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
import org.slf4j.Logger;

import java.io.IOException;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;

@Mod("simbridge")
public final class SimBridge {
    static final Logger LOG = LogUtils.getLogger();
    private SimBridgeWebSocketServer endpoint;
    private CompletableFuture<JsonObject> stopped;

    public SimBridge() {
        NeoForge.EVENT_BUS.addListener(this::start);
        NeoForge.EVENT_BUS.addListener(this::stop);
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
            if (method.equals("bridge.handshake")) result.addProperty("protocolVersion", 1);
            else RegistrySnapshot.fill(server, result);
            return result;
        }
        ServerPlayer player = server.getPlayerList().getPlayerByName(username);
        if (player == null || player.isRemoved() || !player.isAlive()) throw new BridgeRpc.Failure("Player unavailable");
        if (method.equals("world.interact_face")) return FaceInteraction.use(player, params);
        return Windows.handle(player, method, params);
    }
}
