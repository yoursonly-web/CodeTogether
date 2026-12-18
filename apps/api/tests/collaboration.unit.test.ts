import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canWorkspace, type WorkspacePermission, type WorkspaceRole } from '../src/collaboration/permissions.js';
import { createInvitationToken, hashInvitationToken, DEFAULT_INVITATION_TTL_SECONDS } from '../src/collaboration/invitation-tokens.js';

const permissions: WorkspacePermission[] = ['read', 'editContent', 'editMetadata', 'deleteWorkspace', 'manageMembers', 'manageInvitations', 'convertWorkspace'];

test('collaborative permissions grant content writes only to owners/editors and administration only to owners', () => {
  const expected = { owner: ['read', 'editContent', 'editMetadata', 'deleteWorkspace', 'manageMembers', 'manageInvitations'], editor: ['read', 'editContent'], viewer: ['read'] };
  for (const role of ['owner', 'editor', 'viewer'] as const) {
    assert.deepEqual(permissions.filter(permission => canWorkspace({ mode: 'collaborative', role }, permission)), expected[role]);
  }
});

test('personal ownership retains CRUD and conversion without enabling membership/invitation access', () => {
  assert.deepEqual(permissions.filter(permission => canWorkspace({ mode: 'personal', role: 'owner' }, permission)), ['read', 'editContent', 'editMetadata', 'deleteWorkspace', 'convertWorkspace']);
  for (const role of ['editor', 'viewer'] as const) for (const permission of permissions) {
    assert.equal(canWorkspace({ mode: 'personal', role }, permission), false);
  }
});

test('permission policy fails closed for guests, unknown roles, modes and actions', () => {
  for (const permission of permissions) {
    assert.equal(canWorkspace(null, permission), false);
    assert.equal(canWorkspace({ mode: 'collaborative', role: 'admin' as WorkspaceRole }, permission), false);
    assert.equal(canWorkspace({ mode: 'public' as 'personal', role: 'owner' }, permission), false);
  }
  assert.equal(canWorkspace({ mode: 'collaborative', role: 'owner' }, 'transferOwner' as WorkspacePermission), false);
});

test('invitation secrets are independent 256-bit values and only SHA-256 digests are persistence values', () => {
  const first = createInvitationToken(), second = createInvitationToken();
  assert.notEqual(first.token, second.token);
  assert.equal(Buffer.from(first.token, 'base64url').length, 32);
  assert.equal(first.hash.length, 32);
  assert.deepEqual(first.hash, createHash('sha256').update(first.token, 'ascii').digest());
  assert.deepEqual(hashInvitationToken(first.token), first.hash);
  assert.equal(DEFAULT_INVITATION_TTL_SECONDS, 86400);
});

test('invitation hashing rejects malformed, excessive and noncanonical bearer tokens', () => {
  for (const token of [null, undefined, 1, {}, '', 'x'.repeat(42), 'x'.repeat(44), 'a'.repeat(42) + '=', 'a'.repeat(42) + '/', 'a'.repeat(42) + 'b']) {
    assert.equal(hashInvitationToken(token), null);
  }
});
