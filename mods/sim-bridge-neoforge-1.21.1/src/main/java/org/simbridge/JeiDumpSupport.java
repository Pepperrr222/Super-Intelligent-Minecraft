package org.simbridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.mojang.brigadier.CommandDispatcher;
import net.minecraft.SharedConstants;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.Component;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.TooltipFlag;
import net.neoforged.fml.ModList;
import net.neoforged.fml.loading.FMLPaths;
import net.neoforged.neoforge.client.event.RegisterClientCommandsEvent;
import net.neoforged.neoforge.common.NeoForge;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Stream;

/**
 * Client-only JEI dump helper. Uses reflection only so dedicated servers never load JEI classes.
 * Must only be referenced when FMLEnvironment.dist == Dist.CLIENT.
 */
final class JeiDumpSupport {
    private JeiDumpSupport() { }

    static void registerClient() {
        NeoForge.EVENT_BUS.addListener(JeiDumpSupport::registerCommand);
    }

    private static void registerCommand(RegisterClientCommandsEvent event) {
        CommandDispatcher<CommandSourceStack> dispatcher = event.getDispatcher();
        dispatcher.register(Commands.literal("sim-dump-jei").executes(context -> {
            try {
                DumpResult result = dump();
                if (!result.available) {
                    String message = "SIM JEI 导出不可用: " + result.reason;
                    SimBridge.LOG.info("SIM-Bridge JEI dump skipped: {}", result.reason);
                    context.getSource().sendFailure(Component.literal(message));
                    return 0;
                }
                String message = "SIM JEI 导出完成: 物品 " + result.items + "，分类 " + result.categories
                        + "，JEI 信息条目 " + result.infoItems + "，输出 " + result.path;
                context.getSource().sendSuccess(() -> Component.literal(message), false);
                return 1;
            } catch (Throwable t) {
                SimBridge.LOG.warn("SIM-Bridge JEI dump failed: {}", t.toString());
                String reason = t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage();
                context.getSource().sendFailure(Component.literal("SIM JEI 导出失败: " + reason));
                return 0;
            }
        }));
    }

    private record DumpResult(boolean available, String reason, int items, int categories, int infoItems, String path) {
        static DumpResult unavailable(String reason) {
            return new DumpResult(false, reason, 0, 0, 0, "");
        }
    }

    private static DumpResult dump() throws Exception {
        if (!ModList.get().isLoaded("jei")) {
            return DumpResult.unavailable("JEI 未加载");
        }
        Class<?> internal = Class.forName("mezz.jei.common.Internal");
        Method getRuntime = internal.getMethod("getOptionalJeiRuntime");
        Object optional = getRuntime.invoke(null);
        if (!(optional instanceof Optional<?> opt) || opt.isEmpty()) {
            return DumpResult.unavailable("JEI 运行时尚未就绪");
        }
        Object runtime = opt.get();
        Object ingredientManager = invoke(runtime, "getIngredientManager");
        Object recipeManager = invoke(runtime, "getRecipeManager");

        Map<String, Set<String>> infoByItem = dumpInfoPages(recipeManager);
        String language = clientLanguage();
        JsonArray items = dumpItems(ingredientManager, infoByItem, language);
        JsonArray categories = dumpCategories(recipeManager);
        if (items.isEmpty() || categories.isEmpty()) {
            return DumpResult.unavailable("JEI 物品或分类为空，已保留原导出文件");
        }

        JsonArray mods = new JsonArray();
        ModList.get().getMods().stream().map(mod -> mod.getModId()).distinct().sorted().forEach(mods::add);
        String packDigest = sha256(mods + "|" + SharedConstants.VERSION_STRING);

        JsonObject root = new JsonObject();
        root.addProperty("schema", "sim-jei-dump.v1");
        root.addProperty("mcVersion", SharedConstants.VERSION_STRING);
        root.addProperty("packDigest", packDigest);
        root.add("categories", categories);
        root.add("items", items);
        root.add("recipes", new JsonArray());

        Path dir = FMLPaths.GAMEDIR.get().resolve("sim-exports");
        Files.createDirectories(dir);
        Path output = dir.resolve("jei-dump.json");
        Files.writeString(output, root.toString(), StandardCharsets.UTF_8);
        SimBridge.LOG.info("SIM-Bridge wrote JEI dump to {}", output);

        int infoItems = 0;
        for (var element : items) {
            JsonObject entry = element.getAsJsonObject();
            if (entry.has("jeiInfo") && entry.getAsJsonArray("jeiInfo").size() > 0) infoItems++;
        }
        return new DumpResult(true, "", items.size(), categories.size(), infoItems, output.toString());
    }

