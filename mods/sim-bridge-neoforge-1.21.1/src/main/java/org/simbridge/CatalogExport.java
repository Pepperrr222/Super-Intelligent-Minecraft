package org.simbridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.serialization.JsonOps;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.tags.TagKey;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.crafting.Recipe;
import net.neoforged.fml.ModList;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/** Read-only catalog export. Must only run on the server thread. */
final class CatalogExport {
    private static final int DEFAULT_MAX_RECIPES = 2000;
    private static final int MAX_RECIPE_GAPS = 100;
    private static final int MAX_MOD_FILTER_LENGTH = 512;
    private static final int MAX_MOD_FILTER_ENTRIES = 32;

    private CatalogExport() { }

    static JsonObject export(MinecraftServer server, JsonObject params) {
        Set<String> modFilter = new LinkedHashSet<>();
        if (params.has("modFilter")) {
            String rawFilter = params.get("modFilter").getAsString();
            if (rawFilter.length() > MAX_MOD_FILTER_LENGTH) {
                throw new BridgeRpc.Failure(-32602, "Invalid params");
            }
            int entries = 0;
            for (String part : rawFilter.split(",")) {
                String mod = part.trim();
                if (!mod.isEmpty()) {
                    if (++entries > MAX_MOD_FILTER_ENTRIES) {
                        throw new BridgeRpc.Failure(-32602, "Invalid params");
                    }
                    modFilter.add(mod);
                }
            }
        }
        int maxRecipes = DEFAULT_MAX_RECIPES;
        if (params.has("maxRecipes")) {
            long value = params.get("maxRecipes").getAsLong();
            if (value < 1 || value > 5000) throw new BridgeRpc.Failure(-32602, "Invalid params");
            maxRecipes = (int) value;
        }
        boolean includeTags = !params.has("includeTags") || params.get("includeTags").getAsBoolean();
        boolean filterAll = modFilter.isEmpty();

        JsonArray loadedMods = new JsonArray();
        ModList.get().getMods().stream().map(mod -> mod.getModId()).distinct().sorted().forEach(loadedMods::add);

        List<String> dataGaps = new ArrayList<>();
        Map<String, JsonObject> itemsById = new TreeMap<>();
        JsonArray items = new JsonArray();
        for (Item item : BuiltInRegistries.ITEM) {
            String id = BuiltInRegistries.ITEM.getKey(item).toString();
            String modId = namespace(id);
            if (!filterAll && !modFilter.contains(modId)) continue;
            JsonObject entry = new JsonObject();
            entry.addProperty("id", id);
            entry.addProperty("modId", modId);
            int stackSize = item.getDefaultMaxStackSize();
            entry.addProperty("stackSize", stackSize > 0 ? stackSize : 64);
            JsonArray tags = new JsonArray();
            item.getDefaultInstance().getTags().map(TagKey::location).map(Object::toString)
                    .map(tag -> "#" + tag).sorted().forEach(tags::add);
            entry.add("tags", tags);
            itemsById.put(id, entry);
        }
        itemsById.values().forEach(items::add);

        JsonObject tags = new JsonObject();
        if (includeTags) {
            Map<String, JsonArray> sortedTags = new TreeMap<>();
            BuiltInRegistries.ITEM.getTags().forEach(pair -> {
                String key = "#" + pair.getFirst().location();
                List<String> members = pair.getSecond().stream()
                        .map(holder -> BuiltInRegistries.ITEM.getKey(holder.value()).toString())
                        .filter(id -> filterAll || modFilter.contains(namespace(id)))
                        .distinct().sorted().toList();
                if (members.isEmpty()) return;
                JsonArray ids = new JsonArray();
                members.forEach(ids::add);
                sortedTags.put(key, ids);
            });
            sortedTags.forEach(tags::add);
        }

        JsonArray recipes = new JsonArray();
        var holders = new ArrayList<>(server.getRecipeManager().getRecipes());
        if (!filterAll) {
            holders.removeIf(holder -> !modFilter.contains(holder.id().getNamespace()));
        }
        holders.sort(Comparator.comparing(holder -> holder.id().toString()));
        int recipeGaps = 0;
        int truncated = 0;
        for (var holder : holders) {
            String recipeId = holder.id().toString();
            String modId = holder.id().getNamespace();
            if (recipes.size() >= maxRecipes) {
                truncated++;
                continue;
            }
            try {
                Recipe<?> recipe = holder.value();
                ResourceLocation typeKey = BuiltInRegistries.RECIPE_TYPE.getKey(recipe.getType());
                if (typeKey == null) {
                    recordGap(dataGaps, recipeId, "missing recipe type");
                    recipeGaps++;
                    continue;
                }
                var ops = server.registryAccess().createSerializationContext(JsonOps.INSTANCE);
                JsonElement data = Recipe.CODEC.encodeStart(ops, recipe).getOrThrow();
                JsonObject entry = new JsonObject();
                entry.addProperty("id", recipeId);
                entry.addProperty("type", typeKey.toString());
                entry.addProperty("modId", modId);
                entry.add("data", data);
                recipes.add(entry);
            } catch (RuntimeException | LinkageError e) {
                recordGap(dataGaps, recipeId, e.toString());
                recipeGaps++;
            }
        }
        if (truncated > 0) {
            dataGaps.add("recipe_export_truncated: " + truncated + " recipes omitted at maxRecipes=" + maxRecipes);
        }
        if (recipeGaps > MAX_RECIPE_GAPS) {
            dataGaps.add("recipe_serialization_failures_truncated: " + recipeGaps + " total failures");
        }

        SnapshotExport.CatalogConfig catalogConfigs = SnapshotExport.catalogConfigs(dataGaps);
        JsonObject configs = catalogConfigs.configs();

        StringBuilder digestSource = new StringBuilder();
        digestSource.append("mods:").append(loadedMods).append('\n');
        digestSource.append("items:").append(items).append('\n');
        digestSource.append("tags:").append(tags).append('\n');
        digestSource.append("recipes:").append(sortedKeys(recipes)).append('\n');
        digestSource.append("configs:").append(sortedKeys(configs)).append('\n');

        JsonObject result = new JsonObject();
        result.addProperty("schema", "sim-catalog-export.v1");
        result.addProperty("mcVersion", server.getServerVersion());
        result.addProperty("loader", "neoforge");
        result.add("loadedMods", loadedMods);
        result.addProperty("catalogDigest", sha256(digestSource.toString()));
        result.add("items", items);
        result.add("tags", tags);
        result.add("recipes", recipes);
        result.add("configs", configs);
        JsonArray gaps = new JsonArray();
        dataGaps.forEach(gaps::add);
        result.add("dataGaps", gaps);
        return result;
    }

    private static void recordGap(List<String> dataGaps, String recipeId, String detail) {
        if (dataGaps.size() < MAX_RECIPE_GAPS) dataGaps.add("recipe " + recipeId + ": " + detail);
    }

    private static String namespace(String id) {
        int colon = id.indexOf(':');
        return colon < 0 ? "minecraft" : id.substring(0, colon);
    }

    // Recipe codecs can iterate maps in a different order after a JVM restart.
    // Arrays, especially assembly steps and shaped crafting rows, remain ordered.
    static JsonElement sortedKeys(JsonElement value) {
        if (value.isJsonObject()) {
            JsonObject result = new JsonObject();
            JsonObject source = value.getAsJsonObject();
            source.keySet().stream().sorted().forEach(k -> result.add(k, sortedKeys(source.get(k))));
            return result;
        }
        if (value.isJsonArray()) {
            JsonArray result = new JsonArray();
            value.getAsJsonArray().forEach(item -> result.add(sortedKeys(item)));
            return result;
        }
        return value;
    }

    private static String sha256(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(digest.digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

}
