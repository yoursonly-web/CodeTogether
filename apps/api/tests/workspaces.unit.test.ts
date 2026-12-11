import test from 'node:test';
import assert from 'node:assert/strict';
import { validWorkspaceId, validateWorkspaceInput } from '../src/workspaces.js';

test('workspace IDs require canonical UUID syntax', () => {
  assert.ok(validWorkspaceId('A1234567-1234-1234-1234-123456789ABC'));
  for (const id of ['', '1', '{a1234567-1234-1234-1234-123456789abc}', "' OR true --"]) assert.equal(validWorkspaceId(id), false);
});

test('creation trims names, accepts supported languages and defaults empty content', () => {
  for (const language of ['python', 'cpp', 'java']) {
    assert.deepEqual(validateWorkspaceInput({ name: '  Example  ', language }, 'create'), { name: 'Example', language, code: '', stdin: '' });
  }
});

test('workspace validation enforces field types, names and rejects client-owned metadata', () => {
  const base = { name: 'Example', language: 'python' };
  for (const value of [null, [], 'text', {}, { name: 'only name' },
    ...[{ name: '' }, { name: ' \n ' }, { name: 'x'.repeat(49) }, { name: 1 }, { language: 'ruby' }, { code: null }, { stdin: 1 }, { code: '\0' }, { name: '\ud800' }, { stdin: '\udfff' }, { owner_id: 'other' }, { ownerId: 'other' }, { id: 'chosen' }, { version: 1 }, { updatedAt: 'chosen' }].map(patch => ({ ...base, ...patch })),
  ]) assert.equal(validateWorkspaceInput(value, 'create'), null);
  assert.ok(validateWorkspaceInput({ ...base, name: 'x'.repeat(48) }, 'create'));
});

test('UTF-8 limits accept exact boundaries and reject an additional byte', () => {
  for (const [field, limit] of [['code', 65536], ['stdin', 16384]] as const) {
    for (const character of ['x', '🙂']) {
      const content = character.repeat(limit / Buffer.byteLength(character));
      assert.ok(validateWorkspaceInput({ name: 'Example', language: 'python', [field]: content }, 'create'));
      assert.equal(validateWorkspaceInput({ name: 'Example', language: 'python', [field]: content + 'a' }, 'create'), null);
    }
  }
});

test('mutations require integer versions, patches require changes and deletes accept only version', () => {
  for (const version of [undefined, null, '1', 0, -1, 1.5, NaN, Infinity, 2147483648]) {
    assert.equal(validateWorkspaceInput({ version, code: '' }, 'patch'), null);
    assert.equal(validateWorkspaceInput({ version }, 'delete'), null);
  }
  assert.equal(validateWorkspaceInput({ version: 1 }, 'patch'), null);
  assert.equal(validateWorkspaceInput({ version: 1, code: '' }, 'delete'), null);
  assert.deepEqual(validateWorkspaceInput({ version: 1, code: '', stdin: '' }, 'patch'), { version: 1, code: '', stdin: '' });
  assert.deepEqual(validateWorkspaceInput({ version: 2147483647 }, 'delete'), { version: 2147483647 });
});