    private static String clientLanguage() {
        try {
            Object minecraft = invokeStatic("net.minecraft.client.Minecraft", "getInstance");
            Object languageManager = invoke(minecraft, "getLanguageManager");
            Object selected = invoke(languageManager, "getSelected");
            if (selected != null) {
                String code = String.valueOf(selected).trim().toLowerCase(Locale.ROOT);
                if (!code.isEmpty()) return code;
            }
        } catch (Throwable ignored) {
            // fall back to en_us when the client language is unavailable
        }
        return "en_us";
    }

    private static JsonArray dumpItems(Object ingredientManager, Map<String, Set<String>> infoByItem, String language) {
        JsonArray out = new JsonArray();
        if (ingredientManager == null) return out;
        boolean chinese = language.startsWith("zh");
        Map<String, JsonObject> byId = new LinkedHashMap<>();
        try {
            Object stacks = invoke(ingredientManager, "getAllItemStacks");
            if (stacks instanceof Iterable<?> iterable) {
                for (Object raw : iterable) {
                    if (!(raw instanceof ItemStack stack) || stack.isEmpty()) continue;
                    String id = BuiltInRegistries.ITEM.getKey(stack.getItem()).toString();
                    if (byId.containsKey(id)) continue;
                    JsonObject entry = new JsonObject();
                    entry.addProperty("id", id);
                    String name;
                    try {
                        name = stack.getHoverName().getString();
                    } catch (Throwable t) {
                        name = id;
                    }
                    if (chinese) entry.addProperty("zhCn", name);
                    else entry.addProperty("enUs", name);
                    JsonArray tooltip = new JsonArray();
                    try {
                        for (var line : stack.getTooltipLines(Item.TooltipContext.EMPTY, null, TooltipFlag.NORMAL)) {
                            tooltip.add(line.getString());
                        }
                    } catch (Throwable ignored) {
                        // tooltip is best-effort
                    }
                    entry.add("tooltip", tooltip);
                    JsonArray info = new JsonArray();
                    Set<String> infoLines = infoByItem.get(id);
                    if (infoLines != null) infoLines.forEach(info::add);
                    entry.add("jeiInfo", info);
                    entry.add("ponderText", new JsonArray());
                    byId.put(id, entry);
                }
            }
        } catch (Throwable t) {
            SimBridge.LOG.warn("SIM-Bridge JEI item dump partial: {}", t.toString());
        }
        byId.values().forEach(out::add);
        return out;
    }

    private static Map<String, Set<String>> dumpInfoPages(Object recipeManager) {
        Map<String, Set<String>> infoByItem = new LinkedHashMap<>();
        if (recipeManager == null) return infoByItem;
        try {
            Class<?> recipeTypes = Class.forName("mezz.jei.api.constants.RecipeTypes");
            Field infoField = recipeTypes.getField("INFORMATION");
            Object infoType = infoField.get(null);
            if (infoType == null) return infoByItem;
            Object lookup = invoke(recipeManager, "createRecipeLookup", infoType);
            Object hidden = invoke(lookup, "includeHidden");
            List<?> recipes = streamValues(invoke(hidden, "get"));
            for (Object recipe : recipes) {
                if (recipe == null) continue;
                try {
                    List<String> lines = new ArrayList<>();
                    Object description = invoke(recipe, "getDescription");
                    if (description instanceof Iterable<?> formattedLines) {
                        for (Object rawLine : formattedLines) {
                            String line = formattedText(rawLine);
                            if (line == null) continue;
                            String stripped = line.strip();
                            if (!stripped.isEmpty()) lines.add(stripped);
                        }
                    }
                    if (lines.isEmpty()) continue;
                    String joined = String.join("\n", lines);
                    Object ingredients = invoke(recipe, "getIngredients");
                    if (!(ingredients instanceof Iterable<?> typedIngredients)) continue;
                    for (Object ingredient : typedIngredients) {
                        String itemId = infoIngredientItemId(ingredient);
                        if (itemId == null) continue;
                        infoByItem.computeIfAbsent(itemId, key -> new LinkedHashSet<>()).add(joined);
                    }
                } catch (Throwable ignored) {
                    // skip malformed info page
                }
            }
        } catch (Throwable t) {
            SimBridge.LOG.warn("SIM-Bridge JEI info dump partial: {}", t.toString());
        }
        return infoByItem;
    }

    private static String formattedText(Object value) {
        if (value == null) return null;
        if (value instanceof CharSequence text) return text.toString();
        try {
            Object text = invoke(value, "getString");
            return text == null ? null : String.valueOf(text);
        } catch (Throwable ignored) {
            return String.valueOf(value);
        }
    }

