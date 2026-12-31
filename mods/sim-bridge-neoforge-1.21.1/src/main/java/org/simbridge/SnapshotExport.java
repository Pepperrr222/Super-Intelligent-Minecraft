package org.simbridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.neoforged.fml.ModList;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/** Read-only snapshot export. Must only run on the server thread. */
final class SnapshotExport {
    private static final int DEFAULT_RADIUS = 24;
    private static final int MIN_RADIUS = 1;
    private static final int MAX_RADIUS = 32;
    private static final int MAX_ASSETS = 64;
    private static final int SCAN_BELOW = 8;
    private static final int SCAN_ABOVE = 12;
    private static final String MEKANISM_CONFIG = "mekanism.common.config.MekanismConfig";
    private static final String GENERATORS_CONFIG = "mekanism.generators.common.config.MekanismGeneratorsConfig";
    private static final Set<String> MACHINE_BLOCKS = Set.of(
            "metallurgic_infuser", "enrichment_chamber", "crusher", "energized_smelter",
            "purification_chamber", "osmium_compressor", "chemical_injection_chamber",
            "chemical_oxidizer", "chemical_infuser", "chemical_dissolution_chamber",
            "chemical_washer", "chemical_crystallizer", "precision_sawmill", "combiner",
            "rotary_condensentrator", "electrolytic_separator", "formulaic_assemblicator",
            "modification_station", "isotopic_centrifuge", "nutritional_liquifier",
            "pressurized_reaction_chamber", "pigment_extractor", "pigment_mixer",
            "painting_machine", "dimensional_stabilizer", "antiprotonic_nucleosynthesizer",
            "digital_miner", "electric_pump", "fluidic_plenisher", "solar_neutron_activator",
            "seismic_vibrator", "laser", "laser_amplifier", "laser_tractor_beam", "teleporter"
    );

    private SnapshotExport() { }

    static JsonObject export(ServerPlayer player, JsonObject params) {
        int radius = DEFAULT_RADIUS;
        if (params.has("radius")) {
            long value = params.get("radius").getAsLong();
            if (value < MIN_RADIUS || value > MAX_RADIUS)
                throw new BridgeRpc.Failure(-32602, "Invalid params");
            radius = (int) value;
        }
        ServerLevel level = player.serverLevel();
        String dimension = level.dimension().location().toString();
        JsonArray loadedMods = new JsonArray();
        StringBuilder digestSource = new StringBuilder();
        ModList.get().getMods().stream()
                .sorted((a, b) -> a.getModId().compareTo(b.getModId()))
                .forEach(mod -> {
                    loadedMods.add(mod.getModId());
                    digestSource.append("mod:")
                            .append(mod.getModId()).append('=')
                            .append(mod.getVersion()).append('\n');
                });

        List<String> dataGaps = new ArrayList<>();
        ConfigReader reader = new ConfigReader();
        double feToJRatio = readFeToJRatio(reader);
        Map<String, Long> machineUsage = readMachineUsage(reader);
        Map<String, Long> machineStorage = readMachineStorage(reader);
        GeneratorValues generators = readGenerators(reader);
        if (!reader.fallbacks().isEmpty()) {
            dataGaps.add("mekanism_config_reflection: fallback defaults used for "
                    + String.join(", ", reader.fallbacks()));
        }

        appendConfigDigest(digestSource, feToJRatio, machineUsage, machineStorage, generators);

        JsonObject mekanism = new JsonObject();
        mekanism.addProperty("energyUnit", "J");
        mekanism.addProperty("feToJRatio", feToJRatio);
        mekanism.add("machineUsageJPerTick", longMap(machineUsage));
        mekanism.add("machineStorageJ", longMap(machineStorage));
        mekanism.add("generatorsJPerTick", generatorsJson(generators));
        mekanism.add("transmitters", transmittersJson());

        JsonObject result = new JsonObject();
        result.addProperty("schema", "sim-snapshot-export.v1");
        result.addProperty("mcVersion", player.server.getServerVersion());
        result.addProperty("loader", "neoforge");
        result.add("loadedMods", loadedMods);
        result.addProperty("dimension", dimension);
        result.addProperty("gameTime", level.getGameTime());
        result.addProperty("configDigest", sha256(digestSource.toString()));
        result.add("mekanism", mekanism);
        result.add("assets", scanAssets(level, player, dimension, radius));
        JsonArray gaps = new JsonArray();
        dataGaps.forEach(gaps::add);
        result.add("dataGaps", gaps);
        return result;
    }

    private static double readFeToJRatio(ConfigReader reader) {
        return reader.readDouble(MEKANISM_CONFIG, "general", "forgeConversionRate", 2.5,
                "general.forgeConversionRate");
    }

