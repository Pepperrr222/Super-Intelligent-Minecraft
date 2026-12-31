package org.simbridge;

import com.google.gson.*;
import com.google.gson.stream.JsonReader;
import com.google.gson.stream.JsonToken;

import java.io.IOException;
import java.io.StringReader;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Set;
import java.util.concurrent.CompletionException;
import java.util.function.BiFunction;
import java.util.regex.Pattern;

/** Protocol v1 is a strict subset of JSON-RPC: one request with an ID, no batches. */
final class BridgeRpc {
    private static final Pattern RESOURCE = Pattern.compile("(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+");
    private static final Set<String> FACES = Set.of("up", "down", "north", "south", "west", "east");
    private static final Set<String> TRANSMISSIONS = Set.of("item", "energy", "chemical", "fluid");
    private static final Set<String> SIDE_MODES = Set.of(
            "none", "input", "input_1", "input_2", "output", "output_1", "output_2", "input_output", "energy", "extra");
    private static final BigDecimal MAX_ID = BigDecimal.valueOf(9007199254740991L);
    private static final int MAX_REQUEST_BYTES = 1024 * 1024;
    private static final int MAX_MOD_FILTER_LENGTH = 512;
    private static final int MAX_MOD_FILTER_ENTRIES = 32;
    private final BiFunction<String, JsonObject, JsonObject> dispatch;

    BridgeRpc(BiFunction<String, JsonObject, JsonObject> dispatch) {
        this.dispatch = dispatch;
    }

    static final class Failure extends RuntimeException {
        final int code;
        Failure(String message) { this(-32000, message); }
        Failure(int code, String message) { super(message); this.code = code; }
    }

    String reply(String message) {
        JsonObject response = new JsonObject();
        response.addProperty("jsonrpc", "2.0");
        response.add("id", JsonNull.INSTANCE);
        try {
            if (message.getBytes(StandardCharsets.UTF_8).length > MAX_REQUEST_BYTES) {
                throw new Failure(-32600, "Request too large");
            }
            JsonElement root;
            try (JsonReader reader = new JsonReader(new StringReader(message))) {
                root = parse(reader, 0);
                if (reader.peek() != JsonToken.END_DOCUMENT) throw new IOException();
            } catch (IOException | IllegalStateException | NumberFormatException e) {
                throw new Failure(-32700, "Parse error");
            }
            if (!root.isJsonObject()) throw invalid();
            JsonObject request = root.getAsJsonObject();
            JsonElement id = request.get("id");
            if (!string(id) && !integer(id)) throw invalid();
            response.add("id", id);
            if (!request.keySet().equals(Set.of("id", "jsonrpc", "method", "params"))
                    || !new JsonPrimitive("2.0").equals(request.get("jsonrpc"))
                    || !string(request.get("method"))) throw invalid();
            String method = request.get("method").getAsString();
            require(request.get("params").isJsonObject());
            JsonObject params = request.getAsJsonObject("params");
            validate(method, params);
            response.add("result", dispatch.apply(method, params));
        } catch (RuntimeException e) {
            Throwable cause = e instanceof CompletionException ? e.getCause() : e;
            Failure failure = cause instanceof Failure f ? f : new Failure(-32603, "Internal error");
            JsonObject error = new JsonObject();
            error.addProperty("code", failure.code);
            error.addProperty("message", failure.getMessage());
            response.add("error", error);
        }
        return response.toString();
    }

    // Gson 2.10 JsonParser enables lenient parsing. Keep the reader strict and bound nesting.
    private static JsonElement parse(JsonReader reader, int depth) throws IOException {
        if (depth > 12) throw new IOException();
        return switch (reader.peek()) {
            case BEGIN_OBJECT -> {
                reader.beginObject();
                JsonObject object = new JsonObject();
                while (reader.hasNext()) {
                    String key = reader.nextName();
                    if (object.has(key)) throw new IOException();
                    object.add(key, parse(reader, depth + 1));
                }
                reader.endObject();
                yield object;
            }
            case BEGIN_ARRAY -> {
                reader.beginArray();
                while (reader.hasNext()) parse(reader, depth + 1);
                reader.endArray();
                yield new JsonArray(); // no valid v1 parameter accepts an array
            }
            case STRING -> new JsonPrimitive(reader.nextString());
            case NUMBER -> new JsonPrimitive(new BigDecimal(reader.nextString()));
            case BOOLEAN -> new JsonPrimitive(reader.nextBoolean());
            case NULL -> { reader.nextNull(); yield JsonNull.INSTANCE; }
            default -> throw new IOException();
        };
    }

    private static Failure invalid() { return new Failure(-32600, "Invalid request"); }
    private static void require(boolean ok) {
        if (!ok) throw new Failure(-32602, "Invalid params");
    }

    private static boolean string(JsonElement v) {
        return v instanceof JsonPrimitive p && p.isString();
    }

    private static boolean integer(JsonElement v) {
        if (!(v instanceof JsonPrimitive p) || !p.isNumber()) return false;
        BigDecimal n = p.getAsBigDecimal();
        return n.abs().compareTo(MAX_ID) <= 0 && n.stripTrailingZeros().scale() <= 0;
    }

