const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-run-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const scripts = path.join(tmp, 'plugins/cache/openai-codex/codex/1.0.0/scripts');
fs.mkdirSync(scripts, { recursive: true });
const companion = path.join(scripts, 'codex-companion.mjs');
const wrapper = path.join(__dirname, '../plugin/scripts/jev-codex-run.js');
const run = (source, flags = [], input = '', cwd = undefined) => {
  fs.writeFileSync(companion, source);
  return spawnSync(process.execPath, [wrapper, ...flags], {
    encoding: 'utf8', input, cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: tmp },
  });
};

test('success passes stdout and prints only the first thread line', () => {
  const result = run(`process.stdout.write('job-123\\n');
    process.stderr.write('progress\\n[codex] Thread ready (first).\\n[codex] Thread ready (second).\\n');`);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, 'job-123\n[codex] Thread ready (first).\n', '']);
});

test('success without a thread line hides all progress stderr', () => {
  const result = run("process.stderr.write('progress\\n');");
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
});

test('passes flags and shell-sensitive stdin unchanged to companion task', () => {
  const input = '"quoted" \'single\' $HOME `backticks`\nsecond line';
  const result = run(`if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['task', '--background', '--write'])) process.exit(9);
    process.stdin.pipe(process.stdout);`, ['--background', '--write'], input);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, input, '']);
});

for (const command of ['status', 'result']) {
  for (const status of [0, 7]) {
    test(`${command} passes args, stdin, stdout and unfiltered stderr with exit ${status}`, () => {
      const result = run(`process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\\n');
        process.stdin.pipe(process.stdout);
        process.stderr.write('progress\\n[codex] Thread ready (unchanged).\\n' + 'line\\n'.repeat(25));
        process.exitCode = ${status};`, [command, 'job-123'], 'stdin');
      assert.deepEqual([result.status, result.stdout, result.stderr], [status,
        `["${command}","job-123"]\nstdin`,
        'progress\n[codex] Thread ready (unchanged).\n' + 'line\n'.repeat(25)]);
    });
  }
}

test('failure prints the last 20 stderr lines and keeps exit status', () => {
  const result = run(`process.stdout.write('partial output');
    process.stderr.write(Array.from({length: 25}, (_, i) => 'line ' + (i + 1)).join('\\n') + '\\n');
    process.exitCode = 7;`);
  assert.equal(result.status, 7);
  assert.equal(result.stdout, 'partial output');
  assert.equal(result.stderr, Array.from({ length: 20 }, (_, i) => `line ${i + 6}\n`).join(''));
});

test('failure preserves a final stderr line without newline', () => {
  const result = run("process.stderr.write('fatal'); process.exitCode = 3;");
  assert.deepEqual([result.status, result.stderr], [3, 'fatal']);
});

test('early child exit preserves failure while stdin is still being piped', () => {
  const result = run("process.stderr.write('blocked\\n'); process.exit(7);", [], 'x'.repeat(1024 * 1024));
  assert.deepEqual([result.status, result.stderr], [7, 'blocked\n']);
});

test('child signal produces a non-zero status', () => {
  const result = run("process.kill(process.pid, 'SIGTERM');");
  assert.ok(result.status !== null && result.status !== 0);
});

test('missing companion reports an error and fails', () => {
  fs.rmSync(companion);
  const result = spawnSync(process.execPath, [wrapper], {
    encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: tmp },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /companion.*not found/i);
});

// A repository with one committed file left dirty, so the report must leave
// out changes made before the task.
function repo() {
  const dir = fs.mkdtempSync(path.join(tmp, 'repo-'));
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a dirty\n');
  return dir;
}
const edit = "import fs from 'fs'; fs.writeFileSync('b.txt', 'b changed\\n'); fs.writeFileSync('c.txt', 'new\\n');";

test('a foreground --write task reports only the files it changed, with their diff', () => {
  const result = run(edit, ['--write'], '', repo());
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^M b\.txt$/m);
  assert.match(result.stdout, /^\? c\.txt \(new, untracked\)$/m);
  assert.match(result.stdout, /^\+b changed$/m);
  assert.doesNotMatch(result.stdout, /a\.txt|a dirty/);
});

test('read-only, background and failed tasks print no change report', () => {
  for (const flags of [[], ['--write', '--background']]) {
    assert.doesNotMatch(run(edit, flags, '', repo()).stdout, /Jev: /);
  }
  assert.doesNotMatch(run(`${edit} process.exit(3);`, ['--write'], '', repo()).stdout, /Jev: /);
});

test('a --write task that changes nothing says so', () => {
  assert.match(run('', ['--write'], '', repo()).stdout, /Jev: the task changed no files\./);
});

test('outside a git repository the change report is skipped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-norepo-'));
  try {
    const result = run('', ['--write'], '', dir);
    assert.deepEqual([result.status, result.stdout], [0, '']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function fullRunner() {
  const home = fs.mkdtempSync(path.join(tmp, 'full-'));
  const data = path.join(home, 'mynameisjev');
  fs.mkdirSync(data);
  const access = (enabled) => fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ codexFullAccess: enabled }));
  access(true);
  const stub = path.join(home, 'plugins/cache/openai-codex/codex/1/scripts/codex-companion.mjs');
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, "console.log('companion', ...process.argv.slice(2));");
  fs.writeFileSync(path.join(home, 'codex'), `#!/usr/bin/env node
    const fs = require('fs');
    const args = process.argv.slice(2);
    const input = fs.readFileSync(0, 'utf8');
    fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR + '/call.json', JSON.stringify({ args, input }));
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-123' }));
    if (input === 'fail') { console.error('task failed'); process.exit(7); }
    if (input === 'edit') fs.writeFileSync('changed.txt', 'hello');
    fs.writeFileSync(args[args.indexOf('-o') + 1], 'final message');
    console.log(JSON.stringify({ type: 'turn.completed' }));
  `, { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'codex.cmd'), '@node "%~dp0codex" %*\r\n');
  const invoke = (flags, input = 'brief', cwd = home) => spawnSync(process.execPath, [wrapper, ...flags], {
    encoding: 'utf8', input, cwd, timeout: 10000,
    env: { ...process.env, CLAUDE_CONFIG_DIR: home, PATH: home + path.delimiter + process.env.PATH },
  });
  return { invoke, access, data, call: () => JSON.parse(fs.readFileSync(path.join(home, 'call.json'))) };
}

