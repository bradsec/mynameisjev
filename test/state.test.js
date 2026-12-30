delete process.env.OPENROUTER_API_KEY;
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-state-'));
test.after(() => fs.rmSync(claudeDir, { recursive: true, force: true }));
process.env.CLAUDE_CONFIG_DIR = claudeDir;
const st = require('../plugin/scripts/jev-state');
const statePath = path.join(st.dataDir, 'state.json');
const onDisk = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));

const route = (session, at, model = 'opus') => ({ at: new Date(at).toISOString(), target: 'claude', model, how: 'session', session });

test('concurrent writers keep each other\'s counters, settings and routes', () => {
  st.writeState({ ...st.readState(), enabled: true });
  // Two hooks read the same state, then write in turn.
  const a = st.readState();
  const b = st.readState();
  a.stats.helper += 1;
  a.enforce = true;
  st.putRoute(a, route('s1', 1000));
  st.writeState(a);
  b.stats.codexRuns += 2;
  st.addCost(b, 'sizing', 0.5);
  st.putRoute(b, route('s2', 2000, 'sonnet'));
  st.writeState(b);

  const s = onDisk();
  assert.strictEqual(s.stats.helper, 1);
  assert.strictEqual(s.stats.codexRuns, 2);
  assert.strictEqual(s.enforce, true, 'b left enforce alone, so a\'s change stands');
  assert.strictEqual(s.cost, 0.5);
  assert.deepStrictEqual(Object.keys(s.routes).sort(), ['s1', 's2']);
  assert.strictEqual(s.route.session, 's2', 'latest writer\'s route is the latest');
});

test('writing the same state twice does not count its changes twice', () => {
  st.writeState({ ...st.readState(), stats: { ...st.DEFAULT_STATE.stats } });
  const a = st.readState();
  const statsRef = a.stats;
  a.stats.helper += 1;
  st.writeState(a);
  // Another hook adds one in between.
  const other = st.readState();
  other.stats.helper += 1;
  st.writeState(other);
  a.stats.shift += 1;
  st.writeState(a);
  assert.strictEqual(a.stats, statsRef, 'nested objects keep their identity');
  assert.strictEqual(onDisk().stats.helper, 2);
  assert.strictEqual(onDisk().stats.shift, 1);
  assert.strictEqual(a.stats.helper, 2, 'the writer sees the merged values');
});

test('new records such as routes are replaced whole', () => {
  st.writeState({ ...st.readState(), route: null, routes: {} });
  const a = st.readState();
  const b = st.readState();
  st.putRoute(a, { ...route('s1', 1000), how: 'suggested', target: 'codex', model: 'gpt-6.1-sol' });
  a.lastCall = { at: 'a', ok: false, error: 'timeout' };
  st.writeState(a);
  const theirs = route('s1', 2000, 'sonnet');
  st.putRoute(b, theirs);
  b.lastCall = { at: 'b', ok: true };
  st.writeState(b);
  assert.deepStrictEqual(onDisk().routes.s1, theirs);
  assert.deepStrictEqual(onDisk().route, theirs);
  assert.deepStrictEqual(onDisk().lastCall, { at: 'b', ok: true });
});

test('concurrent changes to different fields of an existing session survive', () => {
  st.writeState({ ...st.readState(), sessions: { same: { at: 'start', prefer: 'claude', review: true } } });
  const a = st.readState();
  const b = st.readState();
  a.sessions.same.prefer = 'codex';
  st.writeState(a);
  b.sessions.same.review = false;
  st.writeState(b);
  assert.deepStrictEqual(onDisk().sessions.same, { at: 'start', prefer: 'codex', review: false });
});

test('state write removes a stale lock and releases its own lock', () => {
  const lock = path.join(st.dataDir, 'state.lock');
  fs.writeFileSync(lock, 'stale');
  const old = new Date(Date.now() - 6000);
  fs.utimesSync(lock, old, old);
  st.writeState({ enabled: true });
  assert.deepStrictEqual(onDisk(), { enabled: true });
  assert.ok(!fs.existsSync(lock));
});

test('state write skips when another process holds the lock', () => {
  const lock = path.join(st.dataDir, 'state.lock');
  fs.writeFileSync(lock, 'other writer');
  try {
    const start = Date.now();
    assert.strictEqual(st.writeState({ enabled: false }), false);
    assert.ok(Date.now() - start < 1000);
    assert.deepStrictEqual(onDisk(), { enabled: true });
    assert.ok(fs.existsSync(lock));
  } finally {
    fs.rmSync(lock, { force: true });
  }
});

test('a busy rename is retried before succeeding', (t) => {
  const file = path.join(st.dataDir, 'atomic.json');
  fs.writeFileSync(file, '{"old":true}');
  const real = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (a, b) => {
    if (++calls < 3) { const e = new Error('busy'); e.code = 'EPERM'; throw e; }
    return real(a, b);
  });
  st.writeFileAtomic(file, '{"new":true}');
  assert.strictEqual(calls, 3);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"new":true}');
});

