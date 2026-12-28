package org.simbridge;

import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.UnaryOperator;

import static java.nio.charset.StandardCharsets.*;

final class SimBridgeWebSocketServer implements AutoCloseable {
    static final int MAX_CLIENTS = 8;
    // Applies to the whole inbound text message, including all continuation frames.
    private static final int MAX_MESSAGE = 4 * 1024 * 1024;
    private static final String GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private final ServerSocket listener;
    private final Map<Socket, Session> clients = new ConcurrentHashMap<>();
    private final UnaryOperator<String> rpc;

    SimBridgeWebSocketServer(String host, int port, UnaryOperator<String> rpc) throws IOException {
        this(new ServerSocket(port, MAX_CLIENTS, InetAddress.getByName(host)), rpc);
    }

    SimBridgeWebSocketServer(ServerSocket listener, UnaryOperator<String> rpc) {
        this.listener = listener;
        this.rpc = rpc;
        Thread.ofVirtual().name("SIM-Bridge accept").start(this::accept);
    }

    int port() { return listener.getLocalPort(); }

    private void accept() {
        try {
            while (!listener.isClosed()) {
                Socket client = listener.accept();
                if (clients.size() >= MAX_CLIENTS) {
                    closeQuietly(client);
                    continue;
                }
                Session session = new Session();
                clients.put(client, session);
                if (listener.isClosed()) {
                    clients.remove(client);
                    closeQuietly(client);
                    return;
                }
                Thread.ofVirtual().name("SIM-Bridge session").start(() -> serve(client, session));
            }
        } catch (IOException e) {
            if (!listener.isClosed()) close();
        }
    }

    private static void closeQuietly(Socket client) {
        try {
            client.close();
        } catch (IOException ignored) {
            // An individual peer's close failure must not escape into the accept loop.
        }
    }

    private void serve(Socket client, Session session) {
        try (client) {
            client.setSoTimeout(5000);
            client.setTcpNoDelay(true);
            var in = new DataInputStream(new BufferedInputStream(client.getInputStream()));
            var out = new DataOutputStream(new BufferedOutputStream(client.getOutputStream()));
            if (!upgrade(in, out)) {
                out.writeBytes("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
                out.flush();
                return;
            }
            session.writer = out;
            client.setSoTimeout(120_000);
            try {
                if (listener.isClosed()) session.goingAway();
                else messages(in, session);
            } catch (ProtocolError e) {
                session.send(8, new byte[]{(byte)(e.code >>> 8), (byte)e.code});
            } catch (SocketTimeoutException e) {
                session.goingAway();
            }
        } catch (IOException ignored) {
            // Peer disconnect, failed handshake or listener shutdown.
        } finally {
            clients.remove(client);
        }
    }

    private static boolean upgrade(DataInputStream in, DataOutputStream out) throws IOException {
        StringBuilder head = new StringBuilder();
        while (head.length() < 8192) {
            head.append((char)in.readUnsignedByte());
            int n = head.length();
            if (n >= 4 && head.substring(n - 4).equals("\r\n\r\n")) break;
        }
        if (head.length() >= 8192) return false;
        String[] lines = head.toString().split("\r\n");
        if (!lines[0].matches("GET /[^\\s]* HTTP/1\\.1")) return false;
        Map<String, String> headers = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon <= 0) return false;
            String key = lines[i].substring(0, colon);
            if (!key.matches("[a-zA-Z0-9_-]+")
                    || headers.put(key, lines[i].substring(colon + 1).trim()) != null) return false;
        }
        // This endpoint controls a player. Browsers must not be able to drive it from a web page.
        if (headers.containsKey("Origin") || headers.getOrDefault("Host", "").isEmpty()
                || !"websocket".equalsIgnoreCase(headers.get("Upgrade"))
                || !"13".equals(headers.get("Sec-WebSocket-Version"))
                || Arrays.stream(headers.getOrDefault("Connection", "").split(","))
                    .noneMatch(s -> s.trim().equalsIgnoreCase("Upgrade"))) return false;
        String key = headers.getOrDefault("Sec-WebSocket-Key", "");
        if (!key.matches("[A-Za-z0-9+/]{22}==") || Base64.getDecoder().decode(key).length != 16) return false;
        try {
            byte[] digest = MessageDigest.getInstance("SHA-1").digest((key + GUID).getBytes(US_ASCII));
            out.writeBytes("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                    + "Sec-WebSocket-Accept: " + Base64.getEncoder().encodeToString(digest) + "\r\n\r\n");
            out.flush();
            return true;
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError(e);
        }
    }

