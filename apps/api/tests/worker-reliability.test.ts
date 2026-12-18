import test from 'node:test';
import assert from 'node:assert/strict';
import { getActiveResourcesInfo } from 'node:process';
import { DocumentValidator, defaultDocumentLimits } from '../src/collaboration/documents.js';

test('worker exits, uncaught errors, invalid messages and post-result errors fail closed without leaking admission slots', async () => {
  const invalidConstructor = new DocumentValidator(new URL('https://example.invalid/not-a-worker.mjs'));
  await assert.rejects(invalidConstructor.validate({ kind: 'initialize', code: '', stdin: '' }, defaultDocumentLimits));
  assert.equal(invalidConstructor.activeWorkers, 0);
  const validator = new DocumentValidator(new URL('./fixtures/validation-worker.mjs', import.meta.url));
  for (const code of ['exit-zero', 'exit-nonzero', 'throw', 'invalid-message', 'result-then-throw']) {
    await assert.rejects(validator.validate({ kind: 'initialize', code, stdin: '' }, defaultDocumentLimits), error => {
      assert.ok(error instanceof Error && !error.message.includes('secret')); return true;
    });
    assert.equal(validator.activeWorkers, 0);
    assert.equal((await validator.validate({ kind: 'initialize', code: 'healthy', stdin: '' }, defaultDocumentLimits)).code, 'healthy');
  }
});
test('hung and memory-exhausted workers terminate, reject, and restore capacity', async () => {
  const validator = new DocumentValidator(new URL('./fixtures/validation-worker.mjs', import.meta.url));
  for (const code of ['hang', 'memory']) {
    await assert.rejects(validator.validate({ kind: 'initialize', code, stdin: '' }, { ...defaultDocumentLimits, timeoutMs: code === 'hang' ? 100 : 5000 }), code === 'hang' ? /VALIDATION_TIMEOUT/ : /VALIDATION_MEMORY/);
    assert.equal(validator.activeWorkers, 0);
  }
});
test('repeated mixed concurrent validation settles every request and releases worker resources', async () => {
  const validator = new DocumentValidator();
  const snapshot = await validator.validate({ kind: 'initialize', code: 'source', stdin: 'input' }, defaultDocumentLimits);
  const before = getActiveResourcesInfo().filter(name => name === 'MessagePort').length;
  let accepted = 0, rejected = 0;
  for (let round = 0; round < 12; round++) {
    const results = await Promise.allSettled([
      validator.validate({ kind: 'reconstruct', state: snapshot.state }, defaultDocumentLimits),
      validator.validate({ kind: 'update', state: snapshot.state, update: new Uint8Array([255]) }, defaultDocumentLimits),
      validator.validate({ kind: 'initialize', code: 'overload', stdin: '' }, defaultDocumentLimits),
      validator.validate({ kind: 'update', state: snapshot.state, update: new Uint8Array(524289) }, defaultDocumentLimits),
    ]);
    accepted += results.filter(result => result.status === 'fulfilled').length;
    rejected += results.filter(result => result.status === 'rejected').length;
    assert.equal(validator.activeWorkers, 0);
  }
  assert.equal(accepted, 12); assert.equal(rejected, 36);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(getActiveResourcesInfo().filter(name => name === 'MessagePort').length <= before);
});
