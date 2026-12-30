const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('node:fs');
const source = ts.transpileModule(fs.readFileSync('src/hooks/useFollowUpCall.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function mount(storage = new Map(), uid = 'sales', allowed = true) {
  const window = Object.assign(new EventTarget(), { location: {} });
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const sessionStorage = {
    getItem: (k) => storage.get(k),
    setItem: (k, v) => storage.set(k, v),
    removeItem: (k) => storage.delete(k),
  };
  const effects = [],
    shown = [];
  let timer;
  const deps = {
    react: {
      useCallback: (f) => f,
      useRef: (current) => ({ current }),
      useEffect: (f) => effects.push(f),
      useState: () => [
        null,
        (v) => {
          if (v) shown.push(v);
        },
      ],
    },
    sonner: { toast: { error: () => {} } },
    '@/lib/services/crmService': {
      leadsService: {
        getById: async (id) => (allowed ? { id, phone: '111', phone2: '222' } : null),
      },
    },
  };
  const exports = {};
  Function(
    'exports',
    'require',
    'window',
    'document',
    'sessionStorage',
    'setTimeout',
    'clearTimeout',
    source
  )(
    exports,
    (k) => deps[k],
    window,
    document,
    sessionStorage,
    (f) => (timer = f),
    () => (timer = null)
  );
  const hook = exports.useFollowUpCall(uid);
  const cleanup = effects.map((f) => f());
  return {
    ...hook,
    window,
    document,
    shown,
    storage,
    timeout: () => timer?.(),
    unmount: () => cleanup.forEach((f) => f?.()),
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
test('background dial returns to the right lead exactly once', async () => {
  const app = mount();
  app.dial('lead-a', '+1 11');
  assert.equal(app.window.location.href, 'tel:+111');
  app.document.visibilityState = 'hidden';
  await app.timeout();
  assert.equal(app.shown.length, 0);
  app.document.visibilityState = 'visible';
  app.document.dispatchEvent(new Event('visibilitychange'));
  app.window.dispatchEvent(new Event('focus'));
  app.window.dispatchEvent(new Event('pageshow'));
  await settle();
  assert.deepEqual(
    app.shown.map((l) => l.id),
    ['lead-a']
  );
  app.close();
  assert.equal(app.storage.size, 0);
});
test('reload restores secondary number for the same viewer only and respects revoked access', async () => {
  const app = mount();
  app.dial('lead-b', '222', true);
  app.unmount();
  assert.ok(![...app.storage.values()][0].includes('"222"'));
  const other = mount(app.storage, 'other');
  const revoked = mount(app.storage, 'sales', false);
  await settle();
  assert.equal(other.shown.length + revoked.shown.length, 0);
  revoked.unmount();
  const restored = mount(app.storage);
  await settle();
  assert.equal(restored.shown[0].phone, '222');
  restored.close();
  const again = mount(app.storage);
  await settle();
  assert.equal(again.shown.length, 0);
});
test('fallback opens once when the dialer never hides the browser', async () => {
  const app = mount();
  app.dial('lead-c', '111');
  await app.timeout();
  app.window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(app.shown.length, 1);
});
