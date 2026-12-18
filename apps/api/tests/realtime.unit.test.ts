import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultRealtimeLimits, readRealtimeLimits } from '../src/collaboration/realtime.js';
test('realtime resource configuration preserves bounded defaults and rejects unsafe values', () => {
  assert.deepEqual(readRealtimeLimits({}), defaultRealtimeLimits);
  for (const env of [{ WS_MAX_PAYLOAD_BYTES: '999999' }, { WS_MESSAGES_PER_SECOND: '0' }, { WS_HEARTBEAT_MS: '30000', WS_HEARTBEAT_TIMEOUT_MS: '2000' }, { WS_MAX_CONNECTIONS: 'NaN' }]) assert.throws(() => readRealtimeLimits(env));
});
