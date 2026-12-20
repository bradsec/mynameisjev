// Full-access writes use codex exec directly. The companion owns all sandboxed tasks.
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { createInterface } = require('readline');
const { parseArgs } = require('util');
const { once } = require('events');
const { spawnCli, isWindows } = require('./jev-exec');
const { TASK_EFFORTS, runCommand } = require('./jev-codex');
const st = require('./jev-state');

const jobs = path.join(st.dataDir, 'codex-full-jobs');
const jobId = /^jevfull-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const threadId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

function threadFile() {
  let root;
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trimEnd();
  } catch { root = process.cwd(); }
  const key = createHash('sha256').update(root).digest('hex');
  return st.dataFile(`codex-full-thread-${key}.json`);
}

function jobDir(id) {
  if (!jobId.test(id)) throw new Error('Invalid full-access job ID.');
  const dir = path.join(jobs, id);
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid full-access job directory.');
  return dir;
}

function showJob(command, id) {
  const dir = jobDir(id);
  const exit = st.readFileForUpdate(path.join(dir, 'exit.json'));
  const code = exit === null ? null : JSON.parse(exit).code;
  if (command === 'status' || code === null) {
    console.log(`${id}: ${code === null ? 'running' : code === 0 ? 'finished' : 'failed'}`);
    return 0;
  }
  if (code) console.error(fs.readFileSync(path.join(dir, 'stderr.log'), 'utf8').trim() || `${id} failed`);
  else printFinal(path.join(dir, 'final.txt'));
  return code;
}

async function launch(args) {
  fs.mkdirSync(jobs, { recursive: true, mode: 0o700 });
  const cutoff = Date.now() - 7 * 86400000;
  for (const name of fs.readdirSync(jobs)) {
    if (!jobId.test(name)) continue;
    try {
      const dir = jobDir(name);
      if (fs.statSync(dir).mtimeMs < cutoff) fs.rmSync(dir, { recursive: true });
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(`Could not prune ${name}: ${error.message}`);
    }
  }
  const id = 'jevfull-' + randomUUID();
  const dir = path.join(jobs, id);
  fs.mkdirSync(dir, { mode: 0o700 });
  const log = fs.openSync(path.join(dir, 'stderr.log'), 'w');
  try {
    const child = spawn(process.execPath, [process.argv[1], '--jev-full-job', id, ...args], {
      detached: true, windowsHide: true, stdio: ['pipe', 'ignore', log],
    });
    await once(child, 'spawn');
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE') console.error(error.message);
    });
    process.stdin.pipe(child.stdin);
    child.unref();
  } catch (error) {
    st.writeFileAtomic(path.join(dir, 'exit.json'), JSON.stringify({ code: 1 }));
    throw error;
  } finally { fs.closeSync(log); }
  console.log(`Started ${id}. Check with ${runCommand('status ' + id)} or ${runCommand('result ' + id)}`);
  return 0;
}

function printFinal(file) {
  const message = fs.readFileSync(file, 'utf8');
  process.stdout.write(message.endsWith('\n') ? message : message + '\n');
}

function resumeThread(flags, file) {
  if (!flags.resume && !flags['resume-last']) return null;
  if (flags.fresh) throw new Error('Choose either --resume/--resume-last or --fresh.');
  const id = JSON.parse(st.readFileForUpdate(file))?.thread;
  if (typeof id !== 'string' || !threadId.test(id)) throw new Error('No previous full-access thread for this repository.');
  return id;
}

async function execute(flags, dir, events, file, resume) {
  const args = resume ? ['exec', 'resume', resume] : ['exec'];
  args.push('--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check');
  if (!resume) args.push('-C', process.cwd());
  const final = path.join(dir, 'final.txt');
  args.push('--json', '-o', final);
  if (flags.model) args.push('-m', flags.model);
  // Windows .cmd shims reject quotes. Codex also accepts bare string values.
  if (flags.effort) args.push('-c', 'model_reasoning_effort=' + (isWindows ? flags.effort : JSON.stringify(flags.effort)));

  const child = spawnCli('codex', args, { windowsHide: true, stdio: ['inherit', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let thread, stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-16000); });
  async function readEvents() {
    for await (const line of createInterface({ input: child.stdout })) {
      if (events !== null) fs.writeSync(events, line + '\n');
      if (thread) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.type === 'thread.started' && typeof event.thread_id === 'string' && threadId.test(event.thread_id)) {
        thread = event.thread_id;
        if (events === null) console.log(`[codex] Thread ready (${thread}).`);
      }
    }
  }
  const [[code]] = await Promise.all([closed, readEvents()]);
  if (code !== 0) {
    console.error(stderr.trim() || 'Codex task failed.');
    return code ?? 1;
  }
  if (!thread) throw new Error('Codex returned no thread ID.');
  if (events === null) printFinal(final);
  else fs.accessSync(final, fs.constants.R_OK);
  st.writeFileAtomic(file, JSON.stringify({ thread }));
  return 0;
}

module.exports = async function run(args) {
  if (['status', 'result'].includes(args[0])) return showJob(args[0], args[1]);
  const { values: flags } = parseArgs({ args, options: {
    write: { type: 'boolean' }, background: { type: 'boolean' }, fresh: { type: 'boolean' },
    resume: { type: 'boolean' }, 'resume-last': { type: 'boolean' },
    model: { type: 'string' }, effort: { type: 'string' }, 'jev-full-job': { type: 'string' },
  } });
  if (!flags.write) throw new Error('Full access requires --write.');
  if (flags.model !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(flags.model)) throw new Error('Invalid model.');
  if (flags.effort !== undefined && !TASK_EFFORTS.includes(flags.effort)) throw new Error('Invalid effort.');
  const id = flags['jev-full-job'];
  // Checked for every launch path, not only by the caller that picked this
  // module. A background child checks inside the try below so its job still
  // records an exit code.
  const allowed = () => st.readState().codexFullAccess === true;
  if (!id && !allowed()) throw new Error('Full access is disabled.');
  const file = threadFile();
  if (!id && flags.background) {
    resumeThread(flags, file);
    return launch(args);
  }
  const dir = id ? jobDir(id) : fs.mkdtempSync(st.dataFile('codex-full-'));
  const events = id ? fs.openSync(path.join(dir, 'events.jsonl'), 'wx') : null;
  let code = 1;
  try {
    if (!allowed()) throw new Error('Full access is disabled.');
    code = await execute(flags, dir, events, file, resumeThread(flags, file));
    return code;
  } finally {
    if (id) {
      fs.closeSync(events);
      st.writeFileAtomic(path.join(dir, 'exit.json'), JSON.stringify({ code }));
    } else fs.rmSync(dir, { recursive: true, force: true });
  }
};
