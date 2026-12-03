// TEMPORARY diagnostic: after a holder deletes the lock on Windows, how long
// does opening the lock name keep failing, and with which codes? Remove before merge.
const test = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const child = `
const fs = require('fs');
const st = require(${JSON.stringify(require.resolve('../plugin/scripts/jev-state'))});
const codes = {}; let firstEperm = 0, lastFail = 0;
const real = fs.openSync;
fs.openSync = function (...args) {
  try { return real.apply(this, args); }
  catch (e) {
    codes[e.code] = (codes[e.code] || 0) + 1;
    if (e.code === 'EPERM' && !firstEperm) firstEperm = Date.now();
    lastFail = Date.now();
    throw e;
  }
};
const start = Date.now();
let result, thrown = null;
try { result = st.withLock(st.dataFile('session-effort.lock'), 3000, () => Date.now()); } catch (e) { thrown = e.code; }
const got = result && result.ok ? result.value : 0;
process.stdout.write(JSON.stringify({ ok: !!(result && result.ok), thrown, codes, startedAt: start, epermMs: firstEperm ? (got || lastFail) - firstEperm : 0, got }));
`;

test('DIAGNOSTIC: lock name availability after delete', async () => {
  const rows = [];
  for (let i = 0; i < 30; i++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-diag-'));
    try {
      const data = path.join(dir, 'mynameisjev');
      fs.mkdirSync(data);
      const lock = path.join(data, 'session-effort.lock');
      fs.writeFileSync(lock, '');
      const done = new Promise((resolve) => execFile(process.execPath, ['-e', child],
        { env: { ...process.env, CLAUDE_CONFIG_DIR: dir } },
        (error, stdout) => resolve(error ? { crash: String(error) } : JSON.parse(stdout))));
      await new Promise((r) => setTimeout(r, 600));
      const unlinkedAt = Date.now();
      fs.unlinkSync(lock);
      const r = await done;
      rows.push({ i, ...r, childStartLagMs: r.startedAt ? r.startedAt - (unlinkedAt - 600) : null, gotAfterUnlinkMs: r.got ? r.got - unlinkedAt : null });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const bad = rows.filter((r) => !r.ok || r.gotAfterUnlinkMs > 100);
  const lags = rows.map((r) => r.childStartLagMs).filter((x) => x != null);
  console.log(`LOCKDIAG ${process.platform} ${process.version}: rounds=30 failed=${rows.filter((r) => !r.ok).length} slowAcquire=${bad.length} maxChildStartLag=${Math.max(...lags)} maxGotAfterUnlink=${Math.max(...rows.map((r) => r.gotAfterUnlinkMs || 0))}`);
  for (const r of bad) console.log('LOCKDIAG row', JSON.stringify(r));
});
