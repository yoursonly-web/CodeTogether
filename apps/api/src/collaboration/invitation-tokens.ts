import { createHash, randomBytes } from 'node:crypto';

export const DEFAULT_INVITATION_TTL_SECONDS = 24 * 60 * 60;

// The token is returned once for a future invitation response. Persist only hash.
export function createInvitationToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashInvitationToken(token)! };
}

export function hashInvitationToken(token: unknown): Buffer | null {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const bytes = Buffer.from(token, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== token) return null;
  return createHash('sha256').update(token, 'ascii').digest();
}
