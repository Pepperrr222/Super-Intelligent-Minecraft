package org.simbridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.neoforged.neoforge.capabilities.Capabilities;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/** Read-only world topology export. Must only run on the server thread. */
final class WorldTopologyExport {
    private static final int DEFAULT_RADIUS = 24;
    private static final int SCAN_BELOW = 8;
    private static final int SCAN_ABOVE = 12;
    private static final int MAX_NODES = 256;
    private static final int MAX_CONDUITS = 2048;
    private static final int MAX_EDGES = 512;
    private static final String[] MEDIA = {"energy", "item", "fluid", "kinetic"};

    private WorldTopologyExport() { }

    private enum Kind {
        MACHINE("machine"), GENERATOR("generator"), CONTAINER("container");
        final String json;
        Kind(String json) { this.json = json; }
    }

    private static final class Node {
        final int index;
        final BlockPos pos;
        final String nodeId;
        final String blockId;
        final Kind kind;
        final boolean energyCapable;
        final boolean itemCapable;
        final boolean fluidCapable;
        final JsonObject json;
        int grid = -1;

        Node(int index, BlockPos pos, String nodeId, String blockId, Kind kind,
             boolean energyCapable, boolean itemCapable, boolean fluidCapable, JsonObject json) {
            this.index = index;
            this.pos = pos;
            this.nodeId = nodeId;
            this.blockId = blockId;
            this.kind = kind;
            this.energyCapable = energyCapable;
            this.itemCapable = itemCapable;
            this.fluidCapable = fluidCapable;
            this.json = json;
        }
    }

    static JsonObject export(ServerPlayer player, JsonObject params) {
        int radius = DEFAULT_RADIUS;
        if (params.has("radius")) {
            long value = params.get("radius").getAsLong();
            if (value < 1 || value > 32) throw new BridgeRpc.Failure(-32602, "Invalid params");
            radius = (int) value;
        }
        ServerLevel level = player.serverLevel();
        String dimension = level.dimension().location().toString();
        BlockPos center = player.blockPosition();
        int minY = Math.max(level.getMinBuildHeight(), center.getY() - SCAN_BELOW);
        int maxY = Math.min(level.getMaxBuildHeight() - 1, center.getY() + SCAN_ABOVE);
        int radiusSqr = radius * radius;

        Map<BlockPos, Set<String>> conduits = new LinkedHashMap<>();
        List<Node> nodes = new ArrayList<>();
        Map<BlockPos, Node> nodeByPos = new HashMap<>();
        int truncatedNodes = 0;
        int truncatedConduits = 0;

        for (int dx = -radius; dx <= radius; dx++) {
            for (int dz = -radius; dz <= radius; dz++) {
                if (dx * dx + dz * dz > radiusSqr) continue;
                int x = center.getX() + dx;
                int z = center.getZ() + dz;
                BlockPos anchor = new BlockPos(x, minY, z);
                if (!level.isInWorldBounds(anchor) || !level.isLoaded(anchor)) continue;
                for (int y = minY; y <= maxY; y++) {
                    BlockPos pos = new BlockPos(x, y, z);
                    BlockState state = level.getBlockState(pos);
                    if (state.isAir()) continue;
                    String blockId = BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString();
                    Set<String> media = conduitMedia(blockId);
                    if (!media.isEmpty()) {
                        if (conduits.size() < MAX_CONDUITS) conduits.put(pos, media);
                        else truncatedConduits++;
                        continue;
                    }
                    if (!state.hasBlockEntity() && !couldBeNode(blockId)) continue;
                    if (nodes.size() >= MAX_NODES) {
                        if (couldBeNode(blockId)) truncatedNodes++;
                        continue;
                    }
                    BlockEntity entity = state.hasBlockEntity() ? level.getBlockEntity(pos) : null;
                    Node node = classify(level, pos, state, entity, blockId, dimension, nodes.size());
                    if (node == null) continue;
                    nodes.add(node);
                    nodeByPos.put(pos, node);
                }
            }
        }

        List<String> dataGaps = new ArrayList<>();
        if (truncatedNodes > 0) dataGaps.add("topology_scan_truncated: " + truncatedNodes + " nodes omitted at limit " + MAX_NODES);
        if (truncatedConduits > 0) dataGaps.add("topology_conduit_truncated: " + truncatedConduits + " conduits omitted at limit " + MAX_CONDUITS);

        nodes.sort((a, b) -> a.nodeId.compareTo(b.nodeId));
        // Sorting changes indices; rebuild positional lookup by node object identity.
        nodeByPos.clear();
        for (Node node : nodes) nodeByPos.put(node.pos, node);

        JsonArray edges = new JsonArray();
        Set<String> edgeKeys = new LinkedHashSet<>();
        int truncatedEdges = 0;
        for (String medium : MEDIA) {
            EdgeStats stats = buildEdges(level, nodes, nodeByPos, conduits, medium, edges, edgeKeys);
            truncatedEdges += stats.truncated;
            if (medium.equals("energy")) assignGrids(nodes, edges, medium);
        }
        if (truncatedEdges > 0) dataGaps.add("topology_edges_truncated: " + truncatedEdges + " edges omitted at limit " + MAX_EDGES);

        JsonArray nodeArray = new JsonArray();
        for (Node node : nodes) nodeArray.add(node.json);
        String configDigest = SnapshotExport.catalogConfigs(dataGaps).digest();

        JsonObject result = new JsonObject();
        result.addProperty("schema", "sim-world-topology.v1");
        result.addProperty("mcVersion", player.server.getServerVersion());
        result.addProperty("loader", "neoforge");
        result.addProperty("dimension", dimension);
        result.addProperty("gameTime", level.getGameTime());
        result.addProperty("configDigest", configDigest);
        result.add("nodes", nodeArray);
        result.add("edges", edges);
        JsonArray gaps = new JsonArray();
        dataGaps.forEach(gaps::add);
        result.add("dataGaps", gaps);
        return result;
    }

