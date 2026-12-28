import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { BridgeRequest, ModBridgeTransport } from '../src/modding/bridge-protocol.js';

// Test-only RFC 6455 subset: masked, unfragmented text requests and close.
// Responses include 64-bit lengths because registry.snapshot exceeds 64 KiB.
function frame(payload: Buffer, opcode = 1) {
  const n = payload.length;
  const header = Buffer.alloc(n < 126 ? 2 : n <= 65535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  header[1] = header.length === 2 ? n : header.length === 4 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(n, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([header, payload]);
}

export async function loopbackBridge(backend: ModBridgeTransport) {
  const sockets = new Set<Duplex>();
  const server = createServer();
  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    if (!key || req.headers['sec-websocket-version'] !== '13') return socket.destroy();
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '
      + accept + '\r\n\r\n');
    const abort = new AbortController();
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { sockets.delete(socket); abort.abort(); });
    let buffer = Buffer.alloc(0);
    const receive = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 15, length = buffer[1] & 127;
        if (!(buffer[0] & 128) || !(buffer[1] & 128)) return socket.destroy();
        const offset = length === 127 ? 10 : length === 126 ? 4 : 2;
        if (buffer.length < offset + 4) return;
        const n = offset === 10 ? Number(buffer.readBigUInt64BE(2)) : offset === 4 ? buffer.readUInt16BE(2) : length;
        if (n > 1 << 20) return socket.destroy();
        if (buffer.length < offset + 4 + n) return;
        const data = buffer.subarray(offset + 4, offset + 4 + n);
        for (let i = 0; i < n; i++) data[i] ^= buffer[offset + i % 4];
        buffer = buffer.subarray(offset + 4 + n);
        if (opcode === 8) return socket.end(frame(data, 8));
        if (opcode !== 1) return socket.destroy();
        let msg: BridgeRequest;
        try { msg = JSON.parse(data.toString()); } catch { return socket.destroy(); }
        void backend.request(msg, abort.signal).then(response => {
          if (!socket.destroyed) socket.write(frame(Buffer.from(JSON.stringify(response))));
        }, () => socket.destroy());
      }
    };
    socket.on('data', receive);
    receive(head);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing TCP port');
  const disconnect = () => { for (const socket of sockets) socket.destroy(); };
  return { url: 'ws://127.0.0.1:' + address.port, disconnect, close: () => {
    disconnect();
    return new Promise<void>(resolve => server.close(() => resolve()));
  } };
}
