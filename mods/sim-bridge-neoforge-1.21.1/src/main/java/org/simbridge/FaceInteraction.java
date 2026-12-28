package org.simbridge;

import com.google.gson.*;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.nbt.Tag;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;

import java.util.HashSet;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;

final class FaceInteraction {
    static JsonObject use(ServerPlayer player, JsonObject params) {
        ServerLevel level = player.serverLevel();
        if (params.has("dimension") && !level.dimension().location().equals(id(params, "dimension")))
            throw new BridgeRpc.Failure("Dimension mismatch");
        JsonObject pos = params.getAsJsonObject("position");
        BlockPos block = new BlockPos(pos.get("x").getAsInt(), pos.get("y").getAsInt(), pos.get("z").getAsInt());
        Direction face = Direction.byName(params.get("face").getAsString());
        Vec3 hit = Vec3.atCenterOf(block).relative(face, 0.5);
        if (!level.isInWorldBounds(block) || player.getEyePosition().distanceToSqr(hit) > 36
                || !level.isLoaded(block) || !level.mayInteract(player, block))
            throw new BridgeRpc.Failure("Target out of reach, unloaded or protected");
        if (player.isSpectator() || player.isSleeping() || player.isUsingItem()
                || !player.containerMenu.getCarried().isEmpty()) throw new BridgeRpc.Failure("Player busy or spectator");

        Inventory inventory = player.getInventory();
        ResourceLocation held = params.get("heldItem").isJsonNull() ? null : id(params, "heldItem");
        int selected = inventory.selected;
        int source = find(inventory, held);
        boolean sneaking = player.isShiftKeyDown();
        JsonObject result = new JsonObject();
        result.add("blockBefore", observe(level, block));
        Map<String, Integer> before = counts(inventory);
        AABB area = new AABB(block).inflate(3);
        var old = new HashSet<UUID>();
        for (ItemEntity drop : level.getEntitiesOfClass(ItemEntity.class, area)) old.add(drop.getUUID());

        // Swap references, never restore a copied stack over consumption, breakage or a remainder.
        swap(inventory, selected, source);
        try {
            player.setShiftKeyDown(params.has("sneaking") && params.get("sneaking").getAsBoolean());
            player.gameMode.useItemOn(player, level, player.getMainHandItem(), InteractionHand.MAIN_HAND,
                    new BlockHitResult(hit, face, block, false));
        } finally {
            player.setShiftKeyDown(sneaking);
            swap(inventory, selected, source);
            inventory.setChanged();
            player.inventoryMenu.broadcastChanges();
            if (player.containerMenu != player.inventoryMenu) player.containerMenu.broadcastChanges();
        }

        result.add("blockAfter", observe(level, block));
        Map<String, Integer> delta = counts(inventory);
        before.forEach((name, count) -> delta.merge(name, -count, Integer::sum));
        JsonArray changes = new JsonArray();
        delta.forEach((name, count) -> { if (count != 0) changes.add(Windows.amount(name, count)); });
        result.add("inventoryDelta", changes);
        JsonArray drops = new JsonArray();
        for (ItemEntity drop : level.getEntitiesOfClass(ItemEntity.class, area)) {
            if (!old.contains(drop.getUUID()) && !drop.getItem().isEmpty()) drops.add(Windows.stack(drop.getItem()));
        }
        result.add("spawnedDrops", drops);
        return result;
    }

    private static ResourceLocation id(JsonObject params, String field) {
        return ResourceLocation.parse(params.get(field).getAsString());
    }

    private static int find(Inventory inventory, ResourceLocation item) {
        for (int i = -1; i < inventory.items.size(); i++) {
            int slot = i < 0 ? inventory.selected : i;
            ItemStack stack = inventory.getItem(slot);
            if (item == null ? stack.isEmpty() : !stack.isEmpty() && Windows.itemId(stack).equals(item.toString()))
                return slot;
        }
        throw new BridgeRpc.Failure(item == null ? "No empty inventory slot" : "Held item unavailable");
    }

    private static void swap(Inventory inventory, int a, int b) {
        if (a == b) return;
        ItemStack first = inventory.getItem(a);
        inventory.setItem(a, inventory.getItem(b));
        inventory.setItem(b, first);
    }

    private static Map<String, Integer> counts(Inventory inventory) {
        Map<String, Integer> result = new TreeMap<>();
        for (int i = 0; i < inventory.getContainerSize(); i++) {
            ItemStack stack = inventory.getItem(i);
            if (!stack.isEmpty()) result.merge(Windows.itemId(stack), stack.getCount(), Integer::sum);
        }
        return result;
    }

    private static JsonObject observe(ServerLevel level, BlockPos pos) {
        JsonObject result = new JsonObject();
        String name = BuiltInRegistries.BLOCK.getKey(level.getBlockState(pos).getBlock()).toString();
        result.addProperty("name", name);
        result.add("item", JsonNull.INSTANCE);
        if (!name.equals("farmersdelight:cutting_board")) return result;
        var entity = level.getBlockEntity(pos);
        if (entity == null) return result;
        ItemStack stored;
        try {
            stored = (ItemStack)entity.getClass().getMethod("getStoredItem").invoke(entity);
        } catch (ReflectiveOperationException | ClassCastException e) {
            var items = entity.saveWithoutMetadata(level.registryAccess()).getCompound("Inventory")
                    .getList("Items", Tag.TAG_COMPOUND);
            stored = items.isEmpty() ? ItemStack.EMPTY : ItemStack.parseOptional(level.registryAccess(), items.getCompound(0));
        }
        if (stored != null && !stored.isEmpty()) result.addProperty("item", Windows.itemId(stored));
        return result;
    }
}