    private static Node classify(ServerLevel level, BlockPos pos, BlockState state, BlockEntity entity,
                                 String blockId, String dimension, int index) {
        boolean energyCap = hasEnergy(level, pos, state, entity);
        boolean itemCap = hasItem(level, pos, state, entity);
        boolean fluidCap = hasFluid(level, pos, state, entity);
        JsonObject energy = MachineInspect.energy(level, pos, state, entity, blockId);
        if (energy != null) energyCap = true;
        String path = path(blockId);
        Kind kind;
        if (isGeneratorId(blockId)) kind = Kind.GENERATOR;
        else if (SnapshotExport.isMachineBlock(blockId) || energyCap || isMachinePath(path)) kind = Kind.MACHINE;
        else if (itemCap || fluidCap) kind = isContainerPath(path) ? Kind.CONTAINER : Kind.MACHINE;
        else return null;
        if (kind == Kind.GENERATOR) energyCap = true;

        String nodeId = blockId + "@" + pos.getX() + "," + pos.getY() + "," + pos.getZ();
        JsonObject json = new JsonObject();
        json.addProperty("nodeId", nodeId);
        json.addProperty("kind", kind.json);
        json.addProperty("machineType", blockId);
        json.addProperty("label", path + "@(" + pos.getX() + "," + pos.getY() + "," + pos.getZ() + ")");
        JsonObject position = new JsonObject();
        position.addProperty("x", pos.getX());
        position.addProperty("y", pos.getY());
        position.addProperty("z", pos.getZ());
        json.add("position", position);
        json.addProperty("dimension", dimension);
        boolean active = Boolean.TRUE.equals(MachineInspect.active(state, entity));
        if (kind == Kind.GENERATOR) {
            boolean producing = active
                    || (energy != null && energy.has("stored") && energy.get("stored").getAsDouble() > 0)
                    || path.contains("wind_generator")
                    || path.contains("water_wheel");
            json.addProperty("idleFraction", producing ? 0.0d : 1.0d);
        } else {
            json.addProperty("idleFraction", active ? 0.0d : 1.0d);
        }
        if (energy != null) json.add("energy", energy);
        return new Node(index, pos, nodeId, blockId, kind, energyCap, itemCap, fluidCap, json);
    }

