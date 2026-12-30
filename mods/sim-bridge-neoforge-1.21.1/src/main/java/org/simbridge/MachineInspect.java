package org.simbridge;

import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Property;
import net.minecraft.world.phys.Vec3;
import net.neoforged.neoforge.capabilities.Capabilities;
import net.neoforged.neoforge.energy.IEnergyStorage;

import java.lang.reflect.Method;
import java.util.Locale;

final class MachineInspect {
    private static final double MAX_DISTANCE_SQR = 16.0 * 16.0;

    static JsonObject inspect(ServerPlayer player, JsonObject params) {
        ServerLevel level = player.serverLevel();
        if (params.has("dimension")
                && !level.dimension().location().equals(ResourceLocation.parse(params.get("dimension").getAsString())))
            throw new BridgeRpc.Failure("Dimension mismatch");
        JsonObject pos = params.getAsJsonObject("position");
        BlockPos block = new BlockPos(pos.get("x").getAsInt(), pos.get("y").getAsInt(), pos.get("z").getAsInt());
        if (!level.isInWorldBounds(block) || !level.isLoaded(block))
            throw new BridgeRpc.Failure("Target unloaded");
        if (player.position().distanceToSqr(Vec3.atCenterOf(block)) > MAX_DISTANCE_SQR)
            throw new BridgeRpc.Failure("Target out of reach");

        BlockState state = level.getBlockState(block);
        String blockId = BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString();
        JsonObject result = new JsonObject();
        JsonObject position = new JsonObject();
        position.addProperty("x", block.getX());
        position.addProperty("y", block.getY());
        position.addProperty("z", block.getZ());
        result.add("position", position);
        result.addProperty("dimension", level.dimension().location().toString());
        result.addProperty("block", blockId);
        result.addProperty("gameTime", level.getGameTime());

        String facing = facing(state);
        if (facing != null) result.addProperty("facing", facing);
        BlockEntity entity = level.getBlockEntity(block);
        JsonObject energy = energy(level, block, state, entity, blockId);
        if (energy != null) result.add("energy", energy);
        Boolean active = active(state, entity);
        if (active != null) result.addProperty("active", active);
        JsonObject sideConfig = MachineSideConfig.read(entity);
        if (sideConfig != null) result.add("sideConfig", sideConfig);
        return result;
    }

    private static String facing(BlockState state) {
        for (Property<?> property : state.getProperties()) {
            if (property.getName().equals("facing"))
                return state.getValue(property).toString().toLowerCase(Locale.ROOT);
        }
        return null;
    }

    private static Boolean active(BlockState state, BlockEntity entity) {
        if (entity != null) {
            for (String name : new String[]{"getActive", "isActive"}) {
                try {
                    Method method = entity.getClass().getMethod(name);
                    if (method.invoke(entity) instanceof Boolean value) return value;
                } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) { }
            }
        }
        for (Property<?> property : state.getProperties()) {
            String name = property.getName();
            if (!name.equals("active") && !name.equals("lit") && !name.equals("enabled")) continue;
            try {
                if (state.getValue(property) instanceof Boolean value) return value;
            } catch (RuntimeException ignored) { }
        }
        return null;
    }

    private static JsonObject energy(ServerLevel level, BlockPos block, BlockState state,
                                     BlockEntity entity, String blockId) {
        EnergyProbe.Reading reflected = EnergyProbe.reflect(entity);
        if (reflected != null)
            return energy(reflected.stored(), reflected.capacity(), isMekanism(blockId, entity) ? "J" : "FE");
        try {
            IEnergyStorage storage = Capabilities.EnergyStorage.BLOCK.getCapability(level, block, state, entity, null);
            if (storage != null) {
                int stored = storage.getEnergyStored();
                int capacity = storage.getMaxEnergyStored();
                if (stored >= 0 && capacity >= 0) return energy(stored, capacity, "FE");
            }
        } catch (RuntimeException | LinkageError ignored) { }
        return null;
    }

    private static boolean isMekanism(String blockId, BlockEntity entity) {
        if (blockId.startsWith("mekanism:") || blockId.startsWith("mekanismgenerators:")) return true;
        return entity != null && entity.getClass().getName().startsWith("mekanism.");
    }

    private static JsonObject energy(long stored, long capacity, String unit) {
        JsonObject energy = new JsonObject();
        energy.addProperty("stored", stored);
        energy.addProperty("capacity", capacity);
        energy.addProperty("unit", unit);
        return energy;
    }
}
