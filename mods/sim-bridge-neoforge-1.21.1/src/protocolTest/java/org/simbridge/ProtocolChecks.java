package org.simbridge;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.util.Arrays;

import static java.nio.charset.StandardCharsets.UTF_8;

/** Plain Java smoke tests. No game or external test framework is required. */
public final class ProtocolChecks {
    private static final String HOST = "127.0.0.1";
    private static final String UPGRADE = "GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n"
            + "Connection: keep-alive, Upgrade\r\nSec-WebSocket-Version: 13\r\n"
            + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    private static final BridgeRpc RPC = new BridgeRpc((method, params) -> {
        if (method.equals("window.close")) throw new BridgeRpc.Failure("Cursor occupied");
        JsonObject result = new JsonObject();
        result.addProperty("called", method);
        result.add("params", params);
        return result;
    });

    private static void check(boolean ok) {
        if (!ok) throw new AssertionError();
    }

    private static String request(String method, String params) {
        return "{\"jsonrpc\":\"2.0\",\"id\":\"厨锅\",\"method\":\"" + method + "\",\"params\":" + params + "}";
    }

    private static void expect(String method, String params, int code) {
        var reply = JsonParser.parseString(RPC.reply(request(method, params))).getAsJsonObject();
        check(reply.get("id").getAsString().equals("厨锅"));
        check(reply.get("jsonrpc").getAsString().equals("2.0"));
        if (code == 0) check(reply.getAsJsonObject("result").get("called").getAsString().equals(method));
        else check(reply.getAsJsonObject("error").get("code").getAsInt() == code);
    }