    private static Map<String, Long> readMachineUsage(ConfigReader reader) {
        Map<String, Long> usage = new LinkedHashMap<>();
        usage.put("mekanism:metallurgic_infuser",
                reader.readLong(MEKANISM_CONFIG, "usage", "metallurgicInfuser", 50L, "usage.metallurgicInfuser"));
        usage.put("mekanism:enrichment_chamber",
                reader.readLong(MEKANISM_CONFIG, "usage", "enrichmentChamber", 50L, "usage.enrichmentChamber"));
        usage.put("mekanism:crusher",
                reader.readLong(MEKANISM_CONFIG, "usage", "crusher", 50L, "usage.crusher"));
        usage.put("mekanism:energized_smelter",
                reader.readLong(MEKANISM_CONFIG, "usage", "energizedSmelter", 50L, "usage.energizedSmelter"));
        usage.put("mekanism:purification_chamber",
                reader.readLong(MEKANISM_CONFIG, "usage", "purificationChamber", 200L, "usage.purificationChamber"));
        usage.put("mekanism:osmium_compressor",
                reader.readLong(MEKANISM_CONFIG, "usage", "osmiumCompressor", 100L, "usage.osmiumCompressor"));
        return usage;
    }

    private static Map<String, Long> readMachineStorage(ConfigReader reader) {
        Map<String, Long> storage = new LinkedHashMap<>();
        storage.put("mekanism:metallurgic_infuser",
                reader.readLong(MEKANISM_CONFIG, "storage", "metallurgicInfuser", 20000L, "storage.metallurgicInfuser"));
        storage.put("mekanism:enrichment_chamber",
                reader.readLong(MEKANISM_CONFIG, "storage", "enrichmentChamber", 20000L, "storage.enrichmentChamber"));
        storage.put("mekanism:crusher",
                reader.readLong(MEKANISM_CONFIG, "storage", "crusher", 20000L, "storage.crusher"));
        storage.put("mekanism:energized_smelter",
                reader.readLong(MEKANISM_CONFIG, "storage", "energizedSmelter", 20000L, "storage.energizedSmelter"));
        return storage;
    }

    private static GeneratorValues readGenerators(ConfigReader reader) {
        return new GeneratorValues(
                reader.readLong(GENERATORS_CONFIG, "generators", "windGenerationMin", 60L, "generators.windGenerationMin"),
                reader.readLong(GENERATORS_CONFIG, "generators", "windGenerationMax", 480L, "generators.windGenerationMax"),
                reader.readLong(GENERATORS_CONFIG, "generators", "windGenerationMinY", 24L, "generators.windGenerationMinY"),
                reader.readLong(GENERATORS_CONFIG, "generators", "windGenerationMaxY", 2031L, "generators.windGenerationMaxY"),
                reader.readLong(GENERATORS_CONFIG, "generators", "heatGeneration", 200L, "generators.heatGeneration"),
                reader.readLong(GENERATORS_CONFIG, "generators", "heatGenerationLava", 30L, "generators.heatGenerationLava"),
                reader.readLong(GENERATORS_CONFIG, "generators", "solarGeneration", 50L, "generators.solarGeneration"),
                reader.readLong(GENERATORS_CONFIG, "generators", "bioGeneration", 350L, "generators.bioGeneration")
        );
    }

    private static JsonObject longMap(Map<String, Long> values) {
        JsonObject out = new JsonObject();
        values.forEach(out::addProperty);
        return out;
    }

    private static JsonObject generatorsJson(GeneratorValues g) {
        JsonObject out = new JsonObject();
        JsonObject wind = new JsonObject();
        wind.addProperty("min", g.windMin());
        wind.addProperty("max", g.windMax());
        wind.addProperty("minY", g.windMinY());
        wind.addProperty("maxY", g.windMaxY());
        out.add("mekanismgenerators:wind_generator", wind);
        JsonObject heat = new JsonObject();
        heat.addProperty("base", g.heatBase());
        heat.addProperty("lavaSide", g.heatLavaSide());
        out.add("mekanismgenerators:heat_generator", heat);
        JsonObject solar = new JsonObject();
        solar.addProperty("peak", g.solarPeak());
        out.add("mekanismgenerators:solar_generator", solar);
        JsonObject bio = new JsonObject();
        bio.addProperty("base", g.bioBase());
        out.add("mekanismgenerators:bio_generator", bio);
        return out;
    }

