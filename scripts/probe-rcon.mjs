import net from 'node:net';

export class RconClient {
  constructor(host, port, password) {
    this.host = host;
    this.port = port;
    this.password = password;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.authPending = null;
    this.tail = Promise.resolve();
  }
  sendPacket(id, type, body) {
    const bodyBuf = Buffer.from(body, 'utf8');
    const length = 4 + 4 + bodyBuf.length + 2;
    const packet = Buffer.alloc(4 + length);
    packet.writeInt32LE(length, 0);
    packet.writeInt32LE(id, 4);
    packet.writeInt32LE(type, 8);
    bodyBuf.copy(packet, 12);
    packet.writeUInt16LE(0, 12 + bodyBuf.length);
    this.socket.write(packet);
  }
  handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readInt32LE(0);
      if (this.buffer.length < 4 + length) return;
      const packet = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      const id = packet.readInt32LE(0);
      const type = packet.readInt32LE(4);
      const body = packet.subarray(8, Math.max(8, packet.length - 2)).toString('utf8');
      if (this.authPending && type === 2) {
        const pending = this.authPending;
        this.authPending = null;
        clearTimeout(pending.timer);
        if (id === -1) pending.reject(new Error('RCON_AUTH_FAILED'));
        else pending.resolve(body);
        continue;
      }
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(body);
      }
    }
  }
  async connect() {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.on('data', chunk => this.handleData(chunk));
        resolve();
      });
    });
    const id = this.nextId++;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('RCON_AUTH_TIMEOUT')), 8000);
      this.authPending = { resolve, reject, timer };
      this.sendPacket(id, 3, this.password);
    });
  }
  command(cmd) {
    const run = async () => {
      const id = this.nextId++;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`RCON_TIMEOUT: ${cmd}`)); }, 10000);
        this.pending.set(id, { resolve, reject, timer });
        this.sendPacket(id, 2, cmd);
      });
    };
    const next = this.tail.then(run, run);
    this.tail = next.then(() => {}, () => {});
    return next;
  }
  close() {
    try { this.socket?.destroy(); } catch {}
  }
}
