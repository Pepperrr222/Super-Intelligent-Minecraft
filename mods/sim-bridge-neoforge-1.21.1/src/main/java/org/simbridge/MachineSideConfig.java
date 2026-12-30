package org.simbridge;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.phys.Vec3;

import java.lang.reflect.Method;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** Reflection-based reader/writer for Mekanism TileComponentConfig (ISideConfiguration). */
final class MachineSideConfig {
    private static final double CONFIG_MAX_DISTANCE_SQR = 6.5 * 6.5;

    static JsonObject read(BlockEntity entity) {
        if (entity == null) return null;
        try {
            Object config = invokeNoArg(entity, "getConfig");
            if (config == null || !config.getClass().getName().equals("mekanism.common.tile.component.TileComponentConfig")) {
                return null;
            }
            Object dirObj = invokeNoArg(entity, "getDirection");
            if (!(dirObj instanceof Direction tileFacing)) return null;
            ClassLoader cl = config.getClass().getClassLoader();
            Class<?> relSideClass = Class.forName("mekanism.api.RelativeSide", false, cl);
            Method fromDirections = relSideClass.getMethod("fromDirections", Direction.class, Direction.class);
            Method getTransmissions = config.getClass().getMethod("getTransmissions");
            Method getConfig = config.getClass().getMethod("getConfig",
                    Class.forName("mekanism.common.lib.transmitter.TransmissionType", false, cl));
            List<?> transmissions = (List<?>) getTransmissions.invoke(config);
            if (transmissions == null || transmissions.isEmpty()) return null;

            JsonObject out = new JsonObject();
            for (Object trans : transmissions) {
                Object info = getConfig.invoke(config, trans);
                if (info == null) continue;
                String key = ((Enum<?>) trans).name().toLowerCase(Locale.ROOT);
                JsonObject entry = new JsonObject();
                entry.addProperty("canEject", Boolean.TRUE.equals(invokeNoArg(info, "canEject")));
                entry.addProperty("ejecting", Boolean.TRUE.equals(invokeNoArg(info, "isEjecting")));
                JsonObject sides = new JsonObject();
                Method getDataType = info.getClass().getMethod("getDataType", relSideClass);
                for (Direction worldDir : Direction.values()) {
                    Object rel = fromDirections.invoke(null, tileFacing, worldDir);
                    Object dt = getDataType.invoke(info, rel);
                    String mode = dt instanceof Enum<?> e ? e.name().toLowerCase(Locale.ROOT) : "none";
                    sides.addProperty(worldDir.getName(), mode);
                }
                entry.add("sides", sides);
                out.add(key, entry);
            }
            return out.size() > 0 ? out : null;
        } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) {
            return null;
        }
    }

    static JsonObject configure(ServerPlayer player, JsonObject params) {
        ServerLevel level = player.serverLevel();
        if (params.has("dimension")
                && !level.dimension().location().equals(ResourceLocation.parse(params.get("dimension").getAsString()))) {
            throw new BridgeRpc.Failure("Dimension mismatch");
        }
        JsonObject pos = params.getAsJsonObject("position");
        BlockPos block = new BlockPos(pos.get("x").getAsInt(), pos.get("y").getAsInt(), pos.get("z").getAsInt());
        if (!level.isInWorldBounds(block) || !level.isLoaded(block)) {
            throw new BridgeRpc.Failure("Target unloaded");
        }
        if (player.position().distanceToSqr(Vec3.atCenterOf(block)) > CONFIG_MAX_DISTANCE_SQR) {
            throw new BridgeRpc.Failure("Target out of reach");
        }
        BlockEntity entity = level.getBlockEntity(block);
        if (entity == null) throw new BridgeRpc.Failure("Target has no block entity");

        try {
            Object config = invokeNoArg(entity, "getConfig");
            if (config == null || !config.getClass().getName().equals("mekanism.common.tile.component.TileComponentConfig")) {
                throw new BridgeRpc.Failure("Target does not support side configuration");
            }
            Object dirObj = invokeNoArg(entity, "getDirection");
            if (!(dirObj instanceof Direction tileFacing)) {
                throw new BridgeRpc.Failure("Target facing unavailable");
            }
            ClassLoader cl = config.getClass().getClassLoader();
            Class<?> transClass = Class.forName("mekanism.common.lib.transmitter.TransmissionType", false, cl);
            Class<?> relSideClass = Class.forName("mekanism.api.RelativeSide", false, cl);
            Class<?> dataTypeClass = Class.forName("mekanism.common.tile.component.config.DataType", false, cl);

            String transName = params.get("transmission").getAsString().toUpperCase(Locale.ROOT);
            Object transmission = enumConstant(transClass, transName);
            if (transmission == null) throw new BridgeRpc.Failure("Unsupported transmission: " + transName);

            Object info = config.getClass().getMethod("getConfig", transClass).invoke(config, transmission);
            if (info == null) throw new BridgeRpc.Failure("Transmission not configurable on this machine: " + transName);

            Method fromDirections = relSideClass.getMethod("fromDirections", Direction.class, Direction.class);
            Method isSideEnabled = info.getClass().getMethod("isSideEnabled", relSideClass);
            Method supports = info.getClass().getMethod("supports", dataTypeClass);

            // Validate ALL requested side & ejecting changes before mutating anything.
            Map<Object, Object> pending = new LinkedHashMap<>();
            if (params.has("sides")) {
                JsonObject sides = params.getAsJsonObject("sides");
                for (Map.Entry<String, JsonElement> e : sides.entrySet()) {
                    Direction worldDir = Direction.byName(e.getKey());
                    if (worldDir == null) throw new BridgeRpc.Failure("Invalid face: " + e.getKey());
                    Object relSide = fromDirections.invoke(null, tileFacing, worldDir);
                    if (!Boolean.TRUE.equals(isSideEnabled.invoke(info, relSide))) {
                        throw new BridgeRpc.Failure("Side disabled on machine: " + e.getKey());
                    }
                    String modeName = e.getValue().getAsString().toUpperCase(Locale.ROOT);
                    Object dt = enumConstant(dataTypeClass, modeName);
                    if (dt == null || !Boolean.TRUE.equals(supports.invoke(info, dt))) {
                        throw new BridgeRpc.Failure("Unsupported side mode " + modeName + " for " + transName);
                    }
                    pending.put(relSide, dt);
                }
            }
            Boolean ejecting = params.has("ejecting") ? params.get("ejecting").getAsBoolean() : null;
            if (ejecting != null && !Boolean.TRUE.equals(invokeNoArg(info, "canEject"))) {
                throw new BridgeRpc.Failure("Auto-eject not supported for " + transName);
            }

            // Apply validated changes using Mekanism's own sideChanged / setEjecting / markForSave hooks.
            Method setDataType = info.getClass().getMethod("setDataType", dataTypeClass, relSideClass);
            Method sideChanged = config.getClass().getMethod("sideChanged", transClass, relSideClass);
            for (Map.Entry<Object, Object> entry : pending.entrySet()) {
                setDataType.invoke(info, entry.getValue(), entry.getKey());
                sideChanged.invoke(config, transmission, entry.getKey());
            }
            if (ejecting != null) {
                info.getClass().getMethod("setEjecting", boolean.class).invoke(info, ejecting);
                try {
                    invokeNoArg(entity, "markForSave");
                } catch (ReflectiveOperationException ignored) {
                    entity.setChanged();
                }
                try {
                    invokeNoArg(entity, "sendUpdatePacket");
                } catch (ReflectiveOperationException ignored) { }
            }

            JsonObject inspectParams = new JsonObject();
            inspectParams.add("position", pos);
            if (params.has("dimension")) inspectParams.add("dimension", params.get("dimension"));
            return MachineInspect.inspect(player, inspectParams);
        } catch (BridgeRpc.Failure f) {
            throw f;
        } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
            throw new BridgeRpc.Failure("Failed to configure machine: " + e.getMessage());
        }
    }

    private static Object invokeNoArg(Object target, String name) throws ReflectiveOperationException {
        return target.getClass().getMethod(name).invoke(target);
    }

    private static Object enumConstant(Class<?> enumClass, String name) {
        Object[] constants = enumClass.getEnumConstants();
        if (constants == null) return null;
        for (Object c : constants) {
            if (((Enum<?>) c).name().equals(name)) return c;
        }
        return null;
    }
}
