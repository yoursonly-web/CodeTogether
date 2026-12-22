import { useEffect, useState } from 'react';
import type { Language } from '../model';
import { isRole, UUID } from './protocol';
import type { Role } from './protocol';

export interface SharedWorkspace { id: string; name: string; language: Language; role: Role }
export function useCollaborativeWorkspaces(accountId: string | null) {
  const [result, setResult] = useState<{ accountId: string | null; items: SharedWorkspace[]; error: string }>({ accountId: null, items: [], error: '' });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let live = true;
    void fetch('/api/collaborative-workspaces', { signal: controller.signal, credentials: 'include', cache: 'no-store', headers: { 'x-workspace-account-id': accountId } })
      .then(async response => {
        if (!response.ok) throw Error();
        const body = (await response.json()).workspaces;
        if (!Array.isArray(body) || body.some(item => !UUID.test(item.id) || typeof item.name !== 'string' || !['python', 'cpp', 'java'].includes(item.language) || !isRole(item.role))) throw Error();
        if (live) setResult({ accountId, items: body, error: '' });
      }).catch(() => { if (live) setResult({ accountId, items: [], error: 'Collaborative workspace discovery is unavailable. Retry after checking your account connection.' }); })
      .finally(() => clearTimeout(timer));
    return () => { live = false; controller.abort(); clearTimeout(timer); };
  }, [accountId, revision]);
  return { items: result.accountId === accountId && accountId ? result.items : [], error: result.accountId === accountId ? result.error : '', refresh: () => setRevision(value => value + 1) };
}
