import { useEffect, useReducer, useState } from 'react';
import { createWorkspaceApi } from './workspace-api';
import { WorkspaceStore } from './workspace-store';

export function useWorkspaces(owner: string | null, refreshAccount: () => void) {
  const [, render] = useReducer(value => value + 1, 0);
  const [store] = useState(() => {
    let storage: Storage | undefined;
    try { storage = sessionStorage; } catch { /* Controller reports unavailable recovery. */ }
    const controller: WorkspaceStore = new WorkspaceStore(createWorkspaceApi(fetch, () => controller.owner), storage, 700, refreshAccount);
    return controller;
  });
  useEffect(() => store.subscribe(render), [store]);
  useEffect(() => { void store.activate(owner); return () => { void store.activate(null); }; }, [owner, store]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (store.entries.some(entry => entry.status !== 'saved')) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [store]);
  return { store, entries: store.owner === owner && owner ? store.entries : [], ready: store.owner === owner && store.loaded && !store.loading };
}