    private static class ProtocolError extends IOException {
        final int code;
        ProtocolError(int code) { this.code = code; }
    }

    private void messages(DataInputStream in, Session session) throws IOException {
        ByteArrayOutputStream text = new ByteArrayOutputStream();
        boolean fragmented = false;
        while (true) {
            if (listener.isClosed()) { session.goingAway(); return; }
            int a;
            try {
                a = in.readUnsignedByte();
            } catch (SocketTimeoutException idle) {
                // Keep long-lived, idle TS sessions alive. A second timeout closes a silent peer.
                session.send(9, new byte[0]);
                a = in.readUnsignedByte();
            }
            int b = in.readUnsignedByte();
            int op = a & 15, size = b & 127;
            boolean fin = (a & 128) != 0;
            if ((a & 112) != 0 || b < 128 || (op >= 8 && (!fin || size > 125))) throw new ProtocolError(1002);
            long len = switch (size) {
                case 126 -> in.readUnsignedShort();
                case 127 -> in.readLong();
                default -> size;
            };
            if ((size == 126 && len < 126) || (size == 127 && len < 65536)) throw new ProtocolError(1002);
            if (op < 8 && len > MAX_MESSAGE - text.size()) throw new ProtocolError(1009);
            byte[] mask = new byte[4], data = new byte[(int)len];
            in.readFully(mask);
            in.readFully(data);
            for (int i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
            switch (op) {
                case 8 -> {
                    if (len == 1) throw new ProtocolError(1002);
                    if (len >= 2) {
                        int code = Short.toUnsignedInt(ByteBuffer.wrap(data).getShort());
                        if (code < 1000 || code == 1004 || code == 1005 || code == 1006
                                || (code > 1014 && code < 3000) || code >= 5000) throw new ProtocolError(1002);
                        decode(data, 2);
                    }
                    session.send(8, data);
                    return;
                }
                case 9 -> session.send(10, data);
                case 10 -> { }
                case 2 -> throw new ProtocolError(1003);
                case 0, 1 -> {
                    if ((op == 0) != fragmented) throw new ProtocolError(1002);
                    text.writeBytes(data);
                    fragmented = !fin;
                    if (fin) {
                        String request = decode(text.toByteArray(), 0);
                        text.reset();
                        if (listener.isClosed()) { session.goingAway(); return; }
                        String response = rpc.apply(request);
                        if (listener.isClosed()) { session.goingAway(); return; }
                        session.send(1, response.getBytes(UTF_8));
                    }
                }
                default -> throw new ProtocolError(1002);
            }
        }
    }

    private static String decode(byte[] data, int offset) throws ProtocolError {
        try {
            return UTF_8.newDecoder().decode(ByteBuffer.wrap(data, offset, data.length - offset)).toString();
        } catch (CharacterCodingException e) {
            throw new ProtocolError(1007);
        }
    }

    private static final class Session {
        volatile DataOutputStream writer;
        private boolean closed;

        void goingAway() throws IOException {
            send(8, new byte[]{3, (byte)233});
        }

        synchronized void send(int opcode, byte[] bytes) throws IOException {
            if (closed) return;
            if (opcode == 8) closed = true;
            DataOutputStream out = writer;
            out.writeByte(128 | opcode);
            int n = bytes.length;
            if (n < 126) out.writeByte(n);
            else if (n <= 65535) { out.writeByte(126); out.writeShort(n); }
            else { out.writeByte(127); out.writeLong(n); }
            out.write(bytes);
            out.flush();
        }
    }

    @Override public synchronized void close() {
        if (listener.isClosed()) return;
        try { listener.close(); } catch (IOException ignored) {}
        // Write Close before touching the read side. On Windows shutdownInput can abort the socket.
        // Never let a blocked peer's write hold up the server thread or other clients.
        clients.forEach((socket, session) -> Thread.startVirtualThread(() -> {
            if (session.writer == null) return; // serve() checks the listener again after upgrade
            try (socket) { session.goingAway(); } catch (IOException ignored) {}
        }));
        if (!clients.isEmpty()) Thread.startVirtualThread(() -> {
            try { Thread.sleep(1000); } catch (InterruptedException ignored) { }
            for (Socket client : clients.keySet()) closeQuietly(client);
        });
    }
}