test('full writes send the brief on stdin, print the thread, final message and diff, and resume by repo', () => {
  const { invoke, call } = fullRunner();
  const dir = repo();
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub);
  const first = invoke(['--write', '--model', 'gpt-test', '--effort', 'high'], 'edit', dir);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^\[codex\] Thread ready \(thread-123\)\.\nfinal message\nJev: files[^]*\? changed\.txt/);
  const { args, input } = call();
  assert.equal(input, 'edit');
  assert.deepEqual(args, ['exec', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check',
    '-C', fs.realpathSync(dir), '--json', '-o', args[args.indexOf('-o') + 1], '-m', 'gpt-test',
    '-c', process.platform === 'win32' ? 'model_reasoning_effort=high' : 'model_reasoning_effort="high"']);
  for (const flag of ['--resume-last', '--resume']) {
    const next = invoke(['--write', flag], 'follow up', sub);
    assert.equal(next.status, 0, next.stderr);
    assert.deepEqual(call().args.slice(0, 4), ['exec', 'resume', 'thread-123', '--dangerously-bypass-approvals-and-sandbox']);
    assert.ok(!call().args.includes('-C'));
  }
  const missing = invoke(['--write', '--resume-last'], 'other repo', repo());
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No previous.*thread.*repository/);
  assert.equal(invoke(['--write', '--background', '--resume-last'], 'missing', repo()).status, 1);
  assert.equal(invoke(['--write', '--fresh'], 'new', dir).status, 0);
  assert.ok(!call().args.includes('resume'));
});

test('read-only tasks and companion jobs stay on companion, sandbox restores companion writes', () => {
  const { invoke, access } = fullRunner();
  assert.equal(invoke([]).stdout, 'companion task\n');
  for (const command of ['status', 'result']) {
    assert.equal(invoke([command, 'job-1']).stdout, `companion ${command} job-1\n`);
  }
  access(false);
  assert.equal(invoke(['--write']).stdout, 'companion task --write\n');
});

test('full write failure preserves the exit code and does not set a resume target', () => {
  const { invoke } = fullRunner();
  const result = invoke(['--write'], 'fail');
  assert.equal(result.status, 7);
  assert.match(result.stderr, /task failed/);
  assert.doesNotMatch(result.stdout, /final message|Jev:/);
  assert.equal(invoke(['--write', '--resume-last']).status, 1);
});

test('full background jobs save events, status and result, including failures', async () => {
  const { invoke, data, access } = fullRunner();
  const jobs = path.join(data, 'codex-full-jobs');
  const old = path.join(jobs, 'jevfull-00000000-0000-4000-8000-000000000000');
  fs.mkdirSync(old, { recursive: true });
  fs.utimesSync(old, 1, 1);
  for (const input of ['background', 'fail']) {
    const start = invoke(['--write', '--background'], input);
    assert.equal(start.status, 0, start.stderr);
    const id = start.stdout.match(/jevfull-[a-f0-9-]+/)?.[0];
    assert.ok(id, start.stdout);
    assert.match(start.stdout, /status .*jevfull-/);
    assert.match(start.stdout, /result .*jevfull-/);
    const deadline = Date.now() + 10000;
    let status;
    do {
      status = invoke(['status', id]).stdout;
      if (!status.includes('running')) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    assert.match(status, input === 'fail' ? /failed/ : /finished/);
    assert.match(fs.readFileSync(path.join(jobs, id, 'events.jsonl'), 'utf8'), /thread.started/);
    assert.equal(invoke(['--jev-full-job', id, '--write', '--background'], 'fail').status, 1);
    access(false);
    const result = invoke(['result', id]);
    if (input === 'fail') {
      assert.equal(result.status, 7);
      assert.match(result.stderr, /task failed/);
    } else assert.equal(result.stdout, 'final message\n');
    access(true);
  }
  assert.equal(fs.existsSync(old), false);
  assert.equal(invoke(['result', 'jevfull-../../other']).status, 1);
});

test('the full-access module refuses to run codex when full access is off, whoever calls it', () => {
  const { access, data } = fullRunner();
  access(false);
  const home = path.dirname(data);
  const script = `require(${JSON.stringify(path.join(__dirname, '../plugin/scripts/jev-codex-full.js'))})(process.argv.slice(1))` +
    '.then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });';
  for (const flags of [['--write'], ['--write', '--background']]) {
    const result = spawnSync(process.execPath, ['-e', script, '--', ...flags], {
      encoding: 'utf8', input: 'brief', cwd: home, timeout: 10000,
      env: { ...process.env, CLAUDE_CONFIG_DIR: home, PATH: home + path.delimiter + process.env.PATH },
    });
    assert.equal(result.status, 1, flags.join(' '));
    assert.match(result.stderr, /Full access is disabled/);
    assert.equal(fs.existsSync(path.join(home, 'call.json')), false, 'codex never ran');
    assert.equal(fs.existsSync(path.join(data, 'codex-full-jobs')), false, 'no job launched');
  }
});