    private static JsonObject transmittersJson() {
        JsonObject out = new JsonObject();
        JsonObject cable = new JsonObject();
        cable.addProperty("capacityJPerTick", 8000L);
        out.add("mekanism:basic_universal_cable", cable);
        JsonObject basic = new JsonObject();
        basic.addProperty("itemsPerPeriod1200", 120L);
        out.add("mekanism:basic_logistical_transporter", basic);
        JsonObject advanced = new JsonObject();
        advanced.addProperty("itemsPerPeriod1200", 1920L);
        out.add("mekanism:advanced_logistical_transporter", advanced);
        return out;
    }

    private static void appendConfigDigest(StringBuilder source, double feToJRatio,
                                           Map<String, Long> usage, Map<String, Long> storage,
                                           GeneratorValues generators) {
        source.append("feToJRatio=").append(number(feToJRatio)).append('\n');
        new TreeMap<>(usage).forEach((key, value) ->
                source.append("usage:").append(key).append('=').append(value).append('\n'));
        new TreeMap<>(storage).forEach((key, value) ->
                source.append("storage:").append(key).append('=').append(value).append('\n'));
        source.append("wind=").append(generators.windMin()).append(',').append(generators.windMax())
                .append(',').append(generators.windMinY()).append(',').append(generators.windMaxY()).append('\n');
        source.append("heat=").append(generators.heatBase()).append(',').append(generators.heatLavaSide()).append('\n');
        source.append("solar=").append(generators.solarPeak()).append('\n');
        source.append("bio=").append(generators.bioBase()).append('\n');
    }

    private static String number(double value) {
        if (value == Math.rint(value) && Math.abs(value) < 9.0e15) return Long.toString((long) value);
        return Double.toString(value);
    }

    record CatalogConfig(JsonObject configs, String digest) { }

    static CatalogConfig catalogConfigs(List<String> dataGaps) {
        ConfigReader reader = new ConfigReader();
        JsonObject mekanism = new JsonObject();
        mekanism.addProperty("energyUnit", "J");
        mekanism.addProperty("feToJRatio", readFeToJRatio(reader));
        mekanism.add("machineUsageJPerTick", longMap(readMachineUsage(reader)));
        mekanism.add("machineStorageJ", longMap(readMachineStorage(reader)));
        mekanism.add("generatorsJPerTick", generatorsJson(readGenerators(reader)));
        if (!reader.fallbacks().isEmpty()) {
            dataGaps.add("mekanism_config_reflection: fallback defaults used for "
                    + String.join(", ", reader.fallbacks()));
        }
        JsonObject configs = new JsonObject();
        configs.add("mekanism", mekanism);
        configs.add("create", readCreateConfig());
        return new CatalogConfig(configs, sha256(configs.toString()));
    }

    private static JsonObject readCreateConfig() {
        JsonObject result = new JsonObject();
        try {
            Class<?> configs = Class.forName("com.simibubi.create.infrastructure.config.AllConfigs", false,
                    SnapshotExport.class.getClassLoader());
            for (String name : new String[]{"server", "common", "client"}) {
                try {
                    Method method = configs.getMethod(name);
                    Object root = method.invoke(null);
                    if (root == null) continue;
                    JsonObject section = new JsonObject();
                    for (Field field : root.getClass().getFields()) {
                        try {
                            Object value = field.get(root);
                            if (value instanceof Number number) section.addProperty(field.getName(), number);
                            else if (value instanceof Boolean flag) section.addProperty(field.getName(), flag);
                        } catch (ReflectiveOperationException | RuntimeException ignored) { }
                    }
                    result.add(name, section);
                } catch (ReflectiveOperationException | RuntimeException ignored) { }
            }
        } catch (ClassNotFoundException | LinkageError | RuntimeException ignored) { }
        return result;
    }