    private static void routing() {
        expect("bridge.handshake", "{\"protocolVersion\":1}", 0);
        expect("registry.snapshot", "{}", 0);
        expect("window.inspect", "{}", 0);
        expect("window.click", "{\"windowId\":1,\"slot\":0,\"button\":\"right\",\"shift\":true}", 0);
        expect("window.close", "{\"windowId\":1}", -32000);
        String face = "{\"position\":{\"x\":0,\"y\":70,\"z\":-5},\"face\":\"up\"";
        expect("world.interact_face", face + ",\"heldItem\":null}", 0);
        expect("world.interact_face", face + ",\"heldItem\":\"farmersdelight:iron_knife\",\"sneaking\":true}", 0);
        expect("world.interact_face", face + "}", -32602);
        expect("world.interact_face", face + ",\"heldItem\":\"#c:tools\"}", -32602);
        String machine = "{\"position\":{\"x\":0,\"y\":70,\"z\":-5}";
        expect("machine.inspect", machine + "}", 0);
        expect("machine.inspect", machine + ",\"dimension\":\"minecraft:overworld\"}", 0);
        expect("machine.inspect", machine + ",\"extra\":1}", -32602);
        expect("machine.inspect", machine + ",\"dimension\":1}", -32602);
        expect("machine.inspect", machine + ",\"dimension\":null}", -32602);
        expect("machine.inspect", "{\"position\":{\"x\":0,\"y\":70,\"z\":0,\"extra\":1}}", -32602);
        expect("machine.inspect", "{\"position\":{\"x\":0,\"y\":70}}", -32602);
        expect("machine.inspect", "{\"position\":{\"x\":0.5,\"y\":70,\"z\":0}}", -32602);
        expect("machine.inspect", "{\"position\":{\"x\":2147483648,\"y\":70,\"z\":0}}", -32602);
        expect("machine.inspect", "{\"position\":[]}", -32602);
        expect("machine.inspect", "{}", -32602);
        expect("machine.configure", machine + ",\"transmission\":\"item\",\"sides\":{\"up\":\"input\",\"east\":\"output\"},\"ejecting\":true}", 0);
        expect("machine.configure", machine + ",\"transmission\":\"energy\",\"sides\":{\"west\":\"input\"}}", 0);
        expect("machine.configure", machine + ",\"transmission\":\"item\",\"ejecting\":false}", 0);
        expect("machine.configure", machine + ",\"transmission\":\"item\"}", -32602);
        expect("machine.configure", machine + ",\"transmission\":\"item\",\"sides\":{}}", -32602);
        expect("machine.configure", machine + ",\"transmission\":\"heat\",\"ejecting\":true}", -32602);
        expect("machine.configure", machine + ",\"transmission\":\"item\",\"sides\":{\"up\":\"invalid\"}}", -32602);
        expect("machine.configure", machine + ",\"transmission\":\"item\",\"sides\":{\"center\":\"input\"}}", -32602);
        expect("snapshot.export", "{}", 0);
        expect("snapshot.export", "{\"radius\":24}", 0);
        expect("snapshot.export", "{\"radius\":1}", 0);
        expect("snapshot.export", "{\"radius\":32}", 0);
        expect("snapshot.export", "{\"radius\":0}", -32602);
        expect("snapshot.export", "{\"radius\":33}", -32602);
        expect("snapshot.export", "{\"radius\":24.5}", -32602);
        expect("snapshot.export", "{\"radius\":\"24\"}", -32602);
        expect("snapshot.export", "{\"radius\":null}", -32602);
        expect("snapshot.export", "{\"radius\":24,\"extra\":1}", -32602);
        expect("catalog.export", "{}", 0);
        expect("catalog.export", "{\"modFilter\":\"mekanism,create\",\"maxRecipes\":5000,\"includeTags\":false}", 0);
        expect("catalog.export", "{\"modFilter\":\"\",\"maxRecipes\":1,\"includeTags\":true}", 0);
        expect("catalog.export", "{\"maxRecipes\":0}", -32602);
        expect("catalog.export", "{\"maxRecipes\":5001}", -32602);
        expect("catalog.export", "{\"maxRecipes\":1.5}", -32602);
        expect("catalog.export", "{\"maxRecipes\":\"10\"}", -32602);
        expect("catalog.export", "{\"maxRecipes\":null}", -32602);
        expect("catalog.export", "{\"maxRecipes\":[]}", -32602);
        expect("catalog.export", "{\"modFilter\":1}", -32602);
        expect("catalog.export", "{\"modFilter\":null}", -32602);
        expect("catalog.export", "{\"modFilter\":[\"mekanism\"]}", -32602);
        expect("catalog.export", "{\"modFilter\":\"" + "a".repeat(512) + "\"}", 0);
        expect("catalog.export", "{\"modFilter\":\"" + "a".repeat(513) + "\"}", -32602);
        expect("catalog.export", "{\"modFilter\":\"" + "a,".repeat(31) + "a\"}", 0);
        expect("catalog.export", "{\"modFilter\":\"" + "a,".repeat(32) + "a\"}", -32602);
        expect("catalog.export", "{\"includeTags\":\"true\"}", -32602);
        expect("catalog.export", "{\"includeTags\":1}", -32602);
        expect("catalog.export", "{\"includeTags\":[]}", -32602);
        expect("catalog.export", "{\"extra\":1}", -32602);
        expect("world_topology.export", "{}", 0);
        expect("world_topology.export", "{\"radius\":1}", 0);
        expect("world_topology.export", "{\"radius\":32}", 0);
        expect("world_topology.export", "{\"radius\":0}", -32602);
        expect("world_topology.export", "{\"radius\":33}", -32602);
        expect("world_topology.export", "{\"radius\":24.5}", -32602);
        expect("world_topology.export", "{\"radius\":\"24\"}", -32602);
        expect("world_topology.export", "{\"radius\":null}", -32602);
        expect("world_topology.export", "{\"radius\":[]}", -32602);
        expect("world_topology.export", "{\"radius\":24,\"extra\":1}", -32602);
        energyProbe();
        expect("bridge.handshake", "{\"protocolVersion\":2}", -32602);
        expect("bridge.handshake", "{\"protocolVersion\":\"1\"}", -32602);
        expect("registry.snapshot", "{\"extra\":1}", -32602);
        expect("window.inspect", "{\"windowId\":-1}", -32602);
        expect("window.click", "{\"windowId\":1,\"slot\":1.5}", -32602);
        expect("window.click", "{\"windowId\":1,\"slot\":0,\"shift\":1}", -32602);
        expect("window.close", "{}", -32602);
        expect("other", "{}", -32601);
        check(RPC.reply("{").contains("-32700"));
        check(RPC.reply("[]").contains("-32600"));
        check(RPC.reply(request("window.inspect", "{}").replace("\"厨锅\"", "123")).contains("\"id\":123,"));
    }

