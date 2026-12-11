import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../apps/web/src/workspace-store.ts';
import { WorkspaceApiError, createWorkspaceApi } from '../apps/web/src/workspace-api.ts';
import { initialState, restoreState, STORAGE_KEY } from '../apps/web/src/model.ts';
import { isGuestWorkspaceRoute, resolveWorkspaceRoute } from '../apps/web/src/workspace-route.ts';
import { checkAccount } from '../apps/web/src/account-session.ts';

const document = (id = 'one', code = 'original', version = 1) => ({ id, code, version, name: 'Example', language: 'python', stdin: '', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z' });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const storage = () => { const values = new Map(); return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }; };
function fixture(overrides = {}, delay = 100000) {
  const saved = new Map([['one', document()]]);
  const calls = [];
  const api = {
    list: async () => [...saved.values()], get: async id => saved.get(id),
    create: async fields => { const value = { ...document('created'), ...fields }; saved.set(value.id, value); return value; },
    patch: async (id, fields, version) => { calls.push({ id, fields, version }); const value = { ...document(id, '', version + 1), ...fields }; saved.set(id, value); return value; },
    remove: async id => { saved.delete(id); }, ...overrides,
  };
  const recovery = storage();
  const store = new WorkspaceStore(api, recovery, delay);
  return { store, api, calls, saved, recovery };
}
async function cleanup(store) { await store.activate(null); }

test('account service outages allow known guest drafts and dashboard without resolving unknown account URLs', () => {
  for (const hash of ['', '#/workspaces', '#/workspace/guest']) assert.equal(isGuestWorkspaceRoute(hash, ['guest']), true);
  assert.equal(isGuestWorkspaceRoute('#/workspace/account-document', ['guest']), false);
  assert.equal(resolveWorkspaceRoute('#/workspace/account-document', ['guest'], false), null);
});

test('session outages retain only previously verified identity; 401 clears it and reconnection verifies anew', async () => {
  const a = { user: { id: 'a' }, providers: [], expiresAt: '2027-01-01' }, b = { ...a, user: { id: 'b' } };
  const signal = new AbortController().signal;
  for (const fetcher of [async () => new Response('{}', { status: 503 }), async () => { throw new Error('offline'); }]) {
    assert.deepEqual(await checkAccount(a, fetcher, signal), { status: 'unavailable', account: a });
    assert.deepEqual(await checkAccount(null, fetcher, signal), { status: 'unavailable', account: null });
  }
  assert.deepEqual(await checkAccount(a, async () => new Response('{}', { status: 401 }), signal), { status: 'guest', account: null });
  assert.deepEqual(await checkAccount(a, async () => new Response(JSON.stringify(b)), signal), { status: 'authenticated', account: b });
});

test('recovered outage edits respect a newer server version and cannot be retried over it', async () => {
  const { store, saved, api, recovery, calls } = fixture(); await store.activate('a');
  store.edit('one', { code: 'offline edits' }); await cleanup(store); saved.set('one', document('one', 'other tab', 2));
  const refreshed = new WorkspaceStore(api, recovery); await refreshed.activate('a');
  assert.equal(refreshed.entries[0].status, 'conflict'); await refreshed.save('one');
  assert.equal(calls.length, 0); assert.equal(saved.get('one').code, 'other tab'); await cleanup(refreshed);
});

test('controller explicitly rejects editor changes while loading instead of silently accepting the display', async () => {
  const { store, api } = fixture(); await store.activate('a'); const pending = deferred(); api.list = () => pending.promise;
  const loading = store.load(); assert.equal(store.edit('one', { code: 'unaccepted' }), false);
  pending.resolve([document()]); await loading; assert.equal(store.entries[0].value.code, 'original');
  assert.equal(store.edit('one', { code: 'accepted' }), true); await cleanup(store);
});

test('outage edits survive refresh and can retry when the server version is unchanged', async () => {
  const { store, api, recovery, saved } = fixture({ patch: async () => { throw new WorkspaceApiError(503); } });
  await store.activate('a'); store.edit('one', { code: 'print("Edited during server outage")' }); await store.save('one');
  assert.equal(store.entries[0].status, 'error'); await cleanup(store);
  const refreshed = new WorkspaceStore(api, recovery);
  try {
    await refreshed.activate('a'); assert.equal(refreshed.entries[0].value.code, 'print("Edited during server outage")');
    assert.equal(refreshed.entries[0].status, 'error');
    api.patch = async (id, fields, version) => { const value = { ...document(id, '', version + 1), ...fields }; saved.set(id, value); return value; };
    await refreshed.save('one'); assert.equal(refreshed.entries[0].status, 'saved');
    assert.equal(saved.get('one').code, 'print("Edited during server outage")');
  } finally { await cleanup(refreshed); }
});

test('unavailable initial collection never resolves a deep link as missing', async () => {
  const { store } = fixture({ list: async () => { throw new WorkspaceApiError(503); } });
  await store.activate('a');
  assert.equal(store.loaded, false);
  assert.equal(resolveWorkspaceRoute('#/workspace/one', [], store.loaded), null); await cleanup(store);
});

test('authenticated loading fetches details; guests make no requests', async () => {
  const { store, api } = fixture(); let calls = 0;
  const list = api.list; api.list = async () => { calls++; return list(); };
  await store.activate(null); assert.equal(calls, 0);
  await store.activate('account-a'); assert.equal(calls, 1);
  assert.equal(store.entries[0].value.code, 'original'); assert.equal(store.activeId, 'one');
  await cleanup(store);
});
test('create and versioned delete update the account list', async () => {
  const { store, api } = fixture(); let deleted;
  api.remove = async (id, version) => { deleted = { id, version }; };
  await store.activate('a');
  assert.equal(await store.create({ name: 'New', language: 'java', code: 'class Main {}', stdin: '' }), true);
  assert.equal(store.activeId, 'created');
  await store.remove('created'); assert.deepEqual(deleted, { id: 'created', version: 1 });
  assert.deepEqual(store.entries.map(entry => entry.value.id), ['one']); await cleanup(store);
});
test('debounced autosave combines source and input and records the returned version', async () => {
  const { store, calls } = fixture({}, 20); await store.activate('a');
  store.edit('one', { code: 'latest' }); store.edit('one', { stdin: '42' });
  assert.equal(calls.length, 0);
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(calls.length, 1); assert.equal(calls[0].fields.stdin, '42'); assert.equal(calls[0].fields.code, 'latest');
  assert.equal(store.entries[0].value.version, 2); assert.equal(store.entries[0].status, 'saved'); await cleanup(store);
});
test('in-flight saves never overwrite newer edits or send overlapping patches', async () => {
  const pending = deferred(); let calls = 0;
  const { store, api } = fixture({ patch: async () => { calls++; return pending.promise; } }); await store.activate('a');
  store.edit('one', { code: 'first' }); const saving = store.save('one');
  store.edit('one', { code: 'second', stdin: 'new input' }); await store.save('one'); assert.equal(calls, 1);
  pending.resolve({ ...document('one', 'first', 2), stdin: '' }); await saving;
  assert.equal(store.entries[0].value.code, 'second'); assert.equal(store.entries[0].value.stdin, 'new input');
  assert.equal(store.entries[0].value.version, 2); assert.equal(store.entries[0].status, 'unsaved');
  api.patch = async (id, fields, version) => { assert.equal(version, 2); return { ...document(id, '', 3), ...fields }; };
  await store.save('one'); assert.equal(store.entries[0].status, 'saved'); await cleanup(store);
});
test('version conflict preserves edits, stops retries and permits a separate copy', async () => {
  const { store } = fixture({ patch: async () => { throw new WorkspaceApiError(409); } }); await store.activate('a');
  store.edit('one', { code: 'my code' }); await store.save('one');
  assert.equal(store.entries[0].status, 'conflict'); assert.equal(store.entries[0].value.code, 'my code');
  await store.keepEditsAsCopy('one');
  assert.equal(store.entries.find(entry => entry.value.id === 'created').value.code, 'my code');
  assert.equal(store.entries[0].value.code, 'original'); assert.equal(store.entries[0].status, 'saved'); await cleanup(store);
});

test('two tabs recover a copy without retaining the losing edits on the original', async () => {
  const { store: tab1, api, saved, calls, recovery } = fixture({}, 10);
  api.patch = async (id, fields, version) => {
    calls.push({ id, fields, version });
    if (saved.get(id).version !== version) throw new WorkspaceApiError(409);
    const value = { ...saved.get(id), ...fields, version: version + 1 };
    saved.set(id, value); return value;
  };
  const tab2 = new WorkspaceStore(api, recovery, 10);
  try {
    await tab1.activate('a'); await tab2.activate('a');
    tab1.edit('one', { code: 'print("Modified from Tab 1")' }); await tab1.save('one');
    tab2.edit('one', { code: 'print("Modified from Tab 2")' }); await tab2.save('one');
    assert.equal(tab2.entries[0].status, 'conflict');
    await tab2.keepEditsAsCopy('one');
    assert.equal(saved.get('one').code, 'print("Modified from Tab 1")');
    assert.equal(saved.get('created').code, 'print("Modified from Tab 2")');
    assert.equal(tab2.entries.find(entry => entry.value.id === 'one').value.code, 'print("Modified from Tab 1")');
    assert.equal(tab2.activeId, 'created');
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(calls.length, 2);
    await tab2.activate('a');
    assert.equal(tab2.entries.find(entry => entry.value.id === 'one').value.code, 'print("Modified from Tab 1")');
    assert.equal(tab2.entries.find(entry => entry.value.id === 'created').value.code, 'print("Modified from Tab 2")');
  } finally { await cleanup(tab1); await cleanup(tab2); }
});

test('copy recovery cancels pending autosave and blocks edits and duplicate copies until the original is refreshed', async () => {
  const posting = deferred(), reading = deferred(); let creates = 0;
  const { store, api, calls, recovery } = fixture({}, 10); await store.activate('a');
  api.create = () => { creates++; return posting.promise; };
  api.get = () => reading.promise;
  store.edit('one', { code: 'losing edits', stdin: 'local input' });
  const copying = store.keepEditsAsCopy('one');
  assert.equal(await store.keepEditsAsCopy('one'), false);
  store.edit('one', { code: 'edit while busy' });
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(calls.length, 0); assert.equal(creates, 1);
  assert.match(recovery.getItem('codetogether.account.v1.a'), /losing edits/);
  posting.resolve({ ...document('copy', 'losing edits'), stdin: 'local input' });
  await Promise.resolve(); assert.equal(store.busy, true);
  reading.resolve(document('one', 'server winner', 2));
  assert.equal(await copying, true);
  assert.equal(store.activeId, 'copy'); assert.equal(store.entries[0].value.code, 'server winner');
  assert.equal(store.entries[1].value.stdin, 'local input');
  assert.equal(recovery.getItem('codetogether.account.v1.a'), '[]');
  await new Promise(resolve => setTimeout(resolve, 35)); assert.equal(calls.length, 0); await cleanup(store);
});

test('failed recovery creation preserves the original edits and selection', async () => {
  const { store } = fixture({ create: async () => { throw new WorkspaceApiError(0); } });
  await store.activate('a'); store.edit('one', { code: 'keep me' });
  assert.equal(await store.keepEditsAsCopy('one'), false);
  assert.equal(store.activeId, 'one'); assert.equal(store.entries.length, 1);
  assert.equal(store.entries[0].value.code, 'keep me'); assert.match(store.error, /refresh the list/); await cleanup(store);
});

test('successful copy survives an unavailable or deleted original without losing recovery or selecting the original', async () => {
  for (const status of [0, 404]) {
    const { store, api, recovery } = fixture(); await store.activate('a'); store.edit('one', { code: 'recovered' });
    api.get = async () => { throw new WorkspaceApiError(status); };
    assert.equal(await store.keepEditsAsCopy('one'), true);
    assert.equal(store.activeId, 'created');
    assert.equal(store.entries.find(entry => entry.value.id === 'created').value.code, 'recovered');
    if (status === 404) assert.equal(store.entries.length, 1);
    else {
      assert.equal(store.entries[0].value.code, 'recovered');
      assert.match(store.error, /copy was saved.*original could not be reloaded/);
      assert.match(recovery.getItem('codetogether.account.v1.a'), /recovered/);
    }
    await cleanup(store);
  }
});

test('copy recovery refuses an in-flight save and ignores late responses after account changes', async () => {
  const saving = deferred(); const { store, api } = fixture({ patch: () => saving.promise });
  await store.activate('a'); store.edit('one', { code: 'pending' }); const running = store.save('one');
  assert.equal(await store.keepEditsAsCopy('one'), false);
  saving.reject(new WorkspaceApiError(409)); await running;
  for (const step of ['create', 'get']) {
    const pending = deferred();
    api.create = step === 'create' ? () => pending.promise : async () => document('copy');
    api.get = step === 'get' ? () => pending.promise : async id => document(id);
    const copying = store.keepEditsAsCopy('one'); await Promise.resolve();
    await store.activate(null); pending.resolve(document('late')); assert.equal(await copying, false);
    assert.deepEqual(store.entries, []); assert.equal(store.activeId, '');
    api.get = async id => document(id); await store.activate('a');
  }
  await cleanup(store);
});
test('network failure retains edits and an explicit retry can save', async () => {
  const { store, api } = fixture({ patch: async () => { throw new WorkspaceApiError(0); } }); await store.activate('a');
  store.edit('one', { code: 'offline' }); await store.save('one'); assert.equal(store.entries[0].status, 'error');
  assert.equal(store.entries[0].value.code, 'offline');
  api.patch = async (id, fields) => ({ ...document(id, '', 2), ...fields });
  await store.save('one'); assert.equal(store.entries[0].status, 'saved'); await cleanup(store);
});
test('late list responses cannot expose a previous account after logout or switching', async () => {
  const pending = deferred(); const { store, api } = fixture({ list: () => pending.promise });
  const loading = store.activate('a'); await store.activate(null);
  api.list = async () => [document('b')]; api.get = async id => document(id, 'account b'); await store.activate('b');
  pending.resolve([document('secret-a')]); await loading;
  assert.deepEqual(store.entries.map(entry => entry.value.id), ['b']); await cleanup(store);
});
test('late save responses cannot restore signed-out data; same account can recover edits', async () => {
  const pending = deferred(); const { store, recovery } = fixture({ patch: () => pending.promise });
  await store.activate('a'); store.edit('one', { code: 'private unsaved' }); const saving = store.save('one');
  await store.activate(null); pending.resolve(document('one', 'private unsaved', 2)); await saving;
  assert.deepEqual(store.entries, []);
  await store.activate('b'); assert.equal(store.entries[0].value.code, 'original');
  await store.activate('a'); assert.equal(store.entries[0].value.code, 'private unsaved'); assert.equal(store.entries[0].status, 'error');
  assert.ok(recovery.getItem('codetogether.account.v1.a').includes('private unsaved')); await cleanup(store);
});
test('session expiry locks writes and requests account refresh', async () => {
  const { api, recovery } = fixture({ patch: async () => { throw new WorkspaceApiError(401); } }); let refreshed = 0;
  const store = new WorkspaceStore(api, recovery, 100000, () => refreshed++); await store.activate('a');
  store.edit('one', { code: 'preserved' }); await store.save('one');
  assert.equal(store.locked, true); assert.equal(refreshed, 1); assert.equal(store.entries[0].value.code, 'preserved'); await cleanup(store);
});
test('guest persistence is unchanged across account loading, import and logout', async () => {
  const { store, recovery } = fixture(); const guest = initialState(); const raw = JSON.stringify(guest);
  recovery.setItem(STORAGE_KEY, raw);
  await store.activate('a'); await store.create(guest.workspaces[0]); await store.activate(null);
  assert.equal(recovery.getItem(STORAGE_KEY), raw); assert.deepEqual(restoreState(raw), guest);
});
test('storage failure and backend unavailability are visible without losing in-memory edits', async () => {
  const { store, api } = fixture(); await store.activate('a'); store.edit('one', { code: 'keep' });
  api.list = async () => { throw new WorkspaceApiError(503); }; await store.load();
  assert.equal(store.entries[0].value.code, 'keep'); assert.ok(store.error);
  const broken = new WorkspaceStore(api, { getItem: () => null, setItem: () => { throw new Error('quota'); } });
  await broken.activate('a'); assert.ok(broken.recoveryError); await cleanup(store); await cleanup(broken);
});
test('API client uses cookies, strips metadata, sends versions, and handles HTTP/network errors', async () => {
  const requests = [];
  const api = createWorkspaceApi(async (url, init) => { requests.push({ url, init }); return new Response(JSON.stringify({ workspace: document(), workspaces: [] })); }, () => 'account-a');
  await api.list(); await api.get('one'); await api.create({ name: 'New', language: 'cpp', code: '', stdin: '' });
  await api.patch('one', { name: 'Renamed', language: 'cpp', code: '', stdin: '', owner_id: 'forged', id: 'forged' }, 7);
  assert.equal(requests[3].init.credentials, 'include'); assert.equal(JSON.parse(requests[3].init.body).version, 7);
  assert.equal(requests[0].init.headers['x-workspace-account-id'], 'account-a');
  assert.equal(JSON.parse(requests[3].init.body).owner_id, undefined); assert.equal(JSON.parse(requests[3].init.body).id, undefined);
  for (const status of [401, 409, 503]) await assert.rejects(createWorkspaceApi(async () => new Response('{}', { status })).list(), error => error.status === status);
  await assert.rejects(createWorkspaceApi(async () => { throw new Error('offline'); }).list(), error => error.status === 0);
  await createWorkspaceApi(async () => new Response(null, { status: 204 })).remove('one', 1);
});

test('workspace switching preserves independent pending edits and autosaves the correct ID', async () => {
  const { store, saved, calls } = fixture({}, 15); saved.set('two', document('two', 'second document'));
  await store.activate('a'); store.edit('one', { code: 'first edit' }); store.select('two'); store.edit('two', { stdin: 'second input' });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(store.entries.find(entry => entry.value.id === 'one').value.code, 'first edit');
  assert.equal(store.entries.find(entry => entry.value.id === 'two').value.stdin, 'second input');
  assert.deepEqual(calls.map(call => call.id).sort(), ['one', 'two']); await cleanup(store);
});
test('late creation and deletion responses cannot mutate a new account list', async () => {
  for (const operation of ['create', 'remove']) {
    const pending = deferred(); const { store, api } = fixture({ [operation]: () => pending.promise });
    await store.activate('a');
    const running = operation === 'create' ? store.create(document()) : store.remove('one');
    api.list = async () => [document('b')]; api.get = async id => document(id);
    await store.activate('b'); pending.resolve(document('created-for-a')); await running;
    assert.deepEqual(store.entries.map(entry => entry.value.id), ['b']); await cleanup(store);
  }
});
test('a fresh controller restores unsaved code and input after reload without uploading them', async () => {
  const { store, api, recovery, calls } = fixture(); await store.activate('a');
  store.edit('one', { code: 'recovery', stdin: 'keep input' }); await cleanup(store);
  const restored = new WorkspaceStore(api, recovery); await restored.activate('a');
  assert.equal(restored.entries[0].value.code, 'recovery'); assert.equal(restored.entries[0].value.stdin, 'keep input');
  assert.equal(restored.entries[0].status, 'error'); assert.equal(calls.length, 0); await cleanup(restored);
});
test('blocked recovery storage still preserves edits across account transitions in the same tab', async () => {
  const { api } = fixture(); const store = new WorkspaceStore(api);
  await store.activate('a'); store.edit('one', { code: 'in memory' }); await store.activate(null); await store.activate('b'); await store.activate('a');
  assert.equal(store.entries[0].value.code, 'in memory'); assert.ok(store.recoveryError); await cleanup(store);
});
test('failed create and delete retain existing workspaces and report actionable errors', async () => {
  const { store } = fixture({ create: async () => { throw new WorkspaceApiError(0); }, remove: async () => { throw new WorkspaceApiError(409); } });
  await store.activate('a'); assert.equal(await store.create(document()), false); assert.match(store.error, /refresh the list/);
  await store.remove('one'); assert.equal(store.entries.length, 1); assert.equal(store.entries[0].status, 'conflict'); await cleanup(store);
});

test('overlapping list reloads are prevented while a load is pending', async () => {
  const { store, api } = fixture(); await store.activate('a'); const pending = deferred(); let calls = 0;
  api.list = () => { calls++; return pending.promise; };
  const loading = store.load(); await store.load(); assert.equal(calls, 1);
  pending.resolve([document()]); await loading; assert.equal(store.loading, false); await cleanup(store);
});

test('account workspace deep links wait for loading and open the requested document after refresh', async () => {
  const pending = deferred(); const { store, api } = fixture({ list: () => pending.promise });
  api.get = async id => document(id);
  const loading = store.activate('a');
  const route = () => resolveWorkspaceRoute('#/workspace/second', store.entries.map(entry => entry.value.id), !store.loading);
  assert.equal(route(), null);
  pending.resolve([document('first'), document('second')]); await loading;
  assert.deepEqual(route(), { view: 'editor', id: 'second' });
  store.select(route().id); assert.equal(store.activeId, 'second'); await cleanup(store);
  assert.deepEqual(resolveWorkspaceRoute('#/workspace/missing', ['first'], true), { view: 'workspaces', missing: true });
});
test('malformed recovery remains untouched and warns even after editing and saving new work', async () => {
  const { store, recovery } = fixture(); const raw = '{partial-private-recovery';
  const key = 'codetogether.account.v1.a'; recovery.setItem(key, raw);
  await store.activate('a'); assert.equal(recovery.getItem(key), raw); assert.match(store.recoveryError, /left untouched/);
  store.edit('one', { code: 'new edits' }); await store.save('one');
  assert.equal(recovery.getItem(key), raw); assert.match(store.recoveryError, /left untouched/); await cleanup(store);
});
test('incomplete or duplicate recovery entries are preserved rather than silently filtered out', async () => {
  for (const entries of [[{ value: { code: 'keep me' } }], [{ value: document() }, { value: document() }]]) {
    const { store, recovery } = fixture(); const raw = JSON.stringify(entries), key = 'codetogether.account.v1.a';
    recovery.setItem(key, raw); await store.activate('a');
    assert.equal(recovery.getItem(key), raw); assert.match(store.recoveryError, /left untouched/); await cleanup(store);
  }
});
test('unchanged editor notifications do not create dirty state or background saves', async () => {
  const { store, calls } = fixture({}, 10); await store.activate('a');
  store.edit('one', { code: 'original', stdin: '' });
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(store.entries[0].status, 'saved'); assert.equal(calls.length, 0); await cleanup(store);
});