    private static void index(JsonElement v) {
        require(integer(v) && v.getAsLong() >= 0 && v.getAsLong() <= Integer.MAX_VALUE);
    }

    private static void fields(JsonObject o, String... names) {
        require(Arrays.asList(names).containsAll(o.keySet()));
    }

    private static void flag(JsonObject o, String key) {
        require(!o.has(key) || (o.get(key) instanceof JsonPrimitive p && p.isBoolean()));
    }

    private static void resource(JsonElement v) {
        require(string(v) && RESOURCE.matcher(v.getAsString()).matches());
    }

    private static void blockPosition(JsonElement v) {
        require(v instanceof JsonObject);
        JsonObject pos = v.getAsJsonObject();
        fields(pos, "x", "y", "z");
        for (String key : Set.of("x", "y", "z")) {
            JsonElement coordinate = pos.get(key);
            require(integer(coordinate)
                    && coordinate.getAsLong() >= Integer.MIN_VALUE && coordinate.getAsLong() <= Integer.MAX_VALUE);
        }
    }

    private static void validate(String method, JsonObject o) {
        switch (method) {
            case "bridge.handshake" -> {
                fields(o, "protocolVersion");
                JsonElement v = o.get("protocolVersion");
                require(integer(v) && v.getAsLong() == 1);
            }
            case "registry.snapshot" -> fields(o);
            case "window.inspect", "window.close" -> {
                fields(o, "windowId");
                if (o.has("windowId") || method.equals("window.close")) index(o.get("windowId"));
            }
            case "window.click" -> {
                fields(o, "windowId", "slot", "button", "shift");
                index(o.get("windowId"));
                index(o.get("slot"));
                require(!o.has("button") || (string(o.get("button"))
                        && Set.of("left", "right").contains(o.get("button").getAsString())));
                flag(o, "shift");
            }
            case "world.interact_face" -> {
                fields(o, "position", "dimension", "face", "heldItem", "sneaking");
                require(o.get("position") instanceof JsonObject);
                JsonObject pos = o.getAsJsonObject("position");
                fields(pos, "x", "y", "z");
                for (String key : Set.of("x", "y", "z")) {
                    JsonElement v = pos.get(key);
                    require(integer(v) && v.getAsLong() >= Integer.MIN_VALUE && v.getAsLong() <= Integer.MAX_VALUE);
                }
                if (o.has("dimension")) resource(o.get("dimension"));
                require(string(o.get("face")) && FACES.contains(o.get("face").getAsString()));
                require(o.has("heldItem"));
                if (!o.get("heldItem").isJsonNull()) resource(o.get("heldItem"));
                flag(o, "sneaking");
            }
            case "machine.inspect" -> {
                fields(o, "position", "dimension");
                blockPosition(o.get("position"));
                if (o.has("dimension")) resource(o.get("dimension"));
            }
            case "machine.configure" -> {
                fields(o, "position", "dimension", "transmission", "sides", "ejecting");
                blockPosition(o.get("position"));
                if (o.has("dimension")) resource(o.get("dimension"));
                require(string(o.get("transmission")) && TRANSMISSIONS.contains(o.get("transmission").getAsString()));
                require(o.has("sides") || o.has("ejecting"));
                if (o.has("sides")) {
                    require(o.get("sides") instanceof JsonObject);
                    JsonObject sides = o.getAsJsonObject("sides");
                    require(sides.size() > 0);
                    for (var entry : sides.entrySet()) {
                        require(FACES.contains(entry.getKey()));
                        require(string(entry.getValue()) && SIDE_MODES.contains(entry.getValue().getAsString()));
                    }
                }
                flag(o, "ejecting");
            }
            case "snapshot.export" -> {
                fields(o, "radius");
                if (o.has("radius")) {
                    JsonElement v = o.get("radius");
                    require(integer(v) && v.getAsLong() >= 1 && v.getAsLong() <= 32);
                }
            }
            case "catalog.export" -> {
                fields(o, "modFilter", "maxRecipes", "includeTags");
                if (o.has("modFilter")) {
                    require(string(o.get("modFilter")));
                    String filter = o.get("modFilter").getAsString();
                    require(filter.length() <= MAX_MOD_FILTER_LENGTH);
                    int entries = 0;
                    for (String part : filter.split(",")) {
                        if (!part.trim().isEmpty() && ++entries > MAX_MOD_FILTER_ENTRIES) require(false);
                    }
                }
                if (o.has("maxRecipes")) {
                    JsonElement v = o.get("maxRecipes");
                    require(integer(v) && v.getAsLong() >= 1 && v.getAsLong() <= 5000);
                }
                flag(o, "includeTags");
            }
            case "world_topology.export" -> {
                fields(o, "radius");
                if (o.has("radius")) {
                    JsonElement v = o.get("radius");
                    require(integer(v) && v.getAsLong() >= 1 && v.getAsLong() <= 32);
                }
            }
            default -> throw new Failure(-32601, "Method not found");
        }
    }
}
