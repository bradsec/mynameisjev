// TEMPORARY diagnostic for the intermittent Windows failure in
// state.test.js "concurrent effort updates keep both sessions".
// Records why a concurrent shared-effort write is lost. Remove before merge.
const test = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const ROUNDS = 50;
const child = `
const fs = require('fs');
const st = require(${JSON.stringify(require.resolve('../plugin/scripts/jev-state'))});
const errors = [];
for (const name of ['openSync', 'renameSync', 'unlinkSync']) {
  const real = fs[name];
  fs[name] = function (...args) {
    try { return real.apply(this, args); }
    catch (e) { errors.push(name + ':' + e.code); throw e; }
  };
}
const session = process.argv[1];
const file = st.dataFile('session-effort.json');
const start = Date.now();
let got = 0, held = 0, writeError = null, lockError = null, result;
try {
  result = st.withLock(st.dataFile('session-effort.lock'), 200, () => {
    got = Date.now() - start;
    let all = {};
    try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    all[session] = { level: 'high', at: Date.now() };
    try { st.writeFileAtomic(file, JSON.stringify(all)); } catch (e) { writeError = e.code; }
    held = Date.now() - start - got;
  });
} catch (e) { lockError = e.code; }
process.stdout.write(JSON.stringify({ session, ok: result ? result.ok : false, got, held, total: Date.now() - start, writeError, lockError, errors }));
`;

function run(dir, session) {
  return new Promise((resolve) => execFile(process.execPath, ['-e', child, session],
    { env: { ...process.env, CLAUDE_CONFIG_DIR: dir } },
    (error, stdout, stderr) => resolve(error ? { session, crash: String(error), stderr } : JSON.parse(stdout))));
}

test('DIAGNOSTIC: concurrent shared-effort writes on this platform', async () => {
  const lost = [];
  const tally = {};
  let maxHeld = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-diag-'));
    try {
      const results = await Promise.all([run(dir, 'a'), run(dir, 'b')]);
      let saved = {};
      try { saved = JSON.parse(fs.readFileSync(path.join(dir, 'mynameisjev', 'session-effort.json'), 'utf8')); } catch (_) {}
      for (const r of results) {
        maxHeld = Math.max(maxHeld, r.held || 0);
        for (const e of r.errors || []) tally[e] = (tally[e] || 0) + 1;
        if (!saved[r.session]) lost.push({ round: i, ...r });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log(`LOCKDIAG ${process.platform} node ${process.version}: rounds=${ROUNDS} lost=${lost.length} maxHeldMs=${maxHeld} errorCodes=${JSON.stringify(tally)}`);
  for (const l of lost) console.log('LOCKDIAG lost', JSON.stringify(l));
});
