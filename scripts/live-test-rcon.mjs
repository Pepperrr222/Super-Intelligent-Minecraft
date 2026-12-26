import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = 'D:/Games/MinecraftServers/1.21.1 Vanila';
const propertiesPath = path.join(serverDir, 'server.properties');
const backupPath = path.join(serverDir, 'server.properties.sim-live-backup');
const secretPath = path.join(projectRoot, 'logs/live-test-rcon.local.json');
const port = 25575;

function setProperty(text, key, value) {
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  return pattern.test(text) ? text.replace(pattern, `${key}=${value}`) : `${text.trimEnd()}\n${key}=${value}\n`;
}

function setup() {
  if (fs.existsSync(backupPath)) throw new Error('A previous live-test backup exists; restore it before setup.');
  const original = fs.readFileSync(propertiesPath, 'utf8');
  fs.copyFileSync(propertiesPath, backupPath, fs.constants.COPYFILE_EXCL);
  const password = randomBytes(24).toString('base64url');
  let updated = setProperty(original, 'enable-rcon', 'true');
  updated = setProperty(updated, 'rcon.port', String(port));
  updated = setProperty(updated, 'rcon.password', password);
  fs.writeFileSync(propertiesPath, updated, 'utf8');
  fs.mkdirSync(path.dirname(secretPath), { recursive: true });
  fs.writeFileSync(secretPath, JSON.stringify({ host: '127.0.0.1', port, password }, null, 2) + '\n', { mode: 0o600 });
  console.log('Temporary local RCON configured; original properties backed up.');
}

function restore() {
  if (!fs.existsSync(backupPath)) throw new Error('No live-test backup exists.');
  fs.copyFileSync(backupPath, propertiesPath);
  fs.rmSync(backupPath, { force: true });
  fs.rmSync(secretPath, { force: true });
  console.log('Original server properties restored; temporary RCON secret removed.');
}

function encode(id, type, body) {
  const payload = Buffer.from(body, 'utf8');
  const packet = Buffer.alloc(4 + 4 + 4 + payload.length + 2);
  packet.writeInt32LE(4 + 4 + payload.length + 2, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  payload.copy(packet, 12);
  return packet;
}

async function readPacket(socket, state) {
  const header = await readExactly(socket, 4, state);
  const length = header.readInt32LE(0);
  if (length < 10 || length > 4 * 1024 * 1024) throw new Error(`Invalid RCON packet length: ${length}`);
  const body = await readExactly(socket, length, state);
  return { id: body.readInt32LE(0), type: body.readInt32LE(4), text: body.subarray(8, -2).toString('utf8') };
}

function readExactly(socket, length, state) {
  if (state.buffer.length >= length) {
    const result = state.buffer.subarray(0, length);
    state.buffer = state.buffer.subarray(length);
    return Promise.resolve(result);
  }
  return new Promise((resolve, reject) => {
    const onData = chunk => {
      state.buffer = Buffer.concat([state.buffer, chunk]);
      if (state.buffer.length < length) return;
      socket.off('data', onData);
      socket.off('error', onError);
      const result = state.buffer.subarray(0, length);
      state.buffer = state.buffer.subarray(length);
      resolve(result);
    };
    const onError = error => { socket.off('data', onData); reject(error); };
    socket.on('data', onData);
    socket.once('error', onError);
  });
}

async function command(commands) {
  const secret = JSON.parse(fs.readFileSync(secretPath, 'utf8'));
  const socket = net.createConnection({ host: secret.host, port: secret.port });
  const state = { buffer: Buffer.alloc(0) };
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  try {
    socket.write(encode(0x0a0b0c0d, 3, secret.password));
    const auth = await readPacket(socket, state);
    if (auth.id !== 0x0a0b0c0d || auth.type !== 2) throw new Error('RCON authentication failed.');
    const responses = [];
    for (let index = 0; index < commands.length; index++) {
      const id = index + 1;
      socket.write(encode(id, 2, commands[index]));
      const response = await readPacket(socket, state);
      if (response.id !== id || response.type !== 0) throw new Error(`Unexpected RCON response for command ${index + 1}.`);
      responses.push(response.text);
    }
    return responses;
  } finally {
    socket.end();
  }
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'setup') setup();
else if (mode === 'restore') restore();
else if (mode === 'command') {
  const commands = args.length ? args : fs.readFileSync(0, 'utf8').split(/\r?\n/).filter(line => line.trim());
  const responses = await command(commands);
  for (let index = 0; index < responses.length; index++) console.log(`[${index + 1}] ${responses[index] || '(empty response)'}`);
} else throw new Error('Usage: live-test-rcon.mjs setup|restore|command [commands...]');
