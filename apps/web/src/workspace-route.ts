import type { View } from './model.ts';

export function isGuestWorkspaceRoute(hash: string, ids: string[]): boolean {
  return !hash.startsWith('#/workspace/') || ids.includes(hash.slice(12));
}

// Defer URL resolution until authentication and the account collection are known.
export function resolveWorkspaceRoute(hash: string, ids: string[], ready: boolean): { view: View; id?: string; missing?: boolean } | null {
  if (!ready) return null;
  if (hash === '#/workspaces') return { view: 'workspaces' };
  const id = hash.startsWith('#/workspace/') ? hash.slice(12) : '';
  if (!id) return { view: 'editor' };
  return ids.includes(id) ? { view: 'editor', id } : { view: 'workspaces', missing: true };
}