    private static boolean hasEnergy(ServerLevel level, BlockPos pos, BlockState state, BlockEntity entity) {
        try {
            if (Capabilities.EnergyStorage.BLOCK.getCapability(level, pos, state, entity, null) != null) return true;
        } catch (RuntimeException | LinkageError ignored) { }
        for (Direction direction : Direction.values()) {
            try {
                if (Capabilities.EnergyStorage.BLOCK.getCapability(level, pos, state, entity, direction) != null) {
                    return true;
                }
            } catch (RuntimeException | LinkageError ignored) { }
        }
        return false;
    }

    private static boolean hasItem(ServerLevel level, BlockPos pos, BlockState state, BlockEntity entity) {
        try {
            if (Capabilities.ItemHandler.BLOCK.getCapability(level, pos, state, entity, null) != null) return true;
        } catch (RuntimeException | LinkageError ignored) { }
        for (Direction direction : Direction.values()) {
            try {
                if (Capabilities.ItemHandler.BLOCK.getCapability(level, pos, state, entity, direction) != null) {
                    return true;
                }
            } catch (RuntimeException | LinkageError ignored) { }
        }
        return false;
    }

    private static boolean hasFluid(ServerLevel level, BlockPos pos, BlockState state, BlockEntity entity) {
        try {
            if (Capabilities.FluidHandler.BLOCK.getCapability(level, pos, state, entity, null) != null) return true;
        } catch (RuntimeException | LinkageError ignored) { }
        for (Direction direction : Direction.values()) {
            try {
                if (Capabilities.FluidHandler.BLOCK.getCapability(level, pos, state, entity, direction) != null) {
                    return true;
                }
            } catch (RuntimeException | LinkageError ignored) { }
        }
        return false;
    }

    private static final class EdgeStats {
        int truncated;
    }

    private record ConduitComponent(int id, int size) { }

    private static boolean supports(Node node, String medium) {
        return switch (medium) {
            case "energy" -> node.energyCapable;
            case "item" -> node.itemCapable;
            case "fluid" -> node.fluidCapable;
            default -> true;
        };
    }

    private static EdgeStats buildEdges(ServerLevel level, List<Node> nodes, Map<BlockPos, Node> nodeByPos,
                                        Map<BlockPos, Set<String>> conduits, String medium,
                                        JsonArray edges, Set<String> edgeKeys) {
        EdgeStats stats = new EdgeStats();
        Map<BlockPos, ConduitComponent> component = conduitComponents(conduits, medium);
        Map<Integer, Integer> componentSizes = new HashMap<>();
        for (ConduitComponent value : component.values()) componentSizes.put(value.id(), value.size());
        Map<Integer, List<Node>> attached = new HashMap<>();

        int[] parent = new int[nodes.size()];
        for (int i = 0; i < parent.length; i++) parent[i] = i;
        for (Node node : nodes) {
            if (!supports(node, medium)) continue;
            Set<Integer> adjacentComponents = new LinkedHashSet<>();
            for (Direction direction : Direction.values()) {
                BlockPos neighborPos = node.pos.relative(direction);
                Node neighbor = nodeByPos.get(neighborPos);
                if (neighbor != null && supports(neighbor, medium)) {
                    union(parent, node.index, neighbor.index);
                    addEdge(edges, edgeKeys, node, neighbor, medium, 0, stats);
                }
                ConduitComponent comp = component.get(neighborPos);
                if (comp != null) adjacentComponents.add(comp.id());
            }
            for (int comp : adjacentComponents) attached.computeIfAbsent(comp, key -> new ArrayList<>()).add(node);
        }
        for (Map.Entry<Integer, List<Node>> groupEntry : attached.entrySet()) {
            List<Node> group = groupEntry.getValue();
            if (group.size() < 2) continue;
            group.sort((a, b) -> a.nodeId.compareTo(b.nodeId));
            int viaBlocks = componentSizes.getOrDefault(groupEntry.getKey(), 1);
            Node first = group.get(0);
            for (int i = 1; i < group.size(); i++) {
                Node other = group.get(i);
                union(parent, first.index, other.index);
                addEdge(edges, edgeKeys, first, other, medium, viaBlocks, stats);
            }
        }
        return stats;
    }

