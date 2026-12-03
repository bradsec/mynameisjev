// TEMPORARY diagnostic: where the prompt hook spends time after its budget
// deadline, per platform. Remove before merge.
const test = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const script = path.join(__dirname, '..', 'plugin', 'scripts', 'jev-router.js');

test('DIAGNOSTIC: prompt hook timeline', async () => {
  const rows = [];
  for (let i = 0; i < 8; i++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-bdiag-'));
    try {
      const data = path.join(dir, 'mynameisjev');
      fs.mkdirSync(data);
      fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ enabled: true, sync: true }));
      const stub = path.join(dir, 'slow.js');
      fs.writeFileSync(stub, `
const marks = {}; const t0 = Math.floor(performance.timeOrigin);
const mark = (k) => { marks[k] = Date.now() - t0; };
mark('stubLoaded');
const st = require(${JSON.stringify(path.join(__dirname, '../plugin/scripts/jev-state.js'))});
const realWrite = st.writeState;
st.writeState = (...a) => { mark('writeStateStart'); try { return realWrite(...a); } finally { mark('writeStateEnd'); } };
const sync = require(${JSON.stringify(path.join(__dirname, '../plugin/scripts/jev-sync.js'))});
sync.syncAgents = () => { mark('syncStart'); const end = Date.now() + 1800; while (Date.now() < end) {} mark('syncEnd'); return 'unchanged'; };
global.fetch = (_, opts) => { mark('fetchStart'); return new Promise((_, reject) => opts.signal.addEventListener('abort', () => { mark('aborted'); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); })); };
process.on('exit', () => { mark('exit'); process.stderr.write('MARKS' + JSON.stringify(marks)); });
`);
      const spawnAt = Date.now();
      const marks = await new Promise((resolve) => {
        const child = execFile(process.execPath, ['--require', stub, script],
          { env: { ...process.env, CLAUDE_CONFIG_DIR: dir, OPENROUTER_API_KEY: 'test', CODEX_HOME: dir }, timeout: 8000 },
          (error, stdout, stderr) => {
            const m = /MARKS(.*)$/.exec(stderr || '');
            resolve({ ...(m ? JSON.parse(m[1]) : { error: String(error) }), parentTotal: Date.now() - spawnAt });
          });
        child.stdin.end(JSON.stringify({ prompt: 'Please analyze this complicated request carefully.', session_id: 'budget' }));
      });
      rows.push(marks);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  for (const r of rows) console.log('BUDGETDIAG', process.platform, process.version, JSON.stringify(r));
});
