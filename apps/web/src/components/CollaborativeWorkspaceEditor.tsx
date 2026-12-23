import { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js';
import { MonacoBinding } from 'y-monaco';
import { authorizeBrowserAccount, authorizeBrowserWorkspace, CollaborationProvider } from '../collaboration/provider';
import type { CollaborationState } from '../collaboration/provider';
import { PROTOCOL, UUID } from '../collaboration/protocol';
import { byteLength, LANGUAGES } from '../model';
import type { Language, Settings } from '../model';
import { groupParticipants } from '../collaboration/presence';
import type { Participant } from '../collaboration/presence';
import { MonacoPresence } from './MonacoPresence';

function download(value: string, filename: string) {
  const url = URL.createObjectURL(new Blob([value], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a'); link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function CollaborativeWorkspaceEditor({ accountId, workspaceId, name, language = 'python', settings }: {
  accountId: string; workspaceId: string; name?: string; language?: Language; settings: Settings;
}) {
  const sourceHost = useRef<HTMLDivElement>(null), inputHost = useRef<HTMLDivElement>(null);
  const providerRef = useRef<CollaborationProvider | null>(null);
  const editors = useRef<monaco.editor.IStandaloneCodeEditor[]>([]);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<CollaborationState>({ status: 'connecting', role: null, canEdit: false, pending: 0, message: '', recoveryError: false, recoveries: 0 });
  const [sizes, setSizes] = useState({ code: 0, stdin: 0 });
  const [notice, setNotice] = useState('');
  const [participants, setParticipants] = useState<Participant[]>([]);
  useEffect(() => {
    if (!sourceHost.current || !inputHost.current || !UUID.test(workspaceId)) return;
    // Construct inside the effect: StrictMode's setup/cleanup/setup gets fresh resources.
    let storage: Storage;
    try { storage = sessionStorage; } catch { setNotice('Tab recovery storage is unavailable. Collaborative editing is disabled.'); return; }
    const provider = new CollaborationProvider({ accountId, workspaceId, storage,
      authorize: signal => authorizeBrowserWorkspace(accountId, workspaceId, signal),
      connect: () => new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/workspaces/${workspaceId}/realtime`, PROTOCOL),
    });
    providerRef.current = provider;
    const models: monaco.editor.ITextModel[] = [], bindings: MonacoBinding[] = [], disposables: monaco.IDisposable[] = [];
    for (const [index, host, text] of [[0, sourceHost.current, provider.code], [1, inputHost.current, provider.stdin]] as const) {
      const model = monaco.editor.createModel('', index === 0 ? language : 'plaintext', monaco.Uri.parse(`inmemory://collaborative/${encodeURIComponent(accountId)}/${workspaceId}/${crypto.randomUUID()}/${index}`));
      const instance = monaco.editor.create(host, { model, theme: 'together-dark', readOnly: true, automaticLayout: true,
        fontSize: settings.fontSize, fontFamily: '"Cascadia Code", Consolas, monospace', wordWrap: settings.wordWrap ? 'on' : 'off',
        minimap: { enabled: false }, scrollBeyondLastLine: false, tabSize: 4, lineHeight: 25,
        padding: { top: 20, bottom: 20 }, ariaLabel: index === 0 ? 'Collaborative source code editor' : 'Collaborative standard input editor',
      });
      const binding = new MonacoBinding(text, model, new Set([instance]));
      provider.undoManager.trackedOrigins.add(binding);
      // Override both keyboard and editor action/menu undo; Monaco's native stack includes remote edits.
      for (const [id, label, keys, run] of [
        ['undo', 'Undo', [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyZ], () => provider.undo()],
        ['redo', 'Redo', [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyZ, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyY], () => provider.redo()],
      ] as const) disposables.push(instance.addAction({ id, label, keybindings: [...keys], run }));
      editors.current.push(instance); models.push(model); bindings.push(binding);
    }
    const cursors = new MonacoPresence(provider.presence, provider.doc, editors.current);
    const update = () => {
      for (const instance of editors.current) instance.updateOptions({ readOnly: !provider.state.canEdit });
      setState(provider.state); setSizes({ code: byteLength(provider.code.toString()), stdin: byteLength(provider.stdin.toString()) });
      setParticipants(provider.presence.participants); cursors.refresh();
    };
    const unsubscribe = provider.subscribe(update);
    const beforeUnload = (event: BeforeUnloadEvent) => { if (provider.state.pending || provider.state.recoveries || provider.state.recoveryError) { event.preventDefault(); event.returnValue = ''; } };
    let verification: AbortController | undefined, verificationTimer: ReturnType<typeof setTimeout> | undefined;
    const visibility = () => {
      if (document.visibilityState !== 'visible') return;
      verification?.abort(); clearTimeout(verificationTimer);
      const controller = new AbortController(); verification = controller;
      const timer = setTimeout(() => controller.abort(), 6000); verificationTimer = timer;
      void authorizeBrowserAccount(accountId, controller.signal).then(identity => {
        if (!controller.signal.aborted && (identity.userId !== accountId || identity.expiresAt <= Date.now())) provider.revoke();
      }).catch(() => { /* Transport checks continue during a transient fetch failure. */ }).finally(() => clearTimeout(timer));
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('visibilitychange', visibility);
    update(); provider.start();
    return () => {
      unsubscribe(); window.removeEventListener('beforeunload', beforeUnload); document.removeEventListener('visibilitychange', visibility);
      verification?.abort(); clearTimeout(verificationTimer);
      cursors.destroy(); disposables.forEach(item => item.dispose()); bindings.forEach(binding => binding.destroy());
      editors.current.forEach(instance => { instance.setModel(null); instance.dispose(); }); editors.current = [];
      models.forEach(model => model.dispose()); provider.destroy(); providerRef.current = null;
    };
    // Settings and language update in place below; identity/reload owns the document lifecycle.
  }, [accountId, workspaceId, revision]);
  useEffect(() => { editors.current.forEach((instance, index) => {
    instance.updateOptions({ fontSize: settings.fontSize, wordWrap: settings.wordWrap ? 'on' : 'off' });
    if (index === 0 && instance.getModel()) monaco.editor.setModelLanguage(instance.getModel()!, language);
  }); }, [settings.fontSize, settings.wordWrap, language, revision]);

  if (!UUID.test(workspaceId)) return <p role="alert">Invalid collaborative workspace link.</p>;
  return <>
    <section className="workspace-heading"><div><div className="eyebrow">COLLABORATIVE WORKSPACE</div><h1>{name ?? 'Shared workspace'}</h1><p>{state.role ?? 'Checking permissions'} · Code and standard input are shared.</p></div>
      <div className="collaboration-actions"><button className="button secondary" disabled={!state.role} onClick={() => { const provider = providerRef.current; if (provider) void navigator.clipboard.writeText(provider.code.toString()).catch(() => setNotice('Clipboard unavailable. Select and copy source in the editor.')); }}>Copy source</button><button className="button secondary" disabled={!state.role} onClick={() => { const provider = providerRef.current; if (provider) download(provider.code.toString(), LANGUAGES[language].file); }}>Download source</button></div>
    </section>
    <div className="presence-participants" aria-label="Connected participants"><span>Connected participants</span>{groupParticipants(participants).map(({ user, connections }) => <span className={`presence-participant ct-color-${user.color}`} key={user.id}><i aria-hidden="true" /><span>{user.name}</span><small>{user.role}{connections > 1 ? ` · ${connections} tabs` : ''}</small></span>)}{!participants.length && <small>No active participants confirmed</small>}</div>
    <div className="account-workspace-controls" aria-live="polite"><span role="status">{state.status === 'saved' ? 'Saved durably to workspace' : state.status} {state.pending > 0 ? `· ${state.pending} unconfirmed update(s)` : ''}</span>
      <button className="button secondary" onClick={() => { const value = providerRef.current?.recoveryDownload(); if (value) download(value, 'collaboration-recovery.json'); else setNotice('Sign in with the same account and reopen this workspace to access tab recovery.'); }}>Download recovery</button>
      {['rejected', 'disconnected'].includes(state.status) && <button className="button secondary" onClick={() => setRevision(value => value + 1)}>Reopen server document</button>}
    </div>
    {(state.message || notice || state.recoveries > 0) && <div className="storage-banner" role="alert"><span>{state.message || notice || 'Unconfirmed or rejected edits are retained in recovery for this account and workspace.'}</span></div>}
    <div className="workbench collaborative-workbench">
      <section className="source-panel" aria-label="Collaborative source"><div className="source-tabs"><div className="file-tab">{LANGUAGES[language].file}</div></div>
        <div className="editor-container" ref={sourceHost} /><div className="editor-footer"><span>{state.canEdit ? 'Shared editing' : 'Read-only'}</span><span>{sizes.code} / 65536 B</span></div></section>
      <aside className="execution-panel"><section className="stdin-section"><div className="panel-heading"><h2>Standard input</h2><span>{sizes.stdin} / 16384 B</span></div><div className="collaborative-input" ref={inputHost} /></section>
        <div className="execution-notice"><p>Execution is disabled. Changes to source and input use collaborative persistence.</p></div></aside>
    </div>
  </>;
}
