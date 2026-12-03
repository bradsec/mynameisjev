// TEMPORARY diagnostic: why a waiter fails when a lock holder releases on
// Windows. Records fs error codes in the waiting child. Remove before merge.
const test = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const child = `
const fs = require('fs');
const st = require(${JSON.stringify(require.resolve('../plugin/scripts/jev-state'))});
const errors = [];
for (const name of ['openSync', 'statSync', 'unlinkSync', 'renameSync']) {
  const real = fs[name];
  fs[name] = function (...args) {
    try { return real.apply(this, args); }
    catch (e) { if (e.code !== 'EEXIST') errors.push(name + ':' + e.code); throw e; }
  };
}
let result, thrown = null;
try { result = st.withLock(st.dataFile('session-effort.lock'), st.SHARED_LOCK_WAIT_MS, () => 1); }
catch (e) { thrown = e.code; }
process.stdout.write(JSON.stringify({ ok: result ? result.ok : false, thrown, errors }));
`;

test('DIAGNOSTIC: waiter while holder releases the lock', async () => {
  const tally = {};
  let failed = 0;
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
      await new Promise((r) => setTimeout(r, 300));
      fs.unlinkSync(lock);
      const r = await done;
      if (!r.ok) { failed++; console.log('LOCKDIAG fail', i, JSON.stringify(r)); }
      for (const e of r.errors || []) tally[e] = (tally[e] || 0) + 1;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  console.log(`LOCKDIAG ${process.platform} ${process.version}: rounds=30 failed=${failed} errors=${JSON.stringify(tally)}`);
});