test('a rename that stays busy preserves the old file', (t) => {
  const file = path.join(st.dataDir, 'atomic.json');
  fs.writeFileSync(file, '{"old":true}');
  t.mock.method(fs, 'renameSync', () => { const e = new Error('busy'); e.code = 'EPERM'; throw e; });
  assert.throws(() => st.writeFileAtomic(file, '{"kept":true}'), /busy/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"old":true}');
  assert.deepStrictEqual(fs.readdirSync(st.dataDir).filter((f) => f.endsWith('.tmp')), []);
});

test('a failed effort read keeps the other session', (t) => {
  const file = st.dataFile('session-effort.json');
  const before = JSON.stringify({ other: { level: 'low', at: Date.now() } });
  fs.writeFileSync(file, before);
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file) { const e = new Error('busy'); e.code = 'EPERM'; throw e; }
    return real(name, ...args);
  });
  st.shareEffort('mine', 'high');
  assert.strictEqual(real(file, 'utf8'), before);
});

test('a busy effort read is retried before updating both sessions', (t) => {
  const file = st.dataFile('session-effort.json');
  fs.writeFileSync(file, JSON.stringify({ other: { level: 'low', at: Date.now() } }));
  const real = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file && ++reads < 3) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; }
    return real(name, ...args);
  });
  st.shareEffort('mine', 'high');
  assert.strictEqual(reads, 3);
  assert.deepStrictEqual(Object.keys(JSON.parse(real(file, 'utf8'))).sort(), ['mine', 'other']);
});

test('a failed merge read does not overwrite state', (t) => {
  st.writeState({ enabled: true });
  const state = st.readState();
  state.enabled = false;
  const before = fs.readFileSync(statePath, 'utf8');
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === statePath) { const e = new Error('busy'); e.code = 'EPERM'; throw e; }
    return real(name, ...args);
  });
  assert.strictEqual(st.writeState(state), false);
  assert.strictEqual(real(statePath, 'utf8'), before);
});

test('concurrent effort updates keep both sessions', async () => {
  const script = `require(${JSON.stringify(require.resolve('../plugin/scripts/jev-state'))}).shareEffort(process.argv[1], 'high')`;
  const run = (session) => new Promise((resolve, reject) => execFile(process.execPath, ['-e', script, session],
    { env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir } }, (error) => error ? reject(error) : resolve()));
  await Promise.all([run('effort-a'), run('effort-b')]);
  const all = JSON.parse(fs.readFileSync(st.dataFile('session-effort.json'), 'utf8'));
  assert.equal(all['effort-a'].level, 'high');
  assert.equal(all['effort-b'].level, 'high');
});

// Windows CI: opening a lock file that another process is deleting failed
// with EPERM in 6 of 60 runs, and the waiter dropped its write.
test('on Windows, a lock that is being deleted counts as busy, not as an error', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const lock = path.join(st.dataDir, 'deleting.lock');
  const realOpen = fs.openSync;
  let refusals = 2;
  t.mock.method(fs, 'openSync', (...args) => {
    if (args[0] === lock && refusals-- > 0) { const e = new Error('deleting'); e.code = 'EPERM'; throw e; }
    return realOpen(...args);
  });
  assert.deepStrictEqual(st.withLock(lock, 1000, () => 'ran'), { ok: true, value: 'ran' });
});

test('elsewhere, EPERM on a lock is still an error', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const lock = path.join(st.dataDir, 'denied.lock');
  t.mock.method(fs, 'openSync', () => { const e = new Error('denied'); e.code = 'EPERM'; throw e; });
  assert.throws(() => st.withLock(lock, 1000, () => 'ran'), /denied/);
});

// Windows CI held the effort lock for up to 207 ms, past the old 200 ms wait,
// and the waiting session's write was lost. The holder releases through
// withLock, as real holders do.
test('an effort update waits out a slow lock holder', async () => {
  const state = JSON.stringify(require.resolve('../plugin/scripts/jev-state'));
  const held = path.join(claudeDir, 'holder-has-lock');
  const holder = `const st = require(${state});
st.withLock(st.dataFile('session-effort.lock'), 1000, () => {
  require('fs').writeFileSync(${JSON.stringify(held)}, '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
});`;
  const run = (script) => new Promise((resolve, reject) => execFile(process.execPath, ['-e', script],
    { env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir } }, (error) => error ? reject(error) : resolve()));
  const holding = run(holder);
  while (!fs.existsSync(held)) await new Promise((resolve) => setTimeout(resolve, 10));
  await Promise.all([holding, run(`require(${state}).shareEffort('effort-slow', 'high')`)]);
  const all = JSON.parse(fs.readFileSync(st.dataFile('session-effort.json'), 'utf8'));
  assert.equal(all['effort-slow']?.level, 'high');
});

test('a released lock leaves no files behind', () => {
  const lock = path.join(st.dataDir, 'tidy.lock');
  assert.deepStrictEqual(st.withLock(lock, 100, () => 'ran'), { ok: true, value: 'ran' });
  assert.deepStrictEqual(fs.readdirSync(st.dataDir).filter((f) => f.startsWith('tidy.lock')), []);
});

