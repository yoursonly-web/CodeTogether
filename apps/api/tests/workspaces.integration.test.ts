import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { makeSignature } from 'better-auth/crypto';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { WorkspaceStore } from '../../web/src/workspace-store.ts';
import { createWorkspaceApi } from '../../web/src/workspace-api.ts';

test('PostgreSQL-backed workspace APIs', async t => {
  const database = process.env.TEST_DATABASE_URL;
  assert.ok(database, 'TEST_DATABASE_URL is required. Integration tests never use DATABASE_URL.');
  assert.ok(new URL(database).pathname.endsWith('_test'), 'Integration database name must end in _test.');
  const config = readConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: database });
  const pool = createPool(config.databaseUrl);
  const users = [randomUUID(), randomUUID()];
  const { app } = await createApp(config, pool, false);
  t.after(async () => {
    await app.close();
    try { await pool.query('DELETE FROM "user" WHERE id = ANY($1::uuid[])', [users]); }
    finally { await pool.end(); }
  });
  await runMigrations(pool);
  const cookies: string[] = [];
  for (const id of users) {
    await pool.query('INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)', [id, 'Workspace test', id + '@example.test']);
    const token = randomUUID();
    await pool.query('INSERT INTO "session" (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() + interval \'1 day\', now())', [randomUUID(), token, id]);
    cookies.push('codetogether.session_token=' + encodeURIComponent(token + '.' + await makeSignature(token, config.secret)));
  }
  const send = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path = '', payload?: object, cookie = cookies[0], origin: string | null = config.origin) => app.inject({
    method, url: '/api/workspaces' + path,
    headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) },
    ...(payload === undefined ? {} : { payload }),
  });
  let id = '';

  await t.test('all operations require a valid, unexpired server-side session', async () => {
    const path = '/' + randomUUID();
    for (const cookie of ['', 'codetogether.session_token=forged.invalid']) {
      for (const [method, suffix, payload] of [
        ['GET', '', undefined], ['POST', '', { name: 'Guest', language: 'python' }], ['GET', path, undefined], ['PATCH', path, { version: 1, code: '' }], ['DELETE', path, { version: 1 }],
      ] as const) assert.equal((await send(method, suffix, payload, cookie)).statusCode, 401);
    }
    const expiredToken = randomUUID();
    await pool.query('INSERT INTO "session" (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() - interval \'1 minute\', now())', [randomUUID(), expiredToken, users[1]]);
    const expiredCookie = 'codetogether.session_token=' + encodeURIComponent(expiredToken + '.' + await makeSignature(expiredToken, config.secret));
    assert.equal((await send('GET', '', undefined, expiredCookie)).statusCode, 401);
  });
  await t.test('writes reject absent and foreign origins', async () => {
    for (const origin of [null, 'https://evil.example']) {
      for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
        assert.equal((await send(method, method === 'POST' ? '' : '/' + randomUUID(), { version: 1 }, cookies[0], origin)).statusCode, 403);
      }
    }
  });
  await t.test('stale account headers cannot read or mutate data through another account cookie', async () => {
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE'] as const) {
      const response = await app.inject({ method, url: '/api/workspaces' + (method === 'PATCH' || method === 'DELETE' ? '/' + randomUUID() : ''), headers: { cookie: cookies[1], origin: config.origin, 'x-workspace-account-id': users[0] }, ...(method === 'GET' ? {} : { payload: { name: 'Wrong account', language: 'python', version: 1 } }) });
      assert.equal(response.statusCode, 401);
      assert.equal(response.json().code, 'ACCOUNT_CHANGED');
    }
    assert.deepEqual((await send('GET', '', undefined, cookies[1])).json(), { workspaces: [] });
  });
  await t.test('create stores literal content under the session owner and returns versioned detail', async () => {
    const input = { name: '  My workspace  ', language: 'python', code: "print('hello'); -- $1", stdin: '🙂\n42' };
    const response = await send('POST', '', input);
    assert.equal(response.statusCode, 201, response.body);
    const workspace = response.json().workspace;
    id = workspace.id;
    assert.equal(response.headers.location, '/api/workspaces/' + id);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(workspace.name, 'My workspace');
    assert.equal(workspace.code, input.code);
    assert.equal(workspace.stdin, input.stdin);
    assert.equal(workspace.version, 1);
    assert.ok(Number.isFinite(Date.parse(workspace.createdAt)));
    assert.equal(workspace.owner_id, undefined);
    const stored = await pool.query('SELECT owner_id FROM workspaces WHERE id = $1', [id]);
    assert.equal(stored.rows[0].owner_id, users[0]);
    assert.deepEqual((await send('GET', '/' + id)).json().workspace, workspace);
  });
  await t.test('list is owner-scoped, ordered metadata without document contents', async () => {
    const response = await send('GET');
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().workspaces.map((row: { id: string }) => row.id), [id]);
    assert.equal(response.json().workspaces[0].code, undefined);
    assert.equal(response.json().workspaces[0].stdin, undefined);
    assert.deepEqual((await send('GET', '', undefined, cookies[1])).json(), { workspaces: [] });
    const newer = (await send('POST', '', { name: 'Newer', language: 'cpp' })).json().workspace;
    assert.deepEqual((await send('GET')).json().workspaces.map((row: { id: string }) => row.id), [newer.id, id]);
    await send('DELETE', '/' + newer.id, { version: 1 });
  });
  await t.test('other users and missing IDs return identical 404s for read, patch and delete', async () => {
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const payload = method === 'PATCH' ? { version: 1, name: 'Stolen' } : method === 'DELETE' ? { version: 1 } : undefined;
      const foreign = await send(method, '/' + id, payload, cookies[1]);
      const missing = await send(method, '/' + randomUUID(), payload, cookies[1]);
      assert.equal(foreign.statusCode, 404);
      assert.equal(missing.statusCode, 404);
      assert.deepEqual(foreign.json(), missing.json());
    }
    assert.equal((await send('GET', '/' + id)).json().workspace.version, 1);
  });
  await t.test('HTTP validation rejects bad IDs, fields, versions and ownership injection', async () => {
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) assert.equal((await send(method, '/not-a-uuid', { version: 1, code: '' })).statusCode, 400);
    for (const patch of [{ owner_id: users[1] }, { ownerId: users[1] }, { name: ' ' }, { name: 'x'.repeat(49) }, { language: 'rust' }, { code: null }, { stdin: '\0' }, { code: '🙂'.repeat(16384) + 'x' }, { stdin: 'x'.repeat(16385) }]) {
      assert.equal((await send('POST', '', { name: 'Bad', language: 'python', ...patch })).statusCode, 400);
      assert.equal((await send('PATCH', '/' + id, { version: 1, ...patch })).statusCode, 400);
    }
    for (const payload of [{}, { version: '1', code: '' }, { version: 0, code: '' }, { version: 1 }]) assert.equal((await send('PATCH', '/' + id, payload)).statusCode, 400);
    assert.equal((await send('DELETE', '/' + id, {})).statusCode, 400);
    assert.equal((await send('POST', '', { name: 'Huge', language: 'python', code: 'x'.repeat(524288) })).statusCode, 413);
  });
  await t.test('maximum content survives JSON escaping, and defaults support all languages', async () => {
    for (const language of ['python', 'cpp', 'java']) {
      const payload = { name: 'x'.repeat(48), language, code: '\n'.repeat(65536), stdin: '🙂'.repeat(4096) };
      const response = await send('POST', '', payload);
      assert.equal(response.statusCode, 201, response.body);
      const workspace = response.json().workspace;
      assert.equal(workspace.code, payload.code);
      assert.equal(workspace.stdin, payload.stdin);
      assert.equal((await send('DELETE', '/' + workspace.id, { version: 1 })).statusCode, 204);
    }
    const response = await send('POST', '', { name: 'Empty', language: 'java' });
    assert.equal(response.statusCode, 201);
    assert.equal(response.json().workspace.code, '');
    assert.equal(response.json().workspace.stdin, '');
    await send('DELETE', '/' + response.json().workspace.id, { version: 1 });
    const escaped = await app.inject({
      method: 'POST', url: '/api/workspaces', headers: { cookie: cookies[0], origin: config.origin, 'content-type': 'application/json' },
      payload: '{"name":"Escaped","language":"python","code":"' + '\\u0061'.repeat(65536) + '","stdin":"' + '\\u0062'.repeat(16384) + '"}',
    });
    assert.equal(escaped.statusCode, 201, escaped.body);
    assert.equal(escaped.json().workspace.code, 'a'.repeat(65536));
    await send('DELETE', '/' + escaped.json().workspace.id, { version: 1 });
  });
  await t.test('workspaces persist across application instances', async () => {
    const { app: restarted } = await createApp(config, pool, false);
    try {
      const response = await restarted.inject({ url: '/api/workspaces/' + id, headers: { cookie: cookies[0] } });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), (await send('GET', '/' + id)).json());
    } finally { await restarted.close(); }
  });
  await t.test('partial updates atomically increment version and timestamp, stale writes preserve content', async () => {
    const before = (await send('GET', '/' + id)).json().workspace;
    const response = await send('PATCH', '/' + id, { version: 1, name: 'Renamed', code: '', language: 'cpp' });
    assert.equal(response.statusCode, 200, response.body);
    const after = response.json().workspace;
    assert.equal(after.version, 2);
    assert.equal(after.name, 'Renamed');
    assert.equal(after.code, '');
    assert.equal(after.language, 'cpp');
    assert.equal(after.stdin, before.stdin);
    assert.equal(after.createdAt, before.createdAt);
    assert.ok(Date.parse(after.updatedAt) >= Date.parse(before.updatedAt));
    for (const method of ['PATCH', 'DELETE'] as const) {
      const conflict = await send(method, '/' + id, method === 'PATCH' ? { version: 1, code: 'stale' } : { version: 1 });
      assert.equal(conflict.statusCode, 409);
      assert.equal(conflict.json().code, 'VERSION_CONFLICT');
    }
    assert.deepEqual((await send('GET', '/' + id)).json().workspace, after);
  });
  await t.test('two-tab conflict copy preserves independent PostgreSQL rows, frontend state and refreshed documents', async () => {
    const requests: { method: string; path: string; body: unknown; status: number }[] = [];
    const api = createWorkspaceApi(async (url, init) => {
      const method = init?.method as 'GET' | 'POST' | 'PATCH' | 'DELETE';
      const path = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const response = await app.inject({ method, url: path, headers: { ...init?.headers, cookie: cookies[0], origin: config.origin }, ...(body ? { payload: body } : {}) });
      requests.push({ method, path, body, status: response.statusCode });
      return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode });
    }, () => users[0]);
    const values = new Map<string, string>();
    const recovery = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    const tab1 = new WorkspaceStore(api, undefined, 20);
    const tab2 = new WorkspaceStore(api, recovery, 20);
    const original = await api.create({ name: 'Two-tab conflict regression', language: 'python', code: 'print("Original")', stdin: '' });
    let copyId = '';
    try {
      await tab1.activate(users[0]); await tab2.activate(users[0]);
      tab1.edit(original.id, { code: 'print("Modified from Tab 1")' }); await tab1.save(original.id);
      tab2.edit(original.id, { code: 'print("Modified from Tab 2")', stdin: 'tab 2 input' }); await tab2.save(original.id);
      assert.equal(tab2.entries.find(entry => entry.value.id === original.id)!.status, 'conflict');
      const beforeCopy = requests.length;
      assert.equal(await tab2.keepEditsAsCopy(original.id), true); copyId = tab2.activeId;
      assert.notEqual(copyId, original.id);
      assert.deepEqual(requests.slice(beforeCopy).map(({ method, path, status }) => ({ method, path, status })), [
        { method: 'POST', path: '/api/workspaces', status: 201 },
        { method: 'GET', path: '/api/workspaces/' + original.id, status: 200 },
      ]);
      assert.deepEqual(requests.filter(request => request.method === 'PATCH').map(request => request.status), [200, 409]);
      assert.deepEqual(requests[beforeCopy].body, { name: original.name, language: 'python', code: 'print("Modified from Tab 2")', stdin: 'tab 2 input' });
      const check = (store: WorkspaceStore) => {
        assert.equal(store.entries.find(entry => entry.value.id === original.id)!.value.code, 'print("Modified from Tab 1")');
        assert.equal(store.entries.find(entry => entry.value.id === copyId)!.value.code, 'print("Modified from Tab 2")');
        assert.equal(store.entries.find(entry => entry.value.id === copyId)!.value.stdin, 'tab 2 input');
      };
      check(tab2);
      tab2.select(original.id); tab2.select(copyId);
      await new Promise(resolve => setTimeout(resolve, 65));
      assert.equal(requests.filter(request => request.method === 'PATCH').length, 2);
      const rows = await pool.query('SELECT id, code, stdin, version FROM workspaces WHERE id = ANY($1::uuid[])', [[original.id, copyId]]);
      assert.equal(rows.rows.length, 2);
      assert.deepEqual(rows.rows.find(row => row.id === original.id), { id: original.id, code: 'print("Modified from Tab 1")', stdin: '', version: 2 });
      assert.deepEqual(rows.rows.find(row => row.id === copyId), { id: copyId, code: 'print("Modified from Tab 2")', stdin: 'tab 2 input', version: 1 });
      await tab1.activate(null); await tab2.activate(null);
      const refreshed = new WorkspaceStore(api, recovery); await refreshed.activate(users[0]); check(refreshed); await refreshed.activate(null);
      await tab1.activate(users[0]); check(tab1);
    } finally {
      await tab1.activate(null); await tab2.activate(null);
      await pool.query('DELETE FROM workspaces WHERE owner_id = $1 AND id = ANY($2::uuid[])', [users[0], [original.id, ...(copyId ? [copyId] : [])]]);
    }
  });
  await t.test('authenticated outage returns 503, preserves recovery, and retries only after reconnection', async () => {
    let down = false;
    const failingPool = new Proxy(pool, { get(target, property) {
      const value = Reflect.get(target, property);
      if (property === 'connect' || property === 'query') return (...args: unknown[]) => {
        if (down) return Promise.reject(new Error('simulated database outage'));
        return value.apply(target, args);
      };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const { app: outageApp } = await createApp(config, failingPool, false);
    const responses: number[] = [];
    const api = createWorkspaceApi(async (url, init) => {
      const response = await outageApp.inject({ method: init?.method as 'GET' | 'POST' | 'PATCH', url: String(url), headers: { ...init?.headers, cookie: cookies[0], origin: config.origin }, ...(init?.body ? { payload: JSON.parse(String(init.body)) } : {}) });
      responses.push(response.statusCode);
      return new Response(response.body, { status: response.statusCode });
    }, () => users[0]);
    const values = new Map<string, string>();
    const recovery = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    const store = new WorkspaceStore(api, recovery);
    const original = await api.create({ name: 'Outage regression', language: 'python', code: 'print("Before server outage")', stdin: '' });
    let refreshed: WorkspaceStore | undefined;
    try {
      await store.activate(users[0]); down = true;
      const profile = await outageApp.inject({ url: '/api/me', headers: { cookie: cookies[0] } });
      assert.equal(profile.statusCode, 503); assert.equal(profile.headers['set-cookie'], undefined);
      store.edit(original.id, { code: 'print("Edited during server outage")', stdin: 'offline input' }); await store.save(original.id);
      assert.equal(responses.at(-1), 503); assert.equal(store.locked, false);
      assert.equal(store.entries.find(entry => entry.value.id === original.id)!.status, 'error');
      assert.equal((await pool.query('SELECT code FROM workspaces WHERE id=$1', [original.id])).rows[0].code, 'print("Before server outage")');
      await store.activate(null);
      refreshed = new WorkspaceStore(api, recovery); await refreshed.activate(users[0]);
      assert.equal(refreshed.loaded, false); assert.match(recovery.getItem('codetogether.account.v1.' + users[0])!, /Edited during server outage/);
      down = false;
      assert.equal((await outageApp.inject({ url: '/api/me', headers: { cookie: cookies[0] } })).statusCode, 200);
      await refreshed.load(); const local = refreshed.entries.find(entry => entry.value.id === original.id)!;
      assert.equal(local.value.code, 'print("Edited during server outage")'); assert.equal(local.status, 'error');
      await refreshed.save(original.id); assert.equal(responses.at(-1), 200); assert.equal(local.status, 'saved');
      assert.deepEqual((await pool.query('SELECT code,stdin,version FROM workspaces WHERE id=$1', [original.id])).rows[0], { code: 'print("Edited during server outage")', stdin: 'offline input', version: 2 });
      await refreshed.activate(null); await refreshed.activate(users[0]);
      assert.equal(refreshed.entries.find(entry => entry.value.id === original.id)!.value.code, 'print("Edited during server outage")');
    } finally {
      down = false; await store.activate(null); await refreshed?.activate(null); await outageApp.close();
      await pool.query('DELETE FROM workspaces WHERE id=$1 AND owner_id=$2', [original.id, users[0]]);
    }
  });
  await t.test('simultaneous updates have exactly one winner', async () => {
    const results = await Promise.all(['first', 'second'].map(code => send('PATCH', '/' + id, { version: 2, code })));
    assert.deepEqual(results.map(result => result.statusCode).sort(), [200, 409]);
    const winner = results.find(result => result.statusCode === 200)!.json().workspace;
    assert.equal(winner.version, 3);
    assert.deepEqual((await send('GET', '/' + id)).json().workspace, winner);
  });
  await t.test('an update racing a delete cannot silently remove a newer version', async () => {
    const results = await Promise.all([send('PATCH', '/' + id, { version: 3, stdin: '' }), send('DELETE', '/' + id, { version: 3 })]);
    if (results[0].statusCode === 200) {
      assert.equal(results[1].statusCode, 409);
      assert.equal((await send('DELETE', '/' + id, { version: 4 })).statusCode, 204);
    } else {
      assert.equal(results[0].statusCode, 404);
      assert.equal(results[1].statusCode, 204);
    }
    assert.equal((await send('GET', '/' + id)).statusCode, 404);
    assert.equal((await send('DELETE', '/' + id, { version: 4 })).statusCode, 404);
    assert.deepEqual((await send('GET')).json(), { workspaces: [] });
  });
});