    private static String infoIngredientItemId(Object ingredient) {
        try {
            Object raw = invoke(ingredient, "getItemStack");
            ItemStack stack = null;
            if (raw instanceof Optional<?> opt) {
                if (opt.isPresent() && opt.get() instanceof ItemStack value) stack = value;
            } else if (raw instanceof ItemStack value) {
                stack = value;
            }
            if (stack == null || stack.isEmpty()) return null;
            return BuiltInRegistries.ITEM.getKey(stack.getItem()).toString();
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static JsonArray dumpCategories(Object recipeManager) {
        JsonArray out = new JsonArray();
        if (recipeManager == null) return out;
        try {
            Object lookup = invoke(recipeManager, "createRecipeCategoryLookup");
            Object hidden = invoke(lookup, "includeHidden");
            List<?> categories = streamValues(invoke(hidden, "get"));
            for (Object category : categories) {
                try {
                    Object recipeType = invoke(category, "getRecipeType");
                    String uid = String.valueOf(invoke(recipeType, "getUid"));
                    String title;
                    try {
                        Object titleObj = invoke(category, "getTitle");
                        title = titleObj == null ? uid : String.valueOf(invoke(titleObj, "getString"));
                    } catch (Throwable ignored) {
                        title = uid;
                    }
                    JsonArray catalysts = new JsonArray();
                    try {
                        Set<String> ids = new LinkedHashSet<>();
                        Object catalystLookup = invoke(recipeManager, "createRecipeCatalystLookup", recipeType);
                        Object hiddenCatalysts = invoke(catalystLookup, "includeHidden");
                        Object catalystStacks = invoke(hiddenCatalysts, "getItemStack");
                        for (Object stackObj : streamValues(catalystStacks)) {
                            if (stackObj instanceof ItemStack stack && !stack.isEmpty()) {
                                ids.add(BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
                            }
                        }
                        ids.stream().sorted().forEach(catalysts::add);
                    } catch (Throwable ignored) {
                        // catalyst lookup is best-effort
                    }
                    JsonObject entry = new JsonObject();
                    entry.addProperty("recipeType", uid);
                    entry.addProperty("title", title);
                    entry.add("catalysts", catalysts);
                    out.add(entry);
                } catch (Throwable ignored) {
                    // skip malformed category
                }
            }
        } catch (Throwable t) {
            SimBridge.LOG.warn("SIM-Bridge JEI category dump partial: {}", t.toString());
        }
        return out;
    }

    // JDK stream implementations are package-private. Use the public API without opening java.base.
    static List<?> streamValues(Object value) {
        if (!(value instanceof Stream<?> stream)) throw new IllegalArgumentException("Expected a JEI stream");
        try (stream) {
            return stream.toList();
        }
    }

    private static Object invokeStatic(String className, String name, Object... args) throws Exception {
        Class<?> type = Class.forName(className);
        for (Method method : type.getMethods()) {
            if (!method.getName().equals(name) || method.getParameterCount() != args.length) continue;
            if (!Modifier.isStatic(method.getModifiers())) continue;
            if (!compatible(method.getParameterTypes(), args)) continue;
            method.setAccessible(true);
            return method.invoke(null, args);
        }
        throw new NoSuchMethodException(className + "." + name);
    }

    private static Object invoke(Object target, String name, Object... args) throws Exception {
        if (target == null) throw new IllegalStateException("null target for " + name);
        for (Method method : target.getClass().getMethods()) {
            if (!method.getName().equals(name) || method.getParameterCount() != args.length) continue;
            if (!Modifier.isPublic(method.getModifiers())) continue;
            if (!compatible(method.getParameterTypes(), args)) continue;
            method.setAccessible(true);
            return method.invoke(target, args);
        }
        throw new NoSuchMethodException(target.getClass().getName() + "." + name);
    }

    private static boolean compatible(Class<?>[] params, Object[] args) {
        for (int i = 0; i < params.length; i++) {
            if (args[i] == null) {
                if (params[i].isPrimitive()) return false;
                continue;
            }
            if (!box(params[i]).isInstance(args[i])) return false;
        }
        return true;
    }

    private static Class<?> box(Class<?> type) {
        if (!type.isPrimitive()) return type;
        if (type == int.class) return Integer.class;
        if (type == long.class) return Long.class;
        if (type == boolean.class) return Boolean.class;
        if (type == double.class) return Double.class;
        if (type == float.class) return Float.class;
        if (type == short.class) return Short.class;
        if (type == byte.class) return Byte.class;
        if (type == char.class) return Character.class;
        return Void.class;
    }

    private static String sha256(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(digest.digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            return "";
        }
    }
}