    private static void addEdge(JsonArray edges, Set<String> edgeKeys, Node a, Node b, String medium,
                                int viaBlocks, EdgeStats stats) {
        if (a.index == b.index) return;
        Node from = a.nodeId.compareTo(b.nodeId) <= 0 ? a : b;
        Node to = from == a ? b : a;
        String key = from.nodeId + "|" + to.nodeId + "|" + medium;
        if (!edgeKeys.add(key)) return;
        if (edges.size() >= MAX_EDGES) {
            stats.truncated++;
            return;
        }
        JsonObject edge = new JsonObject();
        edge.addProperty("fromNode", from.nodeId);
        edge.addProperty("toNode", to.nodeId);
        edge.addProperty("medium", medium);
        edge.addProperty("viaBlocks", viaBlocks);
        if (medium.equals("energy")) edge.addProperty("gridPending", true);
        edges.add(edge);
    }

    private static void assignGrids(List<Node> nodes, JsonArray edges, String medium) {
        if (!medium.equals("energy")) return;
        int[] parent = new int[nodes.size()];
        for (int i = 0; i < parent.length; i++) parent[i] = i;
        // Recompute connectivity for grid assignment from the emitted edges.
        Map<String, Node> byId = new HashMap<>();
        for (Node node : nodes) byId.put(node.nodeId, node);
        for (var element : edges) {
            JsonObject edge = element.getAsJsonObject();
            if (!edge.has("medium") || !"energy".equals(edge.get("medium").getAsString())) continue;
            Node a = byId.get(edge.get("fromNode").getAsString());
            Node b = byId.get(edge.get("toNode").getAsString());
            if (a != null && b != null) union(parent, a.index, b.index);
        }
        Map<Integer, String> gridByRoot = new LinkedHashMap<>();
        for (Node node : nodes) {
            if (!node.energyCapable) continue;
            int root = find(parent, node.index);
            String gridId = gridByRoot.computeIfAbsent(root, key -> "grid-" + (gridByRoot.size() + 1));
            node.grid = Integer.parseInt(gridId.substring("grid-".length()));
            node.json.addProperty("powerGridId", gridId);
        }
        for (var element : edges) {
            JsonObject edge = element.getAsJsonObject();
            if (!edge.has("medium") || !"energy".equals(edge.get("medium").getAsString())) continue;
            edge.remove("gridPending");
            Node a = byId.get(edge.get("fromNode").getAsString());
            if (a != null && a.grid > 0) edge.addProperty("powerGridId", "grid-" + a.grid);
        }
    }

    private static Map<BlockPos, ConduitComponent> conduitComponents(Map<BlockPos, Set<String>> conduits, String medium) {
        Map<BlockPos, Integer> ids = new HashMap<>();
        Map<Integer, Integer> sizes = new HashMap<>();
        int next = 0;
        for (BlockPos start : conduits.keySet()) {
            if (ids.containsKey(start)) continue;
            if (!conduits.get(start).contains(medium)) continue;
            int id = next++;
            int size = 0;
            ArrayDeque<BlockPos> queue = new ArrayDeque<>();
            queue.add(start);
            ids.put(start, id);
            while (!queue.isEmpty()) {
                BlockPos current = queue.poll();
                size++;
                for (Direction direction : Direction.values()) {
                    BlockPos neighbor = current.relative(direction);
                    Set<String> media = conduits.get(neighbor);
                    if (media == null || !media.contains(medium) || ids.containsKey(neighbor)) continue;
                    ids.put(neighbor, id);
                    queue.add(neighbor);
                }
            }
            sizes.put(id, size);
        }
        Map<BlockPos, ConduitComponent> component = new HashMap<>();
        for (Map.Entry<BlockPos, Integer> entry : ids.entrySet()) {
            int id = entry.getValue();
            component.put(entry.getKey(), new ConduitComponent(id, sizes.get(id)));
        }
        return component;
    }

