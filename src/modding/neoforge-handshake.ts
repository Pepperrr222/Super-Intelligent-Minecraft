import type { Bot } from 'mineflayer';

export interface NeoForgeChannelEntry {
  id: string;
  version: string;
  /** 0 = SERVERBOUND, 1 = CLIENTBOUND, undefined = bidirectional */
  flow?: 0 | 1;
  optional: boolean;
}

export type NeoForgeNetworkChannels = {
  configuration?: readonly NeoForgeChannelEntry[];
  play?: readonly NeoForgeChannelEntry[];
};

export interface NeoForgeCompatOptions {
  /** Extra play-phase mod payload channels beyond NeoForge built-ins. */
  extraPlayChannels?: readonly NeoForgeChannelEntry[];
  /** Extra configuration-phase mod payload channels beyond NeoForge built-ins. */
  extraConfigChannels?: readonly NeoForgeChannelEntry[];
  /** Server-provided channel lists fetched from the bridge handshake. */
  networkChannels?: NeoForgeNetworkChannels;
}

const NEOFORGE_CONFIG_CHANNELS: readonly NeoForgeChannelEntry[] = [
  { id: 'neoforge:config_file', version: '1', flow: 1, optional: true },
  { id: 'neoforge:frozen_registry_sync_start', version: '1', flow: 1, optional: true },
  { id: 'neoforge:frozen_registry', version: '1', flow: 1, optional: true },
  { id: 'neoforge:frozen_registry_sync_completed', version: '1', optional: true },
  { id: 'neoforge:known_registry_data_maps', version: '1', flow: 1, optional: true },
  { id: 'neoforge:known_registry_data_maps_reply', version: '1', flow: 0, optional: true },
  { id: 'neoforge:extensible_enum_data', version: '1', flow: 1, optional: true },
  { id: 'neoforge:extensible_enum_ack', version: '1', flow: 0, optional: true },
  { id: 'neoforge:feature_flags', version: '1', flow: 1, optional: true },
  { id: 'neoforge:feature_flags_ack', version: '1', flow: 0, optional: true },
];

const NEOFORGE_PLAY_CHANNELS: readonly NeoForgeChannelEntry[] = [
  { id: 'neoforge:advanced_add_entity', version: '1', flow: 1, optional: true },
  { id: 'neoforge:advanced_open_screen', version: '1', flow: 1, optional: true },
  { id: 'neoforge:auxiliary_light_data', version: '1', flow: 1, optional: true },
  { id: 'neoforge:registry_data_map_sync', version: '1', flow: 1, optional: true },
  { id: 'neoforge:advanced_container_set_data', version: '1', flow: 1, optional: true },
  { id: 'neoforge:custom_time_packet', version: '1', flow: 1, optional: true },
  { id: 'neoforge:sync_attachments', version: '1', flow: 1, optional: true },
];

export const FARMERS_DELIGHT_PLAY_CHANNELS: readonly NeoForgeChannelEntry[] = [
  { id: 'farmersdelight:flip_skillet', version: '1', flow: 0, optional: false },
  { id: 'farmersdelight:rich_soil_boost_particles', version: '1', flow: 1, optional: false },
];

/** Deduplicate by channel id; later (server-provided) entries replace earlier defaults. */
export function mergeNeoForgeChannels(
  defaults: readonly NeoForgeChannelEntry[],
  extra: readonly NeoForgeChannelEntry[] = [],
  server: readonly NeoForgeChannelEntry[] = [],
): NeoForgeChannelEntry[] {
  const merged = new Map<string, NeoForgeChannelEntry>();
  for (const entry of [...defaults, ...extra, ...server]) merged.set(entry.id, entry);
  return [...merged.values()];
}

export function resolveNeoForgeChannels(options: NeoForgeCompatOptions = {}) {
  const provided = options.networkChannels;
  return {
    configuration: mergeNeoForgeChannels(
      NEOFORGE_CONFIG_CHANNELS, options.extraConfigChannels ?? [], provided?.configuration ?? []),
    play: mergeNeoForgeChannels(
      NEOFORGE_PLAY_CHANNELS,
      provided ? options.extraPlayChannels ?? [] : options.extraPlayChannels ?? FARMERS_DELIGHT_PLAY_CHANNELS,
      provided?.play ?? []),
  };
}

function encodeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeString(text: string): Buffer {
  const utf8 = Buffer.from(text, 'utf8');
  return Buffer.concat([encodeVarInt(utf8.length), utf8]);
}

/**
 * Encode NeoForge 1.21.1 `ModdedNetworkQueryPayload` (`neoforge:register`).
 * ConnectionProtocol ordinals: HANDSHAKING=0, PLAY=1, STATUS=2, LOGIN=3, CONFIGURATION=4.
 */
