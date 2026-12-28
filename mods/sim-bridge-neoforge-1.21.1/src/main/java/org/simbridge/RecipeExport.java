package org.simbridge;

import com.google.gson.*;
import com.mojang.serialization.JsonOps;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.crafting.*;
import net.neoforged.neoforge.common.ItemAbility;
import net.neoforged.neoforge.common.crafting.CompoundIngredient;
import net.neoforged.neoforge.common.crafting.DifferenceIngredient;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.*;

/** One export per snapshot. No static references to optional mod classes or reloadable recipes. */
final class RecipeExport {
    private final MinecraftServer server;
    private final JsonObject itemTags;
    private final Map<String, Optional<String>> abilitySpecs = new HashMap<>();
    final Set<String> stations = new HashSet<>();

    RecipeExport(MinecraftServer server, JsonObject itemTags) {
        this.server = server;
        this.itemTags = itemTags;
    }

    JsonArray collect() {
        JsonArray result = new JsonArray();
        int omitted = 0;
        var holders = new ArrayList<>(server.getRecipeManager().getRecipes());
        holders.sort(Comparator.comparing(RecipeHolder::id));
        for (var holder : holders) {
            try {
                JsonObject entry = export(holder);
                if (entry != null) result.add(entry);
                else omitted++;
            } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
                omitted++;
                SimBridge.LOG.warn("Cannot represent recipe {}: {}", holder.id(), e.toString());
            }
        }
        SimBridge.LOG.debug("Exported {} recipes, omitted {} dynamic or unsupported recipes", result.size(), omitted);
        return result;
    }

    private JsonObject export(RecipeHolder<?> holder) throws ReflectiveOperationException {
        Recipe<?> recipe = holder.value();
        String type = Objects.requireNonNull(BuiltInRegistries.RECIPE_TYPE.getKey(recipe.getType())).toString();
        boolean cutting = type.equals("farmersdelight:cutting");
        if (recipe instanceof SmithingTrimRecipe || recipe instanceof CustomRecipe) return null;
        JsonObject station = switch (type) {
            case "minecraft:crafting" -> recipe.canCraftInDimensions(2, 2)
                    ? station("inventory", "inventory") : station("block_gui", "minecraft:crafting_table");
            case "minecraft:smelting" -> station("block_gui", "minecraft:furnace");
            case "minecraft:smoking" -> station("block_gui", "minecraft:smoker");
            case "minecraft:blasting" -> station("block_gui", "minecraft:blast_furnace");
            case "minecraft:campfire_cooking" -> station("world_interact", "#minecraft:campfires");
            case "minecraft:stonecutting" -> station("block_gui", "minecraft:stonecutter");
            case "minecraft:smithing" -> station("block_gui", "minecraft:smithing_table");
            case "farmersdelight:cooking" -> {
                var pot = station("block_gui", "farmersdelight:cooking_pot");
                pot.addProperty("requiresHeatSource", "#farmersdelight:heat_sources");
                yield pot;
            }
            case "farmersdelight:cutting" -> {
                var board = station("world_interact", "farmersdelight:cutting_board");
                tool(board, (Ingredient)call(recipe, "getTool"));
                yield board;
            }
            default -> {
                if (!(recipe.getToastSymbol().getItem() instanceof BlockItem block)) yield null;
                String id = BuiltInRegistries.BLOCK.getKey(block.getBlock()).toString();
                yield id.equals("minecraft:crafting_table") ? null : station("block_gui", id);
            }
        };
        if (station == null) return null;

        Map<Input, Integer> needed = new LinkedHashMap<>();
        JsonArray gridSlots = recipe instanceof ShapedRecipe ? new JsonArray() : null;
        if (recipe instanceof SmithingTransformRecipe) {
            var ops = server.registryAccess().createSerializationContext(JsonOps.INSTANCE);
            var json = Recipe.CODEC.encodeStart(ops, recipe).getOrThrow().getAsJsonObject();
            for (String key : List.of("template", "base", "addition")) {
                needed.merge(input(Ingredient.CODEC.parse(ops, json.get(key)).getOrThrow()), 1, Integer::sum);
            }
        } else {
            for (Ingredient ingredient : recipe.getIngredients()) {
                if (ingredient.isEmpty()) {
                    if (gridSlots != null) gridSlots.add(JsonNull.INSTANCE);
                    continue;
                }
                Input input = input(ingredient);
                needed.merge(input, 1, Integer::sum);
                // getIngredients() is row-major. A single grid spec must also honor exclusions.
                if (gridSlots != null) gridSlots.add(input.exclude() == null ? input.id() : spec(ingredient));
            }
        }
        if (needed.isEmpty()) return null;
        JsonArray outputs = new JsonArray();
        if (cutting) {
            for (Object roll : (Iterable<?>)call(recipe, "getRollableResults")) {
                ItemStack stack = (ItemStack)call(roll, "stack");
                float chance = ((Number)call(roll, "chance")).floatValue();
                if (stack.isEmpty() || !(chance >= 0 && chance <= 1)) continue;
                JsonObject output = Windows.amount(Windows.itemId(stack), stack.getCount());
                if (chance != 1) output.addProperty("chance", chance);
                outputs.add(output);
            }
        } else {
            ItemStack stack = recipe.getResultItem(server.registryAccess());
            if (stack.isEmpty()) return null;
            outputs.add(Windows.stack(stack));
            if (type.equals("farmersdelight:cooking")) {
                ItemStack container = (ItemStack)call(recipe, "getOutputContainer");
                // One serving container per recipe, independent of the output stack size.
                if (!container.isEmpty()) needed.put(new Input(Windows.itemId(container), null, true), 1);
            }
        }
        if (outputs.isEmpty()) return null;

        JsonArray ingredients = new JsonArray();
        needed.forEach((spec, count) -> {
            JsonObject input = new JsonObject();
            input.addProperty("spec", spec.id());
            input.addProperty("count", count);
            if (spec.catalyst()) input.addProperty("role", "catalyst");
            if (spec.exclude() != null) input.addProperty("exclude", spec.exclude());
            ingredients.add(input);
        });
        // Keep contentSchema field order for the TS defineRecipe digest.
        JsonObject content = new JsonObject();
        content.addProperty("recipeId", holder.id().toString());
        int ticks = recipe instanceof AbstractCookingRecipe cooking ? cooking.getCookingTime()
                : type.equals("farmersdelight:cooking") ? (int)call(recipe, "getCookTime") : 0;
        if (ticks > 0) content.addProperty("cookingtime", ticks);
        if (recipe instanceof ShapedRecipe shaped) {
            int width = shaped.getWidth(), height = shaped.getHeight();
            if (width <= 0 || height <= 0 || gridSlots.size() != (long)width * height)
                throw new IllegalArgumentException("Invalid shaped recipe dimensions");
            content.addProperty("gridWidth", width);
            content.addProperty("gridHeight", height);
            content.add("gridSlots", gridSlots);
        }
        content.addProperty("recipeType", type);
        content.add("station", station);
        content.add("ingredients", ingredients);
        content.add("outputs", outputs);
        content.addProperty("source", "mod_bridge_recipe_manager");
        content.addProperty("recipeRef", hash(content.toString()));
        return content;
    }

    private JsonObject station(String kind, String spec) {
        JsonObject result = new JsonObject();
        result.addProperty("kind", kind);
        result.addProperty("blockSpec", spec);
        if (!spec.startsWith("#") && !kind.equals("inventory")) stations.add(spec);
        return result;
    }

    private record Input(String id, String exclude, boolean catalyst) {}

    private Input input(Ingredient ingredient) {
        if (ingredient.getCustomIngredient() instanceof DifferenceIngredient diff)
            return new Input(spec(diff.base()), spec(diff.subtracted()), false);
        return new Input(spec(ingredient), null, false);
    }

    private void tool(JsonObject station, Ingredient tool) throws ReflectiveOperationException {
        List<Ingredient> parts = tool.getCustomIngredient() instanceof CompoundIngredient compound
                ? compound.children() : List.of(tool);
        String ability = null;
        Set<String> specs = new LinkedHashSet<>();
        for (Ingredient part : parts) {
            var custom = part.getCustomIngredient();
            if (custom != null && custom.getClass().getSimpleName().equals("ItemAbilityIngredient")) {
                ability = ((ItemAbility)call(custom, "getItemAbility")).name();
                abilitySpecs.computeIfAbsent(ability, key -> abilitySpec(part)).ifPresent(specs::add);
            } else {
                specs.add(spec(part));
            }
        }
        if (specs.isEmpty()) throw new IllegalArgumentException("No matching tool");
        station.addProperty("toolSpec", specs.iterator().next());
        if (ability != null) station.addProperty("toolAbility", ability);
        if (specs.size() > 1) {
            JsonArray others = new JsonArray();
            specs.stream().skip(1).forEach(others::add);
            station.add("toolAlternatives", others);
        }
    }

    // One scan per ability per snapshot, even if many recipes use the same knife.
    private Optional<String> abilitySpec(Ingredient ability) {
        TreeSet<String> matches = new TreeSet<>();
        for (var item : BuiltInRegistries.ITEM) {
            ItemStack stack = item.getDefaultInstance();
            if (!stack.isEmpty() && ability.test(stack)) matches.add(Windows.itemId(stack));
        }
        return matches.isEmpty() ? Optional.empty() : Optional.of(alternatives(matches));
    }

    private String spec(Ingredient ingredient) {
        if (!ingredient.isCustom()) {
            var values = ingredient.getValues();
            if (values.length == 1) {
                if (values[0] instanceof Ingredient.TagValue tag) return "#" + tag.tag().location();
                if (values[0] instanceof Ingredient.ItemValue item) return Windows.itemId(item.item());
            }
        }
        // v1 has a single spec. Encode OR as a tag, never as multiple required inputs.
        var choices = new TreeSet<String>();
        for (ItemStack item : ingredient.getItems()) {
            if (!item.isEmpty()) choices.add(Windows.itemId(item));
        }
        return alternatives(choices);
    }

    private String alternatives(TreeSet<String> choices) {
        if (choices.isEmpty()) throw new IllegalArgumentException("No concrete ingredient choices");
        if (choices.size() == 1) return choices.first();
        JsonArray members = new JsonArray();
        choices.forEach(members::add);
        for (String tag : List.of("#c:tools/knife", "#c:tools/knives", "#farmersdelight:tools/knives",
                "#minecraft:axes", "#minecraft:pickaxes", "#minecraft:shovels", "#minecraft:hoes")) {
            if (members.equals(itemTags.get(tag))) return tag;
        }
        String tag = "#sim:alt/" + hash(members.toString());
        itemTags.add(tag, members);
        return tag;
    }

    private static Object call(Object target, String name) throws ReflectiveOperationException {
        return target.getClass().getMethod(name).invoke(target);
    }

    private static String hash(String text) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError(e);
        }
    }
}
