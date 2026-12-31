package org.simbridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.mojang.brigadier.CommandDispatcher;
import net.minecraft.SharedConstants;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.TooltipFlag;
import net.neoforged.fml.ModList;
import net.neoforged.fml.loading.FMLPaths;
import net.neoforged.neoforge.client.event.RegisterClientCommandsEvent;
import net.neoforged.neoforge.common.NeoForge;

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
import java.util.Map;
import java.util.Optional;
import java.util.Set;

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
                dump();
            } catch (Throwable t) {
                SimBridge.LOG.warn("SIM-Bridge JEI dump failed: {}", t.toString());
            }
            return 1;
        }));
    }

    private static void dump() throws Exception {
        if (!ModList.get().isLoaded("jei")) {
            SimBridge.LOG.info("SIM-Bridge JEI dump skipped: JEI is not loaded");
            return;
        }
        Class<?> internal = Class.forName("mezz.jei.common.Internal");
        Method getRuntime = internal.getMethod("getOptionalJeiRuntime");
        Object optional = getRuntime.invoke(null);
        if (!(optional instanceof Optional<?> opt) || opt.isEmpty()) {
            SimBridge.LOG.info("SIM-Bridge JEI dump skipped: JEI runtime unavailable");
            return;
        }
        Object runtime = opt.get();
        Object ingredientManager = invoke(runtime, "getIngredientManager");
        Object recipeManager = invoke(runtime, "getRecipeManager");

        JsonArray items = dumpItems(ingredientManager);
        JsonArray categories = dumpCategories(recipeManager);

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
        Files.writeString(dir.resolve("jei-dump.json"), root.toString(), StandardCharsets.UTF_8);
        SimBridge.LOG.info("SIM-Bridge wrote JEI dump to {}", dir.resolve("jei-dump.json"));
    }

    private static JsonArray dumpItems(Object ingredientManager) {
        JsonArray out = new JsonArray();
        if (ingredientManager == null) return out;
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
                    entry.addProperty("zhCn", name);
                    entry.addProperty("enUs", name);
                    JsonArray tooltip = new JsonArray();
                    try {
                        for (var line : stack.getTooltipLines(Item.TooltipContext.EMPTY, null, TooltipFlag.NORMAL)) {
                            tooltip.add(line.getString());
                        }
                    } catch (Throwable ignored) {
                        // tooltip is best-effort
                    }
                    entry.add("tooltip", tooltip);
                    entry.addProperty("jeiInfo", "");
                    entry.addProperty("ponderText", "");
                    byId.put(id, entry);
                }
            }
        } catch (Throwable t) {
            SimBridge.LOG.warn("SIM-Bridge JEI item dump partial: {}", t.toString());
        }
        byId.values().forEach(out::add);
        return out;
    }

    private static JsonArray dumpCategories(Object recipeManager) {
        JsonArray out = new JsonArray();
        if (recipeManager == null) return out;
        try {
            Object lookup = invoke(recipeManager, "createRecipeCategoryLookup");
            Object hidden = invoke(lookup, "includeHidden");
            Object stream = invoke(hidden, "get");
            Object list = invoke(stream, "toList");
            if (!(list instanceof Iterable<?> categories)) return out;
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
                        Object catalystList = invoke(catalystStacks, "toList");
                        if (catalystList instanceof Iterable<?> stacks) {
                            for (Object stackObj : stacks) {
                                if (stackObj instanceof ItemStack stack && !stack.isEmpty()) {
                                    ids.add(BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
                                }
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

    private static Object invoke(Object target, String name, Object... args) throws Exception {
        if (target == null) throw new IllegalStateException("null target for " + name);
        for (Method method : target.getClass().getMethods()) {
            if (!method.getName().equals(name) || method.getParameterCount() != args.length) continue;
            if (!Modifier.isPublic(method.getModifiers())) continue;
            Class<?>[] params = method.getParameterTypes();
            boolean compatible = true;
            for (int i = 0; i < params.length; i++) {
                if (args[i] == null) continue;
                if (!box(params[i]).isInstance(args[i])) {
                    compatible = false;
                    break;
                }
            }
            if (!compatible) continue;
            method.setAccessible(true);
            return method.invoke(target, args);
        }
        throw new NoSuchMethodException(target.getClass().getName() + "." + name);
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
