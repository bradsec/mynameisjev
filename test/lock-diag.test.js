// TEMPORARY diagnostic: why a concurrent shared-effort write is still lost
// on Windows under full-suite load. Remove before merge.
const test = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const ROUNDS = 40;
const child = `
const t0 = Math.floor(performance.timeOrigin);
const fs = require('fs');
const st = require(${JSON.stringify(require.resolve('../plugin/scripts/jev-state'))});
const errors = [];
for (const name of ['openSync', 'renameSync', 'unlinkSync', 'statSync', 'writeFileSync', 'readFileSync']) {
  const real = fs[name];
  fs[name] = function (...args) {
    try { return real.apply(this, args); }
    catch (e) {
      if (!(name === 'openSync' && e.code === 'EEXIST')) errors.push(name + ':' + e.code + '@' + (Date.now() - t0) + ':' + require('path').basename(String(args[0])));
      throw e;
    }
  };
}
const session = process.argv[1];
const file = st.dataFile('session-effort.json');
const start = Date.now();
let got = null, done = null, writeError = null, lockError = null, result;
try {
  result = st.withLock(st.dataFile('session-effort.lock'), st.SHARED_LOCK_WAIT_MS, () => {
    got = Date.now();
    let all = {};
    try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    all[session] = { level: 'high', at: Date.now() };
    try { st.writeFileAtomic(file, JSON.stringify(all)); } catch (e) { writeError = e.code; }
    done = Date.now();
  });
} catch (e) { lockError = e.code; }
const end = Date.now();
process.stdout.write(JSON.stringify({ session, ok: result ? result.ok : false, bootMs: start - t0, waitMs: got ? got - start : end - start, holdMs: got ? done - got : null, releaseMs: done ? end - done : null, writeError, lockError, errors, startAbs: start, gotAbs: got, endAbs: end }));
`;

function run(dir, session) {
  return new Promise((resolve) => execFile(process.execPath, ['-e', child, session],
    { env: { ...process.env, CLAUDE_CONFIG_DIR: dir } },
    (error, stdout, stderr) => {
      try { resolve(JSON.parse(stdout)); } catch (_) { resolve({ session, crash: String(error), stderr: String(stderr).slice(0, 300) }); }
    }));
}

test('DIAGNOSTIC: concurrent shared-effort writes under suite load', async () => {
  let lost = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-diag-'));
    try {
      const results = await Promise.all([run(dir, 'a'), run(dir, 'b')]);
      let saved = {};
      try { saved = JSON.parse(fs.readFileSync(path.join(dir, 'mynameisjev', 'session-effort.json'), 'utf8')); } catch (e) { saved = { readError: e.code }; }
      const missing = results.filter((r) => !saved[r.session]);
      if (missing.length) {
        lost += missing.length;
        const base = Math.min(...results.map((r) => r.startAbs || Infinity));
        const rel = (r) => ({ ...r, startAbs: undefined, gotAbs: undefined, endAbs: undefined, start: r.startAbs - base, got: r.gotAbs ? r.gotAbs - base : null, end: r.endAbs - base });
        console.log('LOCKDIAG lost round', i, 'missing', missing.map((r) => r.session).join(','), 'saved', JSON.stringify(Object.keys(saved)), 'files', JSON.stringify(fs.readdirSync(path.join(dir, 'mynameisjev'))));
        for (const r of results) console.log('LOCKDIAG   ', JSON.stringify(rel(r)));
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  console.log(`LOCKDIAG ${process.platform} ${process.version}: rounds=${ROUNDS} lost=${lost}`);
});
