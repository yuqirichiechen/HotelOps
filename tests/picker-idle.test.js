// Sprint 29.6 — the property picker returns a tablet to the Clock in & out keypad after 15 s without a press.   node tests/picker-idle.test.js "$PWD"
const ROOT = process.argv[2]; process.env.NODE_ENV = 'test'; const assert = require('assert');
const { JSDOM } = require(ROOT + '/node_modules/jsdom'); const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { url: 'http://localhost/', pretendToBeVisual: true }); const w = dom.window;
Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
Object.assign(globalThis, { window: w, document: w.document, localStorage: w.localStorage, HTMLElement: w.HTMLElement, Node: w.Node, Event: w.Event, IS_REACT_ACT_ENVIRONMENT: true });
w.matchMedia = w.matchMedia || ((q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
const path = require('path'), fs = require('fs'), Module = require('module'); const babel = require(ROOT + '/node_modules/@babel/core'); const React = require(ROOT + '/node_modules/react');
const RR = require(ROOT + '/node_modules/react-router-dom'); const { createRoot } = require(ROOT + '/node_modules/react-dom/client'); const { act } = require(ROOT + '/node_modules/react-dom/test-utils');
const modCache = new Map(); const load = (file) => { if (modCache.has(file)) return modCache.get(file); const code = babel.transformFileSync(file, { presets: [[require.resolve(ROOT + '/node_modules/babel-preset-react-app'), { runtime: 'automatic' }]], babelrc: false, configFile: false }).code;
  const m = new Module(file); m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file)); m.paths.push(ROOT + '/node_modules'); const orig = m.require.bind(m); modCache.set(file, m.exports);
  m.require = (id) => { if (id.endsWith('.css')) return {}; if (id.startsWith('.')) { const p = path.resolve(path.dirname(file), id); return load(fs.existsSync(p + '.js') ? p + '.js' : p); } return orig(id); };
  m._compile(code, file); return m.exports; };
const PickerMod = load(ROOT + '/src/pages/Login/TenantPicker.js'); const Picker = PickerMod.default; const Splash = load(ROOT + '/src/pages/Login/Splash.js'); const Tenants = load(ROOT + '/src/config/tenant.js');
const sleep = (ms) => new Promise(r => setTimeout(r, ms)); let pass = 0; const t = async (n, f) => { try { await f(); pass++; console.log('  ok  ', n); } catch (e) { console.log('  FAIL', n, '\n      ', e.stack.split('\n').slice(0, 3).join(' | ')); process.exitCode = 1; } };
const Where = () => { const l = RR.useLocation(); return React.createElement('div', { 'data-where': l.pathname + l.search, 'data-nav': RR.useNavigationType() }); };
const mount = async (kind, idleMs) => { const host = document.createElement('div'); document.body.appendChild(host); const root = createRoot(host);
  const el = React.createElement(RR.MemoryRouter, { initialEntries: ['/'] }, React.createElement(RR.Routes, null, React.createElement(RR.Route, { path: '/', element: React.createElement(Picker, { kind, idleMs }) }), React.createElement(RR.Route, { path: '*', element: React.createElement(Where) })));
  await act(async () => { root.render(el); }); return { host, root, where: () => (host.querySelector('[data-where]') || {}).dataset ? host.querySelector('[data-where]').dataset.where : null, unmount: () => act(async () => { root.unmount(); }) }; };
