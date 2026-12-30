delete process.env.OPENROUTER_API_KEY;
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-codex-jobs-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const claudeDir = path.join(tmp, 'claude');
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.CODEX_HOME = path.join(tmp, 'codex');

const jobs = require('../plugin/scripts/jev-codex-jobs');

const workspace = path.join(claudeDir, 'plugins', 'data', 'codex-openai-codex', 'state', 'proj-0123456789abcdef');
fs.mkdirSync(path.join(workspace, 'jobs'), { recursive: true });

// Writes the companion's job list and returns each job's log path.
function writeJobs(list) {
  fs.writeFileSync(path.join(workspace, 'state.json'), JSON.stringify({ version: 1, jobs: list }));
}
function logPath(id) {
  return path.join(workspace, 'jobs', `${id}.log`);
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();

test('running job of this session, with the latest log step', () => {
  fs.writeFileSync(logPath('t1'), [
    `[${ago(60000)}] Starting Codex Task.`,
    `[${ago(30000)}] Running command: rg -n foo`,
    `[${ago(1000)}] Applying 2 file change(s).`,
    '',
  ].join('\n'));
  writeJobs([
    { id: 't1', sessionId: 's1', status: 'running', phase: 'editing', pid: process.pid, startedAt: ago(90000), updatedAt: ago(1000), logFile: logPath('t1') },
    { id: 't0', sessionId: 's2', status: 'running', phase: 'running', pid: process.pid, startedAt: ago(1000), logFile: logPath('t0') },
  ]);
  const job = jobs.sessionJob('s1');
  assert.strictEqual(job.id, 't1');
  assert.strictEqual(job.status, 'running');
  assert.strictEqual(job.phase, 'editing');
  assert.strictEqual(job.last, 'Applying 2 file change(s).');
  assert.strictEqual(jobs.sessionJob('s3'), null, 'another session sees nothing');
  assert.strictEqual(jobs.sessionJob(''), null);
});

test('a running record whose process is gone does not count', () => {
  writeJobs([{ id: 't2', sessionId: 's1', status: 'running', pid: 2 ** 30, startedAt: ago(1000) }]);
  assert.strictEqual(jobs.sessionJob('s1'), null);
});

test('a finished job shows for a few minutes, then drops off', () => {
  writeJobs([{ id: 't3', sessionId: 's1', status: 'completed', startedAt: ago(200000), completedAt: ago(60000) }]);
  assert.deepStrictEqual(
    (({ id, status, last }) => ({ id, status, last }))(jobs.sessionJob('s1')),
    { id: 't3', status: 'completed', last: null });
  writeJobs([{ id: 't3', sessionId: 's1', status: 'completed', startedAt: ago(900000), completedAt: ago(jobs.FINISHED_SHOW_MS + 1000) }]);
  assert.strictEqual(jobs.sessionJob('s1'), null);
});

test('a running job wins over a newer finished one', () => {
  writeJobs([
    { id: 'run', sessionId: 's1', status: 'running', pid: process.pid, startedAt: ago(500000), updatedAt: ago(500000) },
    { id: 'done', sessionId: 's1', status: 'completed', startedAt: ago(5000), completedAt: ago(1000), updatedAt: ago(1000) },
  ]);
  assert.strictEqual(jobs.sessionJob('s1').id, 'run');
});

test('a log path outside the workspace dir is not read', () => {
  const outside = path.join(tmp, 'secret.log');
  fs.writeFileSync(outside, `[${ago(0)}] secret\n`);
  writeJobs([{ id: 't4', sessionId: 's1', status: 'running', pid: process.pid, startedAt: ago(1000), logFile: outside }]);
  assert.strictEqual(jobs.sessionJob('s1').last, null);
});

test('a log symlink outside the workspace dir is not read', { skip: process.platform === 'win32' }, () => {
  const outside = path.join(tmp, 'outside.log');
  const link = logPath('linked');
  fs.writeFileSync(outside, `[${ago(0)}] outside-secret-marker\n`);
  fs.symlinkSync(outside, link);
  try {
    writeJobs([{ id: 'linked', sessionId: 's1', status: 'running', pid: process.pid, startedAt: ago(1000), logFile: link }]);
    assert.strictEqual(jobs.sessionJob('s1').last, null);
  } finally {
    fs.rmSync(link);
  }
});

test('watch prints progress lines only, then the outcome, and exits', async () => {
  fs.writeFileSync(logPath('w1'), [
    `[${ago(9000)}] Starting Codex Task.`,
    `[${ago(8000)}] Running command: rg -n foo`,
    `[${ago(7000)}] Command completed: rg -n foo (exit 0)`,
    `[${ago(6000)}] Assistant message captured: Reading the parser first.`,
    '',
  ].join('\n'));
  writeJobs([{ id: 'w1', sessionId: 's1', status: 'running', pid: process.pid, startedAt: ago(10000), logFile: logPath('w1') }]);
  const out = [];
  let ended = false;
  const done = jobs.watch('w1', { pollMs: 20, write: (l) => out.push(l) }).then((code) => { ended = true; return code; });
  await new Promise((r) => setTimeout(r, 60));
  assert.strictEqual(ended, false, 'keeps watching while the job runs');
  fs.appendFileSync(logPath('w1'), `[${ago(0)}] Applying 1 file change(s).\n[${ago(0)}] File changes completed.\n[${ago(0)}] Turn completed.\n`);
  writeJobs([{ id: 'w1', sessionId: 's1', status: 'completed', pid: null, startedAt: ago(10000), completedAt: ago(0), logFile: logPath('w1') }]);
  assert.strictEqual(await done, 0);
  assert.deepStrictEqual(out.slice(0, 3), [
    'Assistant message captured: Reading the parser first.',
    'Applying 1 file change(s).',
    'Turn completed.',
  ]);
  assert.match(out[3], /^Codex job w1 completed after 10s\. Read the result with the companion's result w1 command\.$/);
  assert.strictEqual(out.length, 4);
});

test('watch: unknown job and a crashed job exit non-zero', async () => {
  writeJobs([{ id: 'c1', sessionId: 's1', status: 'running', pid: 2 ** 30, startedAt: ago(1000) }]);
  const out = [];
  assert.strictEqual(await jobs.watch('nope', { write: (l) => out.push(l) }), 1);
  assert.strictEqual(await jobs.watch('c1', { write: (l) => out.push(l) }), 1);
  assert.deepStrictEqual(out.map((l) => l.split(' after')[0].split('.')[0]), ['Codex job nope not found', 'Codex job c1 stopped (its process exited)']);
});

test('status line shows this session\'s running task on its own line', () => {
  fs.writeFileSync(logPath('s1'), `[${ago(1000)}] Running command: npm test\n`);
  writeJobs([{ id: 's1', sessionId: 'sess', status: 'running', phase: 'verifying', pid: process.pid, startedAt: ago(125000), logFile: logPath('s1') }]);
  const script = path.join(__dirname, '..', 'plugin', 'scripts', 'cc-statusline.js');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: path.join(tmp, 'codex'), NO_COLOR: '1', COLUMNS: '1000' };
  const render = (session) => execFileSync(process.execPath, [script], {
    input: JSON.stringify({ model: { display_name: 'Opus 5.5' }, session_id: session }), env, cwd: tmp,
  }).toString();
  const lines = render('sess').split('\n');
  assert.match(lines[lines.length - 1], /^CODEX TASK running 2m0[45]s · verifying · Running command: npm test$/);
  assert.doesNotMatch(render('other'), /CODEX TASK/);

  writeJobs([{ id: 's1', sessionId: 'sess', status: 'failed', startedAt: ago(70000), completedAt: ago(10000) }]);
  const after = render('sess').split('\n');
  assert.strictEqual(after[after.length - 1], 'CODEX TASK failed after 1m00s · /codex:result s1');
});

test('watch reads a long log in chunks without splitting lines or characters', async () => {
  const filler = `[${ago(5000)}] Running command: ${'é'.repeat(50)}\n`.repeat(20);
  fs.writeFileSync(logPath('w3'), `${filler}[${ago(1000)}] Assistant message captured: héllo after chunks.\n`);
  writeJobs([{ id: 'w3', sessionId: 's1', status: 'completed', pid: null, startedAt: ago(10000), completedAt: ago(0), logFile: logPath('w3') }]);
  const out = [];
  assert.strictEqual(await jobs.watch('w3', { pollMs: 20, chunkBytes: 7, write: (l) => out.push(l) }), 0);
  assert.strictEqual(out[0], 'Assistant message captured: héllo after chunks.');
  assert.strictEqual(out.length, 2);
});

test('status line shows the context of this session\'s Codex thread', { skip: process.platform === 'win32' }, () => {
  // Codex counts as available: plugin installed and enabled, codex on PATH,
  // and a fresh usage cache so no refresh starts.
  const companion = path.join(claudeDir, 'plugins', 'cache', 'openai-codex', 'codex', '1.0.0', 'scripts');
  fs.mkdirSync(companion, { recursive: true });
  fs.writeFileSync(path.join(companion, 'codex-companion.mjs'), '');
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'codex@openai-codex': true } }));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.mkdirSync(path.join(claudeDir, 'mynameisjev'), { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(claudeDir, 'mynameisjev', 'codex-cache.json'), JSON.stringify({ at: Date.now(), models: [],
    limits: { planType: 'plus', primary: { usedPercent: 30, resetsAt: nowSec + 3600 }, secondary: { usedPercent: 10, resetsAt: nowSec + 86400 } } }));

  const thread = '0199aaaa-bbbb-cccc-dddd-eeeeffff0000';
  const day = path.join(tmp, 'codex', 'sessions', '2026', '12', '18');
  fs.mkdirSync(day, { recursive: true });
  const tokenCount = (total) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count',
    info: { total_token_usage: { total_tokens: total * 3 }, last_token_usage: { total_tokens: total }, model_context_window: 212000 } } });
  // 112k of a 212k window, less Codex's 12k baseline on both: 50%.
  fs.writeFileSync(path.join(day, `rollout-2026-12-18T10-00-00-${thread}.jsonl`), `${tokenCount(40000)}\n${tokenCount(112000)}\n`);
  writeJobs([{ id: 'x1', sessionId: 'ctx', threadId: thread, status: 'completed', startedAt: ago(3600000), completedAt: ago(3500000) }]);

  const script = path.join(__dirname, '..', 'plugin', 'scripts', 'cc-statusline.js');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: path.join(tmp, 'codex'), NO_COLOR: '1',
    PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const render = (session, cols) => execFileSync(process.execPath, [script], {
    input: JSON.stringify({ model: { display_name: 'Opus 5.5' }, session_id: session }), env: { ...env, COLUMNS: String(cols) }, cwd: tmp,
  }).toString();
  assert.match(render('ctx', 1000), /^CODEX plus · CTX ████░░░░ 50% · 5H ██░░░░ 30%/m);
  assert.match(render('ctx', 40), /^CODEX plus · CTX (█*░* )?50%/m);
  // Phone width: the Codex row is the second, compact, and never wraps.
  const phone = JSON.stringify({ model: { display_name: 'Opus 5.5' }, session_id: 'ctx', context_window: { used_percentage: 40 },
    rate_limits: { five_hour: { used_percentage: 95, resets_at: nowSec + 3600 }, seven_day: { used_percentage: 20, resets_at: nowSec + 86400 } } });
  const rows = execFileSync(process.execPath, [script], { input: phone, env: { ...env, COLUMNS: '44' }, cwd: tmp }).toString().split('\n');
  assert.match(rows[1], /^CODEX CTX 50% · 5H 30%( ↺\d\d:\d\d)? · 7D 10%/);
  assert.strictEqual(rows.length, 3, rows.join(' / '));
  assert.doesNotMatch(render('other', 1000), /CODEX plus · CTX/);
  // The rollout grows: the next render reads the new count.
  fs.appendFileSync(path.join(day, `rollout-2026-12-18T10-00-00-${thread}.jsonl`), `${tokenCount(192000)}\n`);
  assert.match(render('ctx', 1000), /CTX ███████░ 90%/);
});