    private static Socket connect(int port, boolean browser) throws IOException {
        Socket s = new Socket(HOST, port);
        s.setSoTimeout(4000);
        String headers = UPGRADE + (browser ? "Origin: https://example.org\r\n" : "") + "\r\n";
        s.getOutputStream().write(headers.getBytes(UTF_8));
        var reader = new BufferedReader(new InputStreamReader(s.getInputStream(), UTF_8));
        String response = reader.readLine();
        check(response.contains(browser ? "400" : "101"));
        String line;
        boolean accept = false;
        while (!(line = reader.readLine()).isEmpty())
            if (line.equals("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")) accept = true;
        check(browser != accept);
        return s;
    }

    private static void send(Socket s, int first, byte[] data) throws IOException {
        var out = new DataOutputStream(new BufferedOutputStream(s.getOutputStream()));
        out.writeByte(first);
        if (data.length < 126) out.writeByte(128 | data.length);
        else if (data.length <= 65535) { out.writeByte(254); out.writeShort(data.length); }
        else { out.writeByte(255); out.writeLong(data.length); }
        out.writeInt(0x01020304);
        byte[] masked = data.clone();
        for (int i = 0; i < masked.length; i++) masked[i] ^= (byte)((i & 3) + 1);
        out.write(masked);
        out.flush();
    }

    private static byte[] read(Socket s, int op) throws IOException {
        var in = new DataInputStream(s.getInputStream());
        check(in.readUnsignedByte() == (128 | op));
        int n = in.readUnsignedByte();
        check(n < 128);
        if (n == 126) n = in.readUnsignedShort();
        else if (n == 127) n = Math.toIntExact(in.readLong());
        byte[] data = new byte[n];
        in.readFully(data);
        return data;
    }

    private static void connectionLimit() throws IOException {
        // A TCP reset alone does not reliably make Socket.close() throw on every OS.
        // Give the first over-limit connection a real socket with a deterministic close failure.
        var listener = new ServerSocket(0, 8, InetAddress.getByName(HOST)) {
            private int accepted;
            volatile boolean injected;

            @Override public Socket accept() throws IOException {
                if (++accepted != SimBridgeWebSocketServer.MAX_CLIENTS + 1) return super.accept();
                Socket rejected = new Socket() {
                    @Override public void close() throws IOException {
                        super.close();
                        injected = true;
                        throw new IOException("Injected peer close failure");
                    }
                };
                implAccept(rejected);
                return rejected;
            }
        };
        try (var server = new SimBridgeWebSocketServer(listener, RPC::reply)) {
            int port = server.port();
            Socket[] active = new Socket[SimBridgeWebSocketServer.MAX_CLIENTS];
            try {
                for (int i = 0; i < active.length; i++) active[i] = connect(port, false);
                // The second rejection proves the accept loop advanced past the injected exception.
                for (int i = 0; i < 2; i++) {
                    try (Socket extra = new Socket(HOST, port)) {
                        extra.setSoTimeout(4000);
                        check(extra.getInputStream().read() == -1);
                    }
                }
                check(listener.injected && !listener.isClosed());
                send(active[0], 137, new byte[]{42});
                check(Arrays.equals(read(active[0], 10), new byte[]{42}));

                active[0].setSoLinger(true, 0);
                active[0].close(); // abrupt reset on an established session
                for (int i = 1; i < active.length; i++) {
                    send(active[i], 136, new byte[0]);
                    check(read(active[i], 8).length == 0);
                }
            } finally {
                for (Socket socket : active) if (socket != null) socket.close();
            }
            try (Socket fresh = connect(port, false)) {
                String message = request("bridge.handshake", "{\"protocolVersion\":1}");
                send(fresh, 129, message.getBytes(UTF_8));
                check(new String(read(fresh, 1), UTF_8).equals(RPC.reply(message)));
            }
        }
    }

