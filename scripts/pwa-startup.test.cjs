// Run from the project root with node --test scripts/pwa-startup.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function load(file, imports = {}, globals = {}) {
  const source = fs.readFileSync('src/' + file, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX }
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, require: key => imports[key] || {}, process: { env: {} }, setTimeout, clearTimeout,
    AbortController, Headers, Response, Request, URL, ...globals,
  });
  return exports;
}

function startup(standalone = false) {
  return load('lib/pwa/startup.ts', { './broklyRuntime': { brokly: () => ({ build: 'test', swState: () => 'active' }) } },
    { navigator: { userAgent: 'iPhone OS 15_4', standalone }, window: {} });
}
const api = startup();

test('suspended request settles even if abort is ignored', async () => {
  let signal;
  assert.equal(await api.deadline(s => { signal = s; return new Promise(() => {}); }, 5), null);
  assert.equal(signal.aborted, true);
  assert.equal(await api.deadline(async () => 'ok', 50), 'ok');
});

test('bounded retries distinguish transport, permissions and missing profiles', () => {
  assert.deepEqual([0, 1, 2, 3].map(i => api.retryDelay('timeout', i)), [2000, 4000, 8000, null]);
  assert.deepEqual([0, 401, 403, 406, 429, 503, 200].map(api.profileFailure),
    ['network', 'unauthorized', 'forbidden', 'missing or inaccessible profile', 'busy', 'server', 'invalid response']);
  for (const status of [401, 403, 406, 200]) assert.equal(api.retryDelay(api.profileFailure(status), 0), null);
});

test('refresh responses preserve invalid-session errors, reject transient or corrupt responses, redact secrets', async () => {
  for (const standalone of [true, false]) {
    const diag = startup(standalone);
    let response;
    const { resilientFetch } = load('lib/resilientFetch.ts', { './pwa/startup': diag }, { fetch: async () => response });
    const refresh = () => resilientFetch('https://example.org/auth/v1/token?grant_type=refresh_token&secret=private');
    response = Response.json({ access_token: 'private', refresh_token: 'private' });
    assert.equal((await (await refresh()).json()).access_token, 'private');
    response = Response.json({ error: 'private' }, { status: 400 });
    assert.equal((await refresh()).status, 400);
    response = Response.json({}, { status: 503 });
    await assert.rejects(refresh(), /busy/);
    response = new Response('<html>private</html>');
    await assert.rejects(refresh(), /Invalid/);
    const report = diag.startupReport();
    assert.doesNotMatch(report, /private|example.org|grant_type/);
    assert.equal(JSON.parse(report).standalone, standalone);
    assert.equal(JSON.parse(report).ios, '15.4');
  }
});

test('blocked storage and concurrent session checks do not force logout', async () => {
  let calls = 0;
  const auth = { getSession: async () => { calls++; return { data: { session: null } }; } };
  const cookies = load('lib/supabase/authCookies.ts');
  const client = load('lib/supabase/client.ts', {
    '../pwa/startup': api, './authCookies': cookies, '@supabase/ssr': { createBrowserClient: () => ({ auth }) }
  }, { document: { get cookie() { throw Error('blocked'); } } });
  const results = await Promise.all(Array.from({ length: 10 }, () => client.checkSession()));
  assert.equal(calls, 1);
  assert.ok(results.every(r => r.status === 'network'));
  auth.getSession = async () => ({ data: { session: { user: {} } } });
  assert.equal((await client.checkSession()).status, 'ok');
});

test('fresh install, legacy cache migration, corrupt offline fallback and API bypass', async () => {
  const listeners = {}, deleted = [];
  let stored;
  const cache = { put: async (_, value) => { stored = value; }, match: async () => new Response('corrupt') };
  const self = { addEventListener: (key, fn) => listeners[key] = fn, skipWaiting() {},
    clients: { claim() {}, matchAll: async () => [] } };
  const caches = { open: async () => cache, delete: async key => deleted.push(key),
    keys: async () => ['brokly-offline-v2','brokly-offline-v3','brokly-old-static','brokly-outbox','other'] };
  vm.runInNewContext(fs.readFileSync('public/sw.js', 'utf8'), {
    self, caches, Response, setTimeout, clearTimeout,
    fetch: async url => { if (url === '/offline.html') return new Response('brokly-offline-page'); throw Error(); },
  });
  let pending;
  const waitUntil = p => { pending = p; };
  listeners.install({ waitUntil });
  await pending;
  assert.equal(await stored.text(), 'brokly-offline-page');
  listeners.activate({ waitUntil });
  await pending;
  assert.deepEqual(deleted, ['brokly-offline-v2','brokly-old-static']);
  listeners.fetch({ request: { mode: 'cors' }, respondWith: assert.fail });
  listeners.fetch({ request: { mode: 'navigate' }, respondWith: waitUntil });
  assert.match(await (await pending).text(), /brokly-offline-page/);
});
test('provider shares repeated Retry, online and resume work and recovers after a failed profile read', async () => {
  const listeners = {}, effects = [], state = [];
  const surface = {
    visibilityState: 'visible',
    addEventListener(name, handler) { listeners[name] = handler; },
    removeEventListener(name) { delete listeners[name]; },
  };
  const react = {
    createContext: () => ({}), useRef: current => ({ current }),
    useEffect: fn => effects.push(fn),
    useState(initial) {
      const index = state.push(initial) - 1;
      // Render the recovery screen so the test can press its real Retry callback.
      return [initial === false ? true : initial, value => { state[index] = value; }];
    },
  };
  let reads = 0, checks = 0, ready = false;
  const query = {
    select() { return this; }, eq() { return this; }, abortSignal() { return this; }, single() { return this; },
    retry(flag) { assert.equal(flag, false); return this; },
    setHeader() {
      reads++;
      return ready ? { status: 200, data: { id: 'a' } } : { status: 503, error: {} };
    },
  };
  const client = {
    auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) },
    from: () => query,
  };
  const { AuthProvider } = load('contexts/AuthContext.tsx', {
    react, 'react/jsx-runtime': { jsx: (_, props) => props },
    'next/navigation': { useRouter: () => ({}), usePathname: () => '/' },
    '@/lib/pwa/startup': api,
    '@/lib/supabase/client': {
      createClient: () => client, flushDataRefresh() {},
      checkSession: async () => { checks++; return { status: 'ok', session: { user: { id: 'a' } } }; }
    },
  }, { window: surface, document: surface });
  const retry = AuthProvider({}).children.onRetry;
  const cleanup = effects[0]();
  try {
    assert.equal(await retry(), false);
    assert.equal(reads, 1);
    ready = true;
    listeners.visibilitychange({ type: 'visibilitychange' });
    listeners.online({ type: 'online' });
    const results = await Promise.all(Array.from({ length: 12 }, () => retry()));
    assert.ok(results.every(Boolean));
    assert.equal(reads, 2);
    assert.equal(checks, 2);
    assert.equal(state[1].id, 'a');
    assert.equal(state[4], false);
  } finally { cleanup(); }
});
