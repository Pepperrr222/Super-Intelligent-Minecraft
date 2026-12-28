package org.simbridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.core.Registry;
import net.minecraft.core.component.DataComponents;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.entity.MobCategory;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.item.*;
import net.minecraft.world.level.block.*;

import java.util.*;

import static net.minecraft.core.registries.BuiltInRegistries.*;

final class RegistrySnapshot {
    private static final Set<String> STATIONS = Set.of(
            "minecraft:crafting_table", "minecraft:furnace", "minecraft:smoker", "minecraft:blast_furnace",
            "minecraft:campfire", "minecraft:soul_campfire", "minecraft:stonecutter", "minecraft:smithing_table",
            "minecraft:brewing_stand", "minecraft:enchanting_table", "minecraft:grindstone", "minecraft:loom",
            "minecraft:cartography_table", "minecraft:anvil", "minecraft:crafter", "farmersdelight:cooking_pot",
            "farmersdelight:cutting_board", "farmersdelight:stove", "farmersdelight:skillet");

    private static <T> JsonObject tags(Registry<T> registry) {
        JsonObject result = new JsonObject();
        registry.getTags().forEach(pair -> {
            JsonArray ids = new JsonArray();
            pair.getSecond().stream().map(holder -> registry.getKey(holder.value()).toString())
                    .distinct().sorted().forEach(ids::add);
            result.add("#" + pair.getFirst().location(), ids);
        });
        return result;
    }

    static void fill(MinecraftServer server, JsonObject snapshot) {
        JsonObject tags = new JsonObject();
        JsonObject itemTags = tags(ITEM);
        JsonObject blockTags = tags(BLOCK);
        tags.add("item", itemTags);
        tags.add("block", blockTags);
        tags.add("entity", tags(ENTITY_TYPE));
        snapshot.add("tags", tags);
        snapshot.add("items", items());
        snapshot.add("entities", entities(server));
        RecipeExport recipes = new RecipeExport(server, itemTags);
        snapshot.add("recipes", recipes.collect());
        Set<String> stations = new HashSet<>(STATIONS);
        stations.addAll(recipes.stations);
        snapshot.add("blocks", blocks(stations));
        // Station isn't a distinct Minecraft registry. Project actual block tags onto workstations.
        JsonObject stationTags = new JsonObject();
        blockTags.entrySet().forEach(entry -> {
            JsonArray members = new JsonArray();
            entry.getValue().getAsJsonArray().forEach(id -> {
                if (stations.contains(id.getAsString())) members.add(id);
            });
            if (!members.isEmpty()) stationTags.add(entry.getKey(), members);
        });
        tags.add("station", stationTags);
    }

    private static JsonObject items() {
        JsonObject result = new JsonObject();
        for (Item item : ITEM) {
            var stack = item.getDefaultInstance();
            var meta = new JsonObject();
            meta.addProperty("numericId", ITEM.getId(item));
            int stackSize = item.getDefaultMaxStackSize();
            meta.addProperty("stackSize", stackSize > 0 ? stackSize : 64);
            var food = stack.get(DataComponents.FOOD);
            if (food != null && food.nutrition() >= 0 && Float.isFinite(food.saturation()) && food.saturation() >= 0) {
                JsonObject values = new JsonObject();
                values.addProperty("nutrition", food.nutrition());
                values.addProperty("saturation", food.saturation());
                meta.add("food", values);
            }
            boolean tool = stack.has(DataComponents.TOOL) || item instanceof TieredItem || item instanceof ShearsItem
                    || stack.getTags().anyMatch(t -> switch (t.location().toString()) {
                        case "c:tools", "c:tools/knife", "c:tools/knives", "farmersdelight:tools/knives" -> true;
                        default -> false;
                    });
            meta.addProperty("isTool", tool);
            if (tool) meta.addProperty("nonStashable", true);
            result.add(ITEM.getKey(item).toString(), meta);
        }
        return result;
    }

    private static JsonObject blocks(Set<String> stations) {
        JsonObject result = new JsonObject();
        for (Block block : BLOCK) {
            String id = BLOCK.getKey(block).toString();
            var meta = new JsonObject();
            meta.addProperty("numericId", BLOCK.getId(block));
            addStateMetadata(block, meta);
            float hardness = block.defaultDestroyTime();
            if (Float.isFinite(hardness)) meta.addProperty("hardness", hardness);
            boolean container = block instanceof AbstractChestBlock<?> || block instanceof BarrelBlock
                    || block instanceof ShulkerBoxBlock || block instanceof HopperBlock || block instanceof DispenserBlock
                    || block instanceof AbstractFurnaceBlock || block instanceof BrewingStandBlock || block instanceof CrafterBlock
                    || id.equals("farmersdelight:cooking_pot") || id.endsWith("_cabinet");
            meta.addProperty("isContainer", container);
            meta.addProperty("isStation", stations.contains(id));
            var state = block.defaultBlockState();
            meta.addProperty("isHeatSource", state.getTags()
                    .anyMatch(t -> t.location().toString().equals("farmersdelight:heat_sources")));
            state.getTags().map(t -> t.location().toString()).filter(t -> t.contains(":mineable/"))
                    .sorted().findFirst().ifPresent(t -> meta.addProperty("mineableTag", "#" + t));
            result.add(id, meta);
        }
        return result;
    }

    @SuppressWarnings("deprecation") // Protocol solid follows 1.21.1 BlockState.blocksMotion().
    private static void addStateMetadata(Block block, JsonObject meta) {
        var state = block.defaultBlockState();
        meta.addProperty("defaultStateId", Block.BLOCK_STATE_REGISTRY.getId(state));
        meta.addProperty("solid", state.blocksMotion());

        // A block's registry ID and its global state IDs belong to different ID spaces.
        var states = block.getStateDefinition().getPossibleStates();
        int min = Integer.MAX_VALUE, max = Integer.MIN_VALUE;
        for (var possible : states) {
            int id = Block.BLOCK_STATE_REGISTRY.getId(possible);
            min = Math.min(min, id);
            max = Math.max(max, id);
        }
        meta.addProperty("minStateId", min);
        meta.addProperty("maxStateId", max);
        if ((long)max - min + 1 != states.size()) {
            JsonArray ids = new JsonArray(states.size());
            for (var possible : states) ids.add(Block.BLOCK_STATE_REGISTRY.getId(possible));
            meta.add("stateIds", ids);
        }
    }

    private static JsonObject entities(MinecraftServer server) {
        // EntityType#getBaseClass is often just Entity.class. Never spawn probes to test Enemy.
        var enemies = new HashSet<>();
        for (var level : server.getAllLevels()) {
            for (var entity : level.getAllEntities()) if (entity instanceof Enemy) enemies.add(entity.getType());
        }
        JsonObject result = new JsonObject();
        for (var type : ENTITY_TYPE) {
            var meta = new JsonObject();
            meta.addProperty("hostile", type.getCategory() == MobCategory.MONSTER
                    || Enemy.class.isAssignableFrom(type.getBaseClass()) || enemies.contains(type));
            result.add(ENTITY_TYPE.getKey(type).toString(), meta);
        }
        return result;
    }
}