    private static void frames(int port) throws IOException {
        try (Socket s = connect(port, false)) {
            String request = request("window.inspect", "{}");
            byte[] bytes = request.getBytes(UTF_8);
            int split = request.indexOf('厨') + 1;
            send(s, 1, Arrays.copyOf(bytes, split));
            send(s, 137, new byte[]{7});
            check(Arrays.equals(read(s, 10), new byte[]{7}));
            send(s, 138, new byte[0]);
            send(s, 128, Arrays.copyOfRange(bytes, split, bytes.length));
            check(new String(read(s, 1), UTF_8).equals(RPC.reply(request)));
            for (int n : new int[]{125, 126, 65535, 65536}) {
                String message = request.replace("厨锅", "x".repeat(n - request.length() + 2));
                send(s, 129, message.getBytes(UTF_8));
                check(new String(read(s, 1), UTF_8).equals(RPC.reply(message)));
            }
            send(s, 136, new byte[]{3, (byte)232});
            check(ByteBuffer.wrap(read(s, 8)).getShort() == 1000);
        }
        try (Socket ignored = connect(port, true)) { }
        try (Socket s = connect(port, false)) {
            s.getOutputStream().write(new byte[]{(byte)129, 0});
            check(ByteBuffer.wrap(read(s, 8)).getShort() == 1002);
        }
        try (Socket s = connect(port, false)) {
            send(s, 129, new byte[]{(byte)255});
            check(ByteBuffer.wrap(read(s, 8)).getShort() == 1007);
        }
    }

    private static void largeMessages(int port) throws IOException {
        final int rpcLimit = 1024 * 1024;
        final int frameLimit = 4 * 1024 * 1024;
        String request = request("registry.snapshot", "{}");
        byte[] expected = RPC.reply(request).getBytes(UTF_8);
        byte[] requestBytes = request.getBytes(UTF_8);
        byte[] exact = Arrays.copyOf(requestBytes, rpcLimit);
        Arrays.fill(exact, requestBytes.length, rpcLimit, (byte)' ');
        try (Socket s = connect(port, false)) {
            send(s, 129, exact);
            check(Arrays.equals(read(s, 1), expected));
            send(s, 1, Arrays.copyOf(exact, rpcLimit / 2));
            send(s, 128, Arrays.copyOfRange(exact, rpcLimit / 2, rpcLimit));
            check(Arrays.equals(read(s, 1), expected));

            byte[] tooLarge = Arrays.copyOf(requestBytes, rpcLimit + 1);
            Arrays.fill(tooLarge, requestBytes.length, rpcLimit + 1, (byte)' ');
            send(s, 129, tooLarge);
            JsonObject error = JsonParser.parseString(new String(read(s, 1), UTF_8)).getAsJsonObject();
            check(error.getAsJsonObject("error").get("code").getAsInt() == -32600);
            check("Request too large".equals(error.getAsJsonObject("error").get("message").getAsString()));
        }
        // An oversized WebSocket frame header must be rejected before waiting for its mask and payload.
        byte[] frameExact = Arrays.copyOf(requestBytes, frameLimit);
        Arrays.fill(frameExact, requestBytes.length, frameLimit, (byte)' ');
        for (int prefix : new int[]{0, frameLimit / 2}) {
            try (Socket s = connect(port, false)) {
                if (prefix > 0) send(s, 1, Arrays.copyOf(frameExact, prefix));
                int first = prefix == 0 ? 129 : 128;
                s.getOutputStream().write(ByteBuffer.allocate(10).put((byte)first).put((byte)255)
                        .putLong(frameLimit - prefix + 1L).array());
                check(ByteBuffer.wrap(read(s, 8)).getShort() == 1009);
            }
        }

        // Outbound registry snapshots have no inbound message cap. Check UTF-8 bytes end to end.
        JsonObject snapshot = JsonParser.parseString("""
                {"loadedMods":["farmersdelight"],"tags":{},"blocks":{},"entities":{},"recipes":[],
                 "items":{"farmersdelight:onion":{"numericId":3100,"stackSize":64}}}
                """).getAsJsonObject();
        JsonObject items = snapshot.getAsJsonObject("items");
        for (int i = 0; i < 60000; i++) {
            JsonObject item = new JsonObject();
            item.addProperty("numericId", 4000 + i);
            item.addProperty("stackSize", 64);
            item.addProperty("displayName", "测试物品");
            items.add("sim:fixture_" + i, item);
        }
        BridgeRpc large = new BridgeRpc((method, params) -> snapshot);
        byte[] reply = large.reply(request).getBytes(UTF_8);
        check(reply.length > frameLimit);
        try (var server = new SimBridgeWebSocketServer(HOST, 0, large::reply);
             Socket s = connect(server.port(), false)) {
            send(s, 129, requestBytes);
            check(Arrays.equals(read(s, 1), reply));
            send(s, 137, new byte[]{42});
            check(Arrays.equals(read(s, 10), new byte[]{42}));
        }
        System.out.println("1 MiB RPC boundary, 4 MiB frame boundary and " + reply.length + "-byte snapshot passed");
    }

