import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { protocolCompatibility } from '../src/protocol-compat.js';

const require = createRequire(import.meta.url);
const nested = createRequire(require.resolve('mineflayer'));

test('1.21.1 vanilla smithing-trim serializer decodes with exact packet length', () => {
  // One recipe: packet 0x77, count 1, name "test", serializer 21, three empty ingredients.
  // The broken map calls serializer 21 smithing_transform and attempts to read an absent result Slot.
  const packet = Buffer.from([0x77, 1, 4, 116, 101, 115, 116, 21, 0, 0, 0]);
  const { createDeserializer } = nested('minecraft-protocol/src/transforms/serializer.js');
  const parser = createDeserializer({ state:'play', version:'1.21.1', isServer:false,
    ...protocolCompatibility('1.21.1'), noErrorLogging:true });
  const result = parser.parsePacketBuffer(packet);
  assert.equal(result.metadata.size, packet.length);
  assert.equal(result.data.params.recipes[0].type, 'minecraft:smithing_trim');
  assert.deepEqual(result.data.params.recipes[0].data, { template:[], base:[], addition:[] });
});

test('compatibility is version limited and does not mutate shared minecraft-data', () => {
  const data = nested('minecraft-data')('1.21.1');
  const before = JSON.stringify(data.protocol);
  protocolCompatibility('1.21.1');
  assert.equal(JSON.stringify(data.protocol), before);
  assert.deepEqual(protocolCompatibility('1.21.6'), {});
});