test('concurrent prompt-cache updates keep both sessions', async () => {
  const script = require.resolve('../plugin/scripts/cc-statusline');
  const run = (session) => new Promise((resolve, reject) => execFile(process.execPath, [script],
    { env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir } },
    (error) => error ? reject(error) : resolve()).stdin.end(JSON.stringify({
    session_id: session, prompt_cache: { caching_observed: true, expires_at: 123, ttl: 300 },
  })));
  await Promise.all([run('cache-a'), run('cache-b')]);
  const all = JSON.parse(fs.readFileSync(st.dataFile('prompt-cache.json'), 'utf8'));
  assert.equal(all['cache-a'].expires_at, 123);
  assert.equal(all['cache-b'].expires_at, 123);
});

test('a hand-built state is written as given', () => {
  st.writeState({ enabled: false, stats: {} });
  assert.deepStrictEqual(onDisk(), { enabled: false, stats: {} });
});

test('writes leave no temp files behind', () => {
  st.writeState(st.readState());
  st.writeFileAtomic(path.join(st.dataDir, 'x.json'), '{}');
  assert.deepStrictEqual(fs.readdirSync(st.dataDir).filter((f) => f.endsWith('.tmp')), []);
  assert.strictEqual(fs.readFileSync(path.join(st.dataDir, 'x.json'), 'utf8'), '{}');
});

test('routeFor picks the session\'s own route', () => {
  const s = { route: route('s2', 2000), routes: { s1: route('s1', 1000), s2: route('s2', 2000) } };
  assert.strictEqual(st.routeFor(s, 's1').session, 's1');
  assert.strictEqual(st.routeFor(s, 's3'), null);
  assert.strictEqual(st.routeFor(s, null).session, 's2', 'no session: the latest route');
  // States written before per-session routes.
  assert.strictEqual(st.routeFor({ route: route('s1', 1000) }, 's1').session, 's1');
  assert.strictEqual(st.routeFor({ route: route('s1', 1000) }, 's2'), null);
});

test('putRoute keeps the newest sessions only', () => {
  const s = { routes: {} };
  for (let i = 0; i < 25; i++) st.putRoute(s, route(`s${i}`, 1000 + i));
  assert.strictEqual(Object.keys(s.routes).length, 20);
  assert.ok(!s.routes.s0 && s.routes.s24);
  assert.strictEqual(s.route.session, 's24');
});

test('per-session prefer and review: session, then project, then default', () => {
  const s = { ...st.DEFAULT_STATE, sessions: {} };
  assert.strictEqual(st.preferFor(s, 's1', null), 'claude');
  assert.strictEqual(st.reviewFor(s, 's1'), true, 'review is on by default');
  assert.strictEqual(st.preferFor(s, 's1', { prefer: 'codex' }), 'codex', 'project over default');
  st.putSessionSetting(s, 's1', 'prefer', 'claude');
  st.putSessionSetting(s, 's1', 'review', false);
  assert.strictEqual(st.preferFor(s, 's1', { prefer: 'codex' }), 'claude', 'session over project');
  assert.strictEqual(st.reviewFor(s, 's1'), false);
  assert.strictEqual(s.sessions.s1.prefer, 'claude', 'a second setting keeps the first');
  assert.strictEqual(st.preferFor(s, 's2', null), 'claude', 'other sessions keep the default');
  assert.strictEqual(st.reviewFor(s, 's2'), true);
  assert.strictEqual(st.reviewFor({ ...s, review: false }, 's2'), false, 'default off');
  assert.strictEqual(st.preferFor(s, null, null), 'claude', 'no session');
});

test('per-session settings survive a concurrent write and are capped', () => {
  const a = st.readState();
  const b = st.readState();
  st.putSessionSetting(a, 'sa', 'prefer', 'codex');
  st.writeState(a);
  st.putSessionSetting(b, 'sb', 'review', false);
  st.writeState(b);
  assert.strictEqual(st.preferFor(onDisk(), 'sa', null), 'codex');
  assert.strictEqual(st.reviewFor(onDisk(), 'sb'), false);
  const c = st.readState();
  for (let i = 0; i < 30; i += 1) st.putSessionSetting(c, `x${i}`, 'review', true);
  assert.ok(Object.keys(c.sessions).length <= 20);
});

test('guided: per session and per review setting', () => {
  const s = { ...st.DEFAULT_STATE, sessions: {} };
  assert.strictEqual(st.guidedFor(s, 's1', true), false);
  st.markGuided(s, 's1', true);
  assert.strictEqual(st.guidedFor(s, 's1', true), true);
  assert.strictEqual(st.guidedFor(s, 's1', false), false, 'review turned off: the plain text is new');
  assert.strictEqual(st.guidedFor(s, 's2', true), false);
  assert.strictEqual(st.guidedFor(s, null, true), false);
});