    private static int find(int[] parent, int index) {
        while (parent[index] != index) {
            parent[index] = parent[parent[index]];
            index = parent[index];
        }
        return index;
    }

    private static void union(int[] parent, int a, int b) {
        int ra = find(parent, a), rb = find(parent, b);
        if (ra != rb) parent[rb] = ra;
    }

    private static boolean couldBeNode(String id) {
        return id.startsWith("mekanism:") || id.startsWith("mekanismgenerators:") || id.startsWith("create:")
                || isContainerPath(path(id)) || id.equals("minecraft:furnace") || id.equals("minecraft:smoker")
                || id.equals("minecraft:blast_furnace") || id.equals("minecraft:brewing_stand")
                || id.equals("minecraft:crafter") || id.equals("minecraft:dispenser")
                || id.equals("minecraft:dropper") || id.equals("farmersdelight:cooking_pot");
    }

    private static String path(String id) {
        int colon = id.indexOf(':');
        return colon < 0 ? id : id.substring(colon + 1);
    }

    private static boolean isGeneratorId(String id) {
        String path = path(id);
        return id.startsWith("mekanismgenerators:") || path.endsWith("_generator") || path.contains("generator")
                || path.contains("reactor_controller") || path.contains("turbine_controller")
                || path.contains("dynamo") || path.contains("water_wheel")
                || path.contains("steam_engine") || path.contains("windmill_bearing");
    }

    private static boolean isMachinePath(String path) {
        return path.contains("machine") || path.contains("mixer") || path.contains("press") || path.contains("saw")
                || path.contains("millstone") || path.contains("crusher") || path.contains("basin")
                || path.contains("deployer") || path.contains("drill") || path.contains("compactor")
                || path.contains("packager") || path.contains("depot") || path.contains("fan")
                || path.contains("enrich") || path.contains("infus") || path.contains("smelter")
                || path.contains("chamber") || path.contains("compressor") || path.contains("centrifuge");
    }

    private static boolean isContainerPath(String path) {
        return path.contains("chest") || path.contains("barrel") || path.contains("shulker")
                || path.contains("drawer") || path.contains("crate") || path.contains("cabinet")
                || path.contains("tank") || path.contains("bin") || path.contains("cell")
                || path.contains("drum") || path.contains("vault") || path.contains("storage");
    }

    private static Set<String> conduitMedia(String id) {
        String path = path(id);
        if (id.equals("minecraft:hopper")) return Set.of("item");
        if (path.contains("cube") || path.contains("battery") || path.contains("capacitor") || path.contains("induction"))
            return Set.of();
        Set<String> media = new TreeSet<>();
        if (path.contains("cable") || path.contains("wire") || path.contains("conductor")) media.add("energy");
        if (path.contains("transporter") || path.contains("logistical") || path.contains("chute")
                || path.contains("conveyor") || path.contains("belt") || path.contains("funnel")) media.add("item");
        if (path.contains("shaft") || path.contains("cog") || path.contains("gear") || path.contains("kinetic"))
            media.add("kinetic");
        if (path.contains("pipe") || path.contains("tube") || path.contains("duct") || path.contains("conduit")) {
            if (path.contains("fluid") || path.contains("pressurized") || path.contains("tube")) media.add("fluid");
            if (path.contains("item") || path.contains("logistical") || path.contains("transport")) media.add("item");
            if (media.isEmpty()) {
                media.add("item");
                media.add("fluid");
            }
        }
        if (path.contains("energy") && (path.contains("duct") || path.contains("pipe") || path.contains("transmitter")))
            media.add("energy");
        return media;
    }
}