const wait = (ms) => act(async () => { await sleep(ms); });
const press = (type = 'pointerdown') => act(async () => { window.dispatchEvent(new window.Event(type, { bubbles: true })); });
(async () => {
  await t('NOT WHILE THE WELCOME SPLASH PLAYS: the 15 s only start once the picker is on screen', async () => {
    Splash._resetSplash(); const m = await mount('staff', 100); assert(document.querySelector('[data-testid="splash"]') || m.host.querySelector('.in-splash'), 'the splash is playing'); await wait(500); assert.strictEqual(m.where(), null, 'still on the picker / splash');
    await m.unmount(); Splash.markSplashSeen();
  });
  await t('the delay is 15 seconds', () => { assert.strictEqual(PickerMod.PICKER_IDLE_MS, 15000); });
  await t('NOTHING PRESSED → the picker goes to the Clock in & out keypad of the property (replace, no history entry)', async () => {
    const m = await mount('staff', 250); assert(m.host.querySelector('.in-select-card'), 'picker shown'); assert.strictEqual(m.where(), null); await wait(120); assert.strictEqual(m.where(), null, 'not yet'); await wait(400);
    assert.strictEqual(m.where(), '/snoqualmieinn/login?mode=clockin'); assert.strictEqual(m.host.querySelector('[data-nav]').dataset.nav, 'REPLACE', 'replaces the picker in history'); await m.unmount();
  });
  await t('ANY PRESS (touch, click, key, scroll) starts the 15 s again — someone choosing a property is not hurried', async () => {
    const m = await mount('staff', 400); await wait(250); await press('pointerdown'); await wait(250); await press('keydown'); await wait(250); await press('touchstart'); await wait(250); await press('wheel'); await wait(250);
    assert.strictEqual(m.where(), null, 'a full ~1.25 s passed but never 400 ms without a press'); await wait(700); assert.strictEqual(m.where(), '/snoqualmieinn/login?mode=clockin', 'then it goes'); await m.unmount();
  });
  await t('a mouse merely moving does not count as a press (a tablet never "moves")', async () => {
    const m = await mount('staff', 300); await wait(150); await press('mousemove'); await wait(100); await press('mousemove'); await wait(350); assert.strictEqual(m.where(), '/snoqualmieinn/login?mode=clockin'); await m.unmount();
  });
  await t('THE DEVELOPER PICKER NEVER REDIRECTS (a dev choosing where to work is not a kiosk)', async () => {
    const m = await mount('dev', 150); await wait(500); assert.strictEqual(m.where(), null); assert(m.host.querySelector('.in-select-card')); await m.unmount();
  });
  await t('leaving the page cancels it: no navigation after the picker is gone', async () => {
    const m = await mount('staff', 200); await wait(80); await m.unmount(); await wait(400); assert.strictEqual(m.where(), null);
  });
  // several properties (a second one added for the test)
  Tenants.KNOWN_TENANTS.second = { slug: 'second', name: 'Second Inn', location: 'Elsewhere', status: 'Setup', logoUrl: null };
  await t('SEVERAL PROPERTIES: the one just tapped wins; else the one this device used last; else the default', async () => {
    localStorage.setItem('hotelops-tenant-slug', 'second'); let m = await mount('staff', 250); await wait(450); assert.strictEqual(m.where(), '/second/login?mode=clockin', 'this device\'s own property'); await m.unmount();
    localStorage.setItem('hotelops-tenant-slug', 'second'); m = await mount('staff', 400); const rows = [...m.host.querySelectorAll('.in-property-row')]; assert.strictEqual(rows.length, 2); await act(async () => { rows.find(r => /Snoqualmie/.test(r.textContent)).click(); }); await wait(600); assert.strictEqual(m.where(), '/snoqualmieinn/login?mode=clockin', 'the tapped property'); await m.unmount();
    localStorage.clear(); m = await mount('staff', 250); await wait(450); assert.strictEqual(m.where(), '/snoqualmieinn/login?mode=clockin', 'default'); await m.unmount();
    localStorage.setItem('hotelops-tenant-slug', 'gone-hotel'); m = await mount('staff', 250); await wait(450); assert.strictEqual(m.where(), '/snoqualmieinn/login?mode=clockin', 'an unknown remembered slug falls back to the default'); await m.unmount(); localStorage.clear();
  });
  await t('it is silent: the picker shows no countdown or hint about the redirect', async () => {
    const m = await mount('staff', 5000); const txt = m.host.textContent; assert(!/second|redirect|automatically|clock in|countdown|15/i.test(txt.replace(/Second Inn/g, '')), txt); await m.unmount();
  });
  console.log(`\n${pass} tests ran${process.exitCode ? ' — SOME FAILED' : ' — all passed'}`); process.exit(process.exitCode || 0);
})();