export function encodeNeoForgeRegisterPayload(
  byProtocol: Readonly<Record<number, readonly NeoForgeChannelEntry[]>>,
): Buffer {
  const keys = Object.keys(byProtocol).map(Number);
  const parts: Buffer[] = [encodeVarInt(keys.length)];
  for (const proto of keys) {
    const entries = byProtocol[proto] ?? [];
    parts.push(encodeVarInt(proto), encodeVarInt(entries.length));
    for (const entry of entries) {
      parts.push(encodeString(entry.id), encodeString(entry.version));
      if (entry.flow === undefined) {
        parts.push(Buffer.from([0]));
      } else {
        parts.push(Buffer.from([1]), encodeVarInt(entry.flow));
      }
      parts.push(Buffer.from([entry.optional ? 1 : 0]));
    }
  }
  return Buffer.concat(parts);
}

type RawClient = {
  deserializer?: { parsePacketBuffer: (buf: Buffer) => unknown };
  on: (event: string, listener: (...args: any[]) => void) => void;
  write: (name: string, params: Record<string, unknown>) => void;
};

/**
 * Attach NeoForge 1.21.1 configuration handshake & modded play-packet guards to a
 * Mineflayer bot. Only activates its responses and play guards when the remote server
 * actually speaks NeoForge configuration payloads, leaving vanilla servers untouched.
 */
export function attachNeoForgeProtocolCompat(bot: Bot, options: NeoForgeCompatOptions = {}): void {
  const client = (bot as unknown as { _client?: RawClient })._client;
  if (!client || typeof client.on !== 'function' || typeof client.write !== 'function') return;

  const channels = resolveNeoForgeChannels(options);
  const registerReply = encodeNeoForgeRegisterPayload({
    4: channels.configuration,
    1: channels.play,
  });

  let sawNeoForge = false;

  client.on('packet', (data: { channel?: string; data?: Uint8Array }, meta: { state?: string; name?: string }) => {
    if (meta?.state !== 'configuration' || meta?.name !== 'custom_payload') return;
    const channel = data?.channel;
    if (!channel) return;
    const buf = Buffer.from(data.data ?? []);

    if (channel === 'minecraft:register') {
      const text = buf.toString('utf8');
      if (text.includes('neoforge:register')) {
        sawNeoForge = true;
        client.write('custom_payload', { channel: 'minecraft:register', data: buf });
      }
      return;
    }

    if (channel === 'neoforge:register') {
      sawNeoForge = true;
      client.write('custom_payload', { channel: 'neoforge:register', data: registerReply });
      return;
    }

    if (!sawNeoForge) return;

    if (channel === 'c:version' || channel === 'c:register') {
      client.write('custom_payload', { channel, data: buf });
    } else if (channel === 'neoforge:extensible_enum_data') {
      client.write('custom_payload', { channel: 'neoforge:extensible_enum_ack', data: Buffer.alloc(0) });
    } else if (channel === 'neoforge:feature_flags') {
      client.write('custom_payload', { channel: 'neoforge:feature_flags_ack', data: Buffer.alloc(0) });
    } else if (channel === 'neoforge:frozen_registry_sync_completed') {
      client.write('custom_payload', { channel: 'neoforge:frozen_registry_sync_completed', data: Buffer.alloc(0) });
    } else if (channel === 'neoforge:known_registry_data_maps') {
      client.write('custom_payload', { channel: 'neoforge:known_registry_data_maps_reply', data: Buffer.from([0]) });
    }
  });

  client.on('state', (newState: string) => {
    if (newState !== 'play' || !sawNeoForge) return;
    const deserializer = client.deserializer;
    if (!deserializer || typeof deserializer.parsePacketBuffer !== 'function') return;
    const origParse = deserializer.parsePacketBuffer.bind(deserializer);
    deserializer.parsePacketBuffer = (buf: Buffer) => {
      const packetId = buf[0];
      // Modded 1.21.1 recipe serializers (e.g. farmersdelight:cooking/cutting) break vanilla protodef;
      // SIM-Bridge exports all recipes cleanly over JSON-RPC.
      if (packetId === 0x77) {
        return { data: { name: 'declare_recipes', params: { recipes: [] } }, metadata: { size: buf.length } };
      }
      // NeoForge adds custom Brigadier command argument parsers (/neoforge, /config) unknown to minecraft-protocol.
      if (packetId === 0x11) {
        return {
          data: {
            name: 'declare_commands',
            params: {
              nodes: [{
                flags: { unused: 0, has_custom_suggestions: 0, has_redirect_node: 0, has_command: 0, command_node_type: 0 },
                children: [],
              }],
              rootIndex: 0,
            },
          },
          metadata: { size: buf.length },
        };
      }
      // Farmer's Delight extends unlock_recipes with extra cooking recipe-book booleans.
      if (packetId === 0x41) {
        return {
          data: {
            name: 'unlock_recipes',
            params: {
              action: 0,
              craftingBookOpen: false,
              filteringCraftable: false,
              smeltingBookOpen: false,
              filteringSmeltable: false,
              blastFurnaceOpen: false,
              filteringBlastFurnace: false,
              smokerBookOpen: false,
              filteringSmoker: false,
              recipes1: [],
              recipes2: [],
            },
          },
          metadata: { size: buf.length },
        };
      }
      return origParse(buf);
    };
  });
}