    public static final class FakeEnergyContainer {
        public long getEnergy() { return 1234L; }
        public long getMaxEnergy() { return 5000L; }
    }

    public static final class FakeEnergyMachine {
        private final FakeEnergyContainer container = new FakeEnergyContainer();
        public FakeEnergyContainer getEnergyContainer() { return container; }
    }

    public static final class FakeInvalidMachine {
        public Object getEnergyContainer() { return new Object(); }
    }

    public static final class FakeNoEnergyMachine { }

    private static void energyProbe() {
        check(new EnergyProbe.Reading(1234L, 5000L).equals(EnergyProbe.reflect(new FakeEnergyMachine())));
        check(EnergyProbe.reflect(new FakeInvalidMachine()) == null);
        check(EnergyProbe.reflect(new FakeNoEnergyMachine()) == null);
        check(EnergyProbe.reflect(null) == null);
    }

    private static void verifyRebind(int port) throws IOException, InterruptedException {
        // Windows may briefly retain the local endpoint even after the peer observes EOF.
        long deadline = System.nanoTime() + 2_000_000_000L;
        while (true) {
            try (var rebound = new ServerSocket(port, 1, InetAddress.getByName(HOST))) {
                check(rebound.isBound());
                return;
            } catch (BindException busy) {
                if (System.nanoTime() >= deadline) throw busy;
                Thread.sleep(10);
            }
        }
    }

    public static void main(String[] args) throws IOException, InterruptedException {
        routing();
        var recipe = JsonParser.parseString("[{ \"z\": [2,1], \"a\": {\"c\":2,\"b\":1} }]");
        check(CatalogExport.sortedKeys(recipe).toString().equals("[{\"a\":{\"b\":1,\"c\":2},\"z\":[2,1]}]"));
        boolean[] closed = {false};
        var pages = java.util.stream.Stream.of("a", "b").filter(s -> !s.isEmpty()).onClose(() -> closed[0] = true);
        check(JeiDumpSupport.streamValues(pages).equals(java.util.List.of("a", "b")) && closed[0]);
        connectionLimit();
        try (var server = new SimBridgeWebSocketServer(HOST, 0, RPC::reply)) {
            frames(server.port());
            largeMessages(server.port());
        }
        // Exercise both an already-blocked reader and a stop racing completion of HTTP upgrade.
        for (int i = 0; i < 20; i++) {
            int port;
            try (var server = new SimBridgeWebSocketServer(HOST, 0, RPC::reply);
                 Socket s = connect(server.port(), false)) {
                port = server.port();
                if ((i & 1) == 0) {
                    send(s, 137, new byte[0]);
                    check(read(s, 10).length == 0);
                }
                server.close();
                check(ByteBuffer.wrap(read(s, 8)).getShort() == 1001);
                // The Close frame precedes TCP teardown. Wait for EOF before rebinding on Windows.
                check(s.getInputStream().read() == -1);
            }
            verifyRebind(port);
        }
        System.out.println("SIM-Bridge protocol and loopback WebSocket checks passed");
    }
}