    private static String sha256(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(digest.digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    static boolean isMachineBlock(String blockId) {
        if (blockId.startsWith("mekanismgenerators:")) {
            String path = blockId.substring("mekanismgenerators:".length());
            return path.endsWith("_generator") || path.equals("fusion_reactor_controller")
                    || path.equals("fission_reactor_controller") || path.equals("turbine_controller");
        }
        if (!blockId.startsWith("mekanism:")) return false;
        return MACHINE_BLOCKS.contains(blockId.substring("mekanism:".length()));
    }

    private static JsonArray scanAssets(ServerLevel level, ServerPlayer player, String dimension, int radius) {
        JsonArray assets = new JsonArray();
        BlockPos center = player.blockPosition();
        int minY = Math.max(level.getMinBuildHeight(), center.getY() - SCAN_BELOW);
        int maxY = Math.min(level.getMaxBuildHeight() - 1, center.getY() + SCAN_ABOVE);
        int radiusSqr = radius * radius;
        for (int dx = -radius; dx <= radius && assets.size() < MAX_ASSETS; dx++) {
            for (int dz = -radius; dz <= radius && assets.size() < MAX_ASSETS; dz++) {
                if (dx * dx + dz * dz > radiusSqr) continue;
                int x = center.getX() + dx;
                int z = center.getZ() + dz;
                BlockPos anchor = new BlockPos(x, minY, z);
                if (!level.isInWorldBounds(anchor) || !level.isLoaded(anchor)) continue;
                for (int y = minY; y <= maxY && assets.size() < MAX_ASSETS; y++) {
                    BlockPos pos = new BlockPos(x, y, z);
                    BlockState state = level.getBlockState(pos);
                    if (!state.hasBlockEntity()) continue;
                    String blockId = BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString();
                    if (!isMachineBlock(blockId)) continue;
                    BlockEntity entity = level.getBlockEntity(pos);
                    boolean active = Boolean.TRUE.equals(MachineInspect.active(state, entity));
                    JsonObject asset = new JsonObject();
                    asset.addProperty("assetId", dimension + ":" + x + "," + y + "," + z);
                    asset.addProperty("machineType", blockId);
                    JsonObject position = new JsonObject();
                    position.addProperty("x", x);
                    position.addProperty("y", y);
                    position.addProperty("z", z);
                    asset.add("position", position);
                    asset.addProperty("dimension", dimension);
                    asset.addProperty("active", active);
                    asset.addProperty("idleFraction", active ? 0.0d : 1.0d);
                    JsonObject energy = MachineInspect.energy(level, pos, state, entity, blockId);
                    if (energy != null) asset.add("energy", energy);
                    assets.add(asset);
                }
            }
        }
        return assets;
    }

    private record GeneratorValues(long windMin, long windMax, long windMinY, long windMaxY,
                                   long heatBase, long heatLavaSide, long solarPeak, long bioBase) { }

    private static final class ConfigReader {
        private final Set<String> fallbacks = new LinkedHashSet<>();
        private final Map<String, Object> roots = new HashMap<>();
        private final Map<String, Object> values = new HashMap<>();

        Set<String> fallbacks() {
            return fallbacks;
        }

        long readLong(String className, String rootField, String fieldName, long fallback, String label) {
            Object holder = value(className, rootField, fieldName);
            if (holder instanceof Number number) return number.longValue();
            Object result = invokeGetter(holder, "get", "getOrDefault");
            if (result instanceof Number number) return number.longValue();
            fallbacks.add(label);
            return fallback;
        }

        double readDouble(String className, String rootField, String fieldName, double fallback, String label) {
            Object holder = value(className, rootField, fieldName);
            if (holder instanceof Number number) return number.doubleValue();
            Object result = invokeGetter(holder, "get", "getAsDouble", "getOrDefault");
            if (result instanceof Number number) return number.doubleValue();
            fallbacks.add(label);
            return fallback;
        }

        private Object value(String className, String rootField, String fieldName) {
            String key = className + "#" + rootField + "." + fieldName;
            if (values.containsKey(key)) return values.get(key);
            Object fieldValue = null;
            try {
                Object root = root(className, rootField);
                if (root != null) {
                    Field field = root.getClass().getField(fieldName);
                    fieldValue = field.get(root);
                }
            } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) { }
            values.put(key, fieldValue);
            return fieldValue;
        }

        private Object root(String className, String rootField) {
            String key = className + "#" + rootField;
            if (roots.containsKey(key)) return roots.get(key);
            Object root = null;
            try {
                Class<?> configClass = loadClass(className);
                if (configClass != null) {
                    Field field = configClass.getField(rootField);
                    root = field.get(null);
                }
            } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) { }
            roots.put(key, root);
            return root;
        }

        private static Class<?> loadClass(String name) {
            ClassLoader own = SnapshotExport.class.getClassLoader();
            try {
                return Class.forName(name, true, own);
            } catch (ClassNotFoundException | LinkageError ignored) { }
            ClassLoader context = Thread.currentThread().getContextClassLoader();
            if (context == null || context == own) return null;
            try {
                return Class.forName(name, true, context);
            } catch (ClassNotFoundException | LinkageError ignored) {
                return null;
            }
        }

        private static Object invokeGetter(Object target, String... names) {
            if (target == null) return null;
            for (String name : names) {
                try {
                    Method method = target.getClass().getMethod(name);
                    Object value = method.invoke(target);
                    if (value != null) return value;
                } catch (ReflectiveOperationException | RuntimeException | LinkageError ignored) { }
            }
            return null;
        }
    }
}
