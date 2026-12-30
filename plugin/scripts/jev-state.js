// jev-state — shared paths and the router's settings/stats file.
//
// Jev's own files live in ~/.claude/mynameisjev/ (under CLAUDE_CONFIG_DIR
// when set). Not the plugin data directory Claude Code offers: that path is
// named after plugin and marketplace, and commands Claude runs through Bash
// don't receive it. Uninstalling the plugin leaves this folder behind.

const fs = require('fs');
const path = require('path');
const os = require('os');

const PLUGIN_ID = 'mynameisjev@mynameisjev';
const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const dataDir = path.join(claudeDir, 'mynameisjev');
const statePath = path.join(dataDir, 'state.json');
const EFFORT_KEEP_MS = 2 * 24 * 60 * 60 * 1000;

// Path of a file in the data directory, creating the directory on first use.
function dataFile(name) {
  fs.mkdirSync(dataDir, { recursive: true });
  return path.join(dataDir, name);
}

// Hooks and the status line read these files while others write them, so a
// write goes to a temp file and is renamed into place: readers see the old
// file or the new one, never half of one. Windows refuses the rename while
// another process has the file open, usually for a moment: retry briefly.
function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EACCES' && e.code !== 'EBUSY') {
        try { fs.unlinkSync(tmp); } catch (e2) { /* already gone */ }
        throw e;
      }
      if (attempt < 4) { sleepMs(10 * (2 ** attempt)); continue; }
      try { fs.unlinkSync(tmp); } catch (e2) { /* already gone */ }
      throw e;
    }
  }
}

// Windows can briefly refuse to read a file just renamed into place (often
// antivirus). Reading that as "no data" would wipe other writers' entries,
// so retry briefly, then fail and let the caller skip its write.
function readFileForUpdate(file) {
  for (let attempt = 0; ; attempt++) {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (e) {
      if (e.code === 'ENOENT') return null;
      if ((e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY') && attempt < 4) {
        sleepMs(10 * (2 ** attempt));
        continue;
      }
      throw e;
    }
  }
}

// How long a best-effort shared write (session effort, prompt cache) waits
// for its lock. Windows CI held these locks for up to 207 ms; a waiter that
// gives up drops its write. Hooks time out after 5 s or more.
const SHARED_LOCK_WAIT_MS = 1000;

function shareEffort(session, level) {
  let file;
  try { file = dataFile('session-effort.json'); } catch (_) { return; }
  try { withLock(dataFile('session-effort.lock'), SHARED_LOCK_WAIT_MS, () => updateSharedEffort(file, session, level)); } catch (_) {}
}

function updateSharedEffort(file, session, level) {
  let all = {};
  const raw = readFileForUpdate(file);
  if (raw !== null) try { all = JSON.parse(raw); } catch (_) {}
  if (all[session] && all[session].level === level) return;
  const now = Date.now();
  for (const [id, value] of Object.entries(all)) {
    if (!value || !(now - value.at < EFFORT_KEEP_MS)) delete all[id];
  }
  all[session] = { level, at: now };
  try { writeFileAtomic(file, JSON.stringify(all)); } catch (_) {}
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function withLock(lockFile, waitMs, fn) {
  const deadline = Date.now() + waitMs;
  let locked = false;
  do {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.closeSync(fd);
      locked = true;
    } catch (e) {
      // Windows refuses to open a file another process is deleting, with
      // EPERM: the holder is releasing the lock, so wait like EEXIST.
      const releasing = e.code === 'EPERM' && process.platform === 'win32';
      if (e.code !== 'EEXIST' && !releasing) throw e;
      if (e.code === 'EEXIST') try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > 5000) fs.unlinkSync(lockFile);
      } catch (e2) { /* another writer removed it */ }
      if (!locked && Date.now() < deadline) sleepMs(10);
    }
  } while (!locked && Date.now() < deadline);
  if (!locked) return { ok: false, value: undefined };
  try { return { ok: true, value: fn() }; }
  finally {
    // Windows keeps a deleted file's name taken while another process (often
    // antivirus) has it open: up to 741 ms on CI. Renaming it away first
    // frees the lock name at once; the renamed file goes when that closes.
    let release = lockFile;
    try {
      const away = `${lockFile}.${process.pid}.${Date.now()}.released`;
      fs.renameSync(lockFile, away);
      release = away;
    } catch (e) { /* removed as stale, or rename refused: delete in place */ }
    try { fs.unlinkSync(release); } catch (e) { /* another writer removed it */ }
  }
}

// Everything beyond sizing and routing is opt-in: several features change
// files outside Jev (Codex's AGENTS.md, plugin installs, Codex threads).
const DEFAULT_STATE = {
  enabled: false,
  stats: {
    tiny: 0, everyday: 0, large: 0, hardest: 0, unsure: 0, skipped: 0, failed: 0,
    shift: 0, suppressed: 0, codex: 0, transfers: 0,
    // Claude helper notes given, "+" overrides used, and hand-offs that ran
    // (counted by jev-usage-watch.js) per target.
    helper: 0, forced: 0, helperRuns: 0, codexRuns: 0,
    // Turns that ended because Claude hit its usage limit (jev-stop-failure.js).
    limitHits: 0,
    // Subagent calls whose model jev-agent-model.js set.
    enforced: 0,
    // Claude file edits jev-codex-steps.js denied while routed to Codex.
    editsBlocked: 0,
    // Codex results back for Claude's review, how many Claude then fixed
    // itself and how many it sent back as a new Codex task (jev-usage-watch.js).
    codexReturns: 0,
    reviewFixes: 0,
    reviewSendBacks: 0,
    // Completeness checks run and stops they blocked (jev-check.js).
    // checkScope: blocks that flagged edits beyond the request.
    checks: 0, checkBlocks: 0, checkScope: 0,
    // Jev calls Claude made through the jev-tiebreak skill.
    tiebreaks: 0,
    // /effort suggestions shown (jev-router.js effortStreak).
    effortNotices: 0,
  },
  // Token use of mynameisjev:* subagents per model, from their transcripts
  // (jev-subagent-stop.js): { haiku: { runs, input, cacheWrite, cacheRead, output } }.
  helperTokens: {},
  // The review counters above per Codex model (jev-usage-watch.js):
  // { 'gpt-6-luna': { returns, fixes, sendBacks } }.
  codexOutcomes: {},
  // Total Jev cost in USD, and per feature (addCost): { sizing: { calls, cost } }.
  cost: 0,
  costs: {},
  lastSilent: null,
  // Outcome of the most recent Jev API call, shown by the status line:
  // { at, ok, error? }.
  lastCall: null,
  // Previous prompt of the current session, for topic-shift detection.
  lastPrompt: null,
  // Session and path of the last unusable project config announced.
  projectNotice: null,
  // Messages in a row sized off the session's model (jev-router modelStreak).
  modelStreak: null,
  // Messages in a row scored off the session's effort (jev-router effortStreak).
  effortStreak: null,
  // Block the first message after the prompt cache went cold on a large
  // context (`/mynameisjev:coldguard on`), once per expiry. Older state uses coldGuardKey;
  // new blocks use sessions[session].coldGuardKey so sessions do not reblock each other.
  coldGuard: false,
  coldGuardKey: null,
  // Check at each stop that the reply covers every part of the request,
  // and continue once if not (`/mynameisjev:check on`, jev-check.js).
  completeCheck: false,
  // Let Claude ask Jev at a fork mid-task (`/mynameisjev:tiebreak on`,
  // jev-tiebreak.js); tiebreakTurn counts calls in the current turn,
  // promptAt (set by the router on every prompt) marks the turn.
  tiebreak: false,
  tiebreakTurn: null,
  promptAt: null,
  // Where each session's latest message went (putRoute, routeFor), newest
  // MAX_ROUTE_SESSIONS kept; route is the latest of them, for readers with no
  // session.
  route: null,
  routes: {},
  // Set the model of general-purpose subagents to the Claude helper Jev
  // suggested for the message (`/mynameisjev:enforce on`).
  enforce: false,
  // Last Claude usage notice shown, so each threshold crossing shows once.
  limitNotice: null,
  // Per-tier Codex model overrides (`/mynameisjev:codex set`).
  codexTiers: {},
  codexFullAccess: false,
  codexLimits: {},
  // Each tier's Codex model as last picked from Codex's model list, so a
  // change is announced once (jev-router.js modelChangeNotice).
  codexModelsSeen: null,
  // 'codex' routes work to Codex first at any Claude usage
  // (`/mynameisjev:prefer --default`); a session's own choice wins (sessions).
  prefer: 'claude',
  // Claude reviews Codex's work and makes small fixes itself
  // (`/mynameisjev:review --default`); a session's own choice wins.
  review: true,
  // Per-session settings from `/mynameisjev:prefer` and `/mynameisjev:review`:
  // { <session>: { at, prefer?, review?, guided?, coldGuardKey? } }, newest MAX_ROUTE_SESSIONS
  // kept; guided is set by the router (guidedFor).
  sessions: {},
  // Sessions /clear just ended, for jev-session.js to carry their settings
  // to the new ones: { <from>: { cwd, at } }.
  clearCarry: {},
  // Copy the session into Codex from 90% Claude usage (`/mynameisjev:transfer on`).
  autoTransfer: false,
  lastTransfer: null,
  // null off, 'auto', or a skill id; mirrored into Codex's AGENTS.md by /mynameisjev:sync.
  outputStyle: null,
  // Generate ~/.codex/AGENTS.md from CLAUDE.md, set up RTK and report
  // plugin counterparts (`/mynameisjev:sync on`).
  sync: false,
  setupNoticeSession: null,
  // Daily update check (`/mynameisjev:update on`).
  updates: false,
  updatesNoticeAt: null,
  statusLineCurrency: 'AUD',
  // statusLine setting replaced by `/mynameisjev:statusline install`.
  previousStatusLine: null,
  // 'wrap': the status line records Jev's data but prints previousStatusLine's
  // output (`/mynameisjev:statusline wrap`); 'full' or null: Jev's own.
  statusLineMode: null,
  // Wrap mode also prints the JEV segment (`/mynameisjev:statusline wrap --with-jev`).
  statusLineJev: false,
};

// Settings files written by earlier, non-plugin versions of Jev.
const LEGACY_STATE = path.join(claudeDir, '.jev-router-state.json');

// The state as read, kept on the object for writeState's merge. A symbol, so
// JSON.stringify and object spreads leave it out.
const BASE = Symbol('jev-state-base');
const clone = (v) => JSON.parse(JSON.stringify(v));

function normalize(parsed) {
  // Migrate the pre-0.3.20 setting.
  if (parsed.outputStyle === undefined && parsed.caveman === true) parsed.outputStyle = 'auto';
  return {
    ...DEFAULT_STATE,
    ...parsed,
    stats: { ...DEFAULT_STATE.stats, ...(parsed.stats || {}) },
    codexTiers: { ...(parsed.codexTiers || {}) },
    codexLimits: Object.fromEntries(Object.entries(parsed.codexLimits || {}).filter(([, at]) => Date.now() - Date.parse(at) < 7 * 86400000)),
    helperTokens: { ...(parsed.helperTokens || {}) },
    codexOutcomes: { ...(parsed.codexOutcomes || {}) },
    costs: { ...(parsed.costs || {}) },
    routes: { ...(parsed.routes || {}) },
    sessions: { ...(parsed.sessions || {}) },
    // Pre-0.3.22 state held one { from, cwd, at }; its entries are not maps.
    clearCarry: Object.fromEntries(Object.entries(parsed.clearCarry || {}).filter(([, v]) => isPlainObject(v))),
  };
}

function readState() {
  const state = readStateFile();
  Object.defineProperty(state, BASE, { value: clone(state), writable: true });
  return state;
}

function readStateFile() {
  let raw = null;
  try {
    raw = fs.readFileSync(statePath, 'utf8');
  } catch (e) {
    try { raw = fs.readFileSync(LEGACY_STATE, 'utf8'); } catch (e2) { /* fresh install */ }
  }
  try {
    return normalize(raw ? JSON.parse(raw) : {});
  } catch (e) {
    return normalize({});
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// Maps (stats, costs, routes, ...) hold only numbers and objects.
const isMap = (v) => isPlainObject(v) && Object.values(v).every((x) => typeof x === 'number' || isPlainObject(x));

// Top-level keys whose numbers are running totals. Any other number (a time,
// a rank, a recomputed total) is a value: adding two writers' differences to
// it stores a number neither of them wrote.
const COUNTERS = new Set(['stats', 'cost', 'costs', 'helperTokens', 'codexOutcomes', 'tiebreakTurn']);

// Maps whose entries are records that several hooks add fields or counts to
// (sessions[id], costs[feature], helperTokens[family], codexOutcomes[model]). An entry two hooks
// both create is merged as additions to an empty one. Entries of other maps
// (routes, codexTiers, clearCarry) are written whole, so the later one stands.
const SHARED_RECORDS = new Set(['sessions', 'costs', 'helperTokens', 'codexOutcomes']);

// A hand-off ledger task's identity (jev-handoff-ledger.js register): its
// Codex job, else the transcript offset of its tool call. Null when it has
// neither; such tasks are told apart by content only.
const taskKey = (task) => (!isPlainObject(task) ? null : task.jobId ? `job:${task.jobId}` : Number.isFinite(task.start) ? `start:${task.start}` : null);

// Three-way merge of one session's ledger tasks: tasks this process added are
// appended to the disk's, tasks it removed are removed there, and a task it
// changed is merged field by field. Overwriting the list would drop the tasks
// another hook registered meanwhile.
function mergeTasks(base, ours, disk, path) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const find = (list, task) => {
    const key = taskKey(task);
    return list.findIndex((t) => (key ? taskKey(t) === key : !taskKey(t) && same(t, task)));
  };
  const out = [...disk];
  const baseLeft = [...base];
  const added = [];
  for (const task of ours) {
    const b = find(baseLeft, task);
    const before = b < 0 ? undefined : baseLeft.splice(b, 1)[0];
    // A task with no identity that base lacks is new, even when the disk
    // holds one with the same content: that one is another hook's.
    const d = taskKey(task) ? find(out, task) : -1;
    if (d >= 0) out[d] = merge(before, task, out[d], path);
    // Not on disk: new here, or changed here while another hook dropped it.
    else if (before === undefined || !same(before, task)) added.push(task);
  }
  // What is left of base is what this process removed.
  for (const task of baseLeft) {
    const d = find(out, task);
    if (d >= 0) out.splice(d, 1);
  }
  return [...out, ...added];
}

// One session's tiebreak count, { turn, count } (jev-tiebreak.js). A count
// belongs to its turn: this process's difference is added to the disk's only
// when both are on the same turn, and it is measured from zero when the
// state read held another turn or no entry. On different turns the later
// write stands.
function mergeTurn(base, ours, disk) {
  if (!isPlainObject(disk) || disk.turn !== ours.turn || typeof disk.count !== 'number') return ours;
  const from = isPlainObject(base) && base.turn === ours.turn && typeof base.count === 'number' ? base.count : 0;
  return { ...disk, ...ours, count: disk.count + (ours.count - from) };
}

// Three-way merge of this process's changes (ours vs base, the state it read)
// onto what is on disk now, which another hook may have written meanwhile.
// Values this process left alone keep the disk's; changed counters add their
// difference; maps merge per key; ledger tasks merge per task; other changes
// overwrite. path is the keys from the state's root to the value.
function merge(base, ours, disk, path = []) {
  if (JSON.stringify(ours) === JSON.stringify(base)) return disk;
  if (typeof ours === 'number' && typeof disk === 'number') {
    if (typeof base === 'number') return COUNTERS.has(path[0]) ? disk + (ours - base) : ours;
    // A counter two hooks both started: each counted up from nothing.
    if (base === undefined && COUNTERS.has(path[0])) return disk + ours;
  }
  if (path[0] === 'handoffLedger') {
    if (path.length === 3 && path[2] === 'tasks' && Array.isArray(ours) && Array.isArray(disk)) return mergeTasks(Array.isArray(base) ? base : [], ours, disk, path);
    // The ledger or a session in it that two hooks both created: merge them
    // as additions to an empty one.
    if (path.length <= 2 && base == null) base = {};
  }
  if (path.length === 2 && SHARED_RECORDS.has(path[0]) && base === undefined) base = {};
  if (path[0] === 'tiebreakTurn') {
    if (path.length === 2 && isPlainObject(ours) && typeof ours.count === 'number') return mergeTurn(base, ours, disk);
    // No map yet in the state read: sessions that start one at the same
    // time each add their entry.
    if (path.length === 1 && base == null) base = {};
  }
  if ((path.length === 0 || (isMap(ours) && isMap(disk)) || (isPlainObject(base) && isPlainObject(disk))) && isPlainObject(ours) && isPlainObject(base) && isPlainObject(disk)) {
    const out = {};
    for (const k of new Set([...Object.keys(disk), ...Object.keys(ours)])) {
      // A key this process deleted stays deleted.
      if (!(k in ours) && k in base) continue;
      const v = merge(base[k], ours[k], disk[k], [...path, k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return ours;
}

// Make target equal to src, reusing target's nested objects so references a
// caller holds (state.stats) stay live.
function assignInPlace(target, src) {
  for (const k of Object.keys(target)) if (!(k in src)) delete target[k];
  for (const [k, v] of Object.entries(src)) {
    if (isPlainObject(v) && isPlainObject(target[k])) assignInPlace(target[k], v);
    else target[k] = v;
  }
}

// A state from readState is merged with the file's current contents (see
// merge) and then updated to the result, so writing it again later counts
// only what changed since. A state built by hand is written as given.
function writeState(state, { waitMs = 500 } = {}) {
  const file = dataFile('state.json');
  const lock = dataFile('state.lock');
  const result = withLock(lock, waitMs, () => {
    let out = state;
    if (state[BASE] && fs.existsSync(file)) {
      let raw;
      try { raw = readFileForUpdate(file); } catch (_) { return false; }
      let current;
      try { current = raw === null ? readStateFile() : normalize(JSON.parse(raw)); }
      catch (_) { current = normalize({}); }
      out = merge(state[BASE], clone(state), current);
      assignInPlace(state, out);
    }
    writeFileAtomic(file, JSON.stringify(out, null, 2));
    if (state[BASE]) state[BASE] = clone(out);
  });
  return result.ok && result.value !== false;
}

// Route bookkeeping. Sessions run side by side, so each keeps its own route;
// a single shared one let one session's prompt lift another's enforcement.
const MAX_ROUTE_SESSIONS = 20;

function putRoute(state, route) {
  state.route = route;
  if (!route.session) return;
  const routes = { ...(state.routes || {}), [route.session]: route };
  state.routes = Object.fromEntries(Object.entries(routes)
    .sort((a, b) => String(b[1].at).localeCompare(String(a[1].at)))
    .slice(0, MAX_ROUTE_SESSIONS));
}

// The session's route, or the latest one when no session is given; null
// when the session has none. Falls back to state.route for state written
// before per-session routes.
function routeFor(state, session) {
  if (!state) return null;
  if (!session) return state.route || null;
  const own = state.routes && state.routes[session];
  if (own) return own;
  return state.route && state.route.session === session ? state.route : null;
}

// Per-session settings: 'prefer', 'review', 'guided' or 'helperGuided'.
function putSessionSetting(state, session, key, value) {
  const own = { ...((state.sessions || {})[session] || {}), [key]: value, at: new Date().toISOString() };
  const sessions = { ...(state.sessions || {}), [session]: own };
  state.sessions = Object.fromEntries(Object.entries(sessions)
    .sort((a, b) => String(b[1].at).localeCompare(String(a[1].at)))
    .slice(0, MAX_ROUTE_SESSIONS));
}

const sessionSetting = (state, session, key) => (session && state.sessions && state.sessions[session] || {})[key];

// 'codex' or 'claude' for the session: its own choice, then the project's
// .claude/mynameisjev.json, then the default.
function preferFor(state, session, project) {
  return sessionSetting(state, session, 'prefer') || (project && project.prefer) || state.prefer;
}

// Whether the session already got the full Codex brief and review text for
// these review and access settings since it started or last compacted.
const guideKey = (state, review) => (review ? 'review' : 'plain') + (state.codexFullAccess === true ? '-full' : '');
const guidedFor = (state, session, review) => !!session && sessionSetting(state, session, 'guided') === guideKey(state, review);

function markGuided(state, session, review) {
  if (session && !guidedFor(state, session, review)) putSessionSetting(state, session, 'guided', guideKey(state, review));
}

// Whether the session already got the helper brief rules since it started or
// last compacted (jev-router.js helperBrief).
const helperGuidedFor = (state, session) => !!session && sessionSetting(state, session, 'helperGuided') === true;

function markHelperGuided(state, session) {
  if (session && !helperGuidedFor(state, session)) putSessionSetting(state, session, 'helperGuided', true);
}

// Counts one Codex review outcome ('returns', 'fixes' or 'sendBacks') for
// the model of the task it belongs to.
function addCodexOutcome(state, model, kind) {
  const key = model || 'default';
  const own = { returns: 0, fixes: 0, sendBacks: 0, ...(state.codexOutcomes[key] || {}) };
  own[kind] += 1;
  state.codexOutcomes = { ...state.codexOutcomes, [key]: own };
}

function reviewFor(state, session) {
  const own = sessionSetting(state, session, 'review');
  return typeof own === 'boolean' ? own : state.review !== false;
}

// Per-project overrides in <project>/.claude/mynameisjev.json:
//   { "router": false }     never send this project's messages to Jev
//   { "prefer": "codex" }   or "claude": overrides the /mynameisjev:prefer
//                           default here; a session's own choice still wins
// Returns null when the file is absent, else { path, router, prefer, error }.
// A file that can't be read or parsed sets `error` and router: false, so a
// broken router opt-out fails closed instead of sending text.
const PROJECT_CONFIG = path.join('.claude', 'mynameisjev.json');

function readProjectConfig(dir) {
  if (!dir) return null;
  const file = path.join(dir, PROJECT_CONFIG);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    return { path: file, router: false, prefer: null, error: e.message };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { path: file, router: false, prefer: null, error: `invalid JSON: ${e.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { path: file, router: false, prefer: null, error: 'expected a JSON object' };
  }
  const problems = [];
  if (parsed.router !== undefined && typeof parsed.router !== 'boolean') problems.push('"router" must be true or false');
  if (parsed.prefer !== undefined && parsed.prefer !== 'codex' && parsed.prefer !== 'claude') problems.push('"prefer" must be "codex" or "claude"');
  if (problems.length > 0) return { path: file, router: false, prefer: null, error: problems.join('; ') };
  return { path: file, router: parsed.router !== false, prefer: parsed.prefer || null, error: null };
}

// Claude model families, cheapest first. The one list every hook reads: the
// router ranks by this order, the usage watch and the subagent-stop hook
// match model ids against it, and jev-agent-model.js takes its subset.
const MODEL_FAMILIES = ['haiku', 'sonnet', 'opus', 'fable'];

// Subagent types that run on the session's model unless given one.
const GENERAL_TYPES = new Set([undefined, null, '', 'general-purpose', 'claude']);

// Tier -> the plugin's pinned helper agent (agents/*.md, namespaced by the
// plugin as mynameisjev:<name>), its model and its reasoning effort. Large
// and hardest share a model and differ in effort.
const TIER_INFO = {
  tiny: { agent: 'mynameisjev:tiny', model: 'haiku', effort: 'medium' },
  everyday: { agent: 'mynameisjev:everyday', model: 'sonnet', effort: 'medium' },
  large: { agent: 'mynameisjev:large', model: 'opus', effort: 'high' },
  hardest: { agent: 'mynameisjev:hardest', model: 'opus', effort: 'xhigh' },
};

// Re-cache size from which the cold-cache guard blocks a message (router)
// and the status line shows it armed.
const COLD_GUARD_TOKENS = 100000;

// The project directory a hook or command runs for.
// Counts one Jev call for a feature (sizing, check, decide, compare,
// tiebreak) and adds its cost to the feature and to the total.
function addCost(state, feature, amount) {
  const cost = Number.isFinite(amount) ? amount : 0;
  const prev = state.costs[feature] || { calls: 0, cost: 0 };
  state.costs[feature] = { calls: prev.calls + 1, cost: prev.cost + cost };
  state.cost += cost;
}

function projectDir(fallback) {
  return process.env.CLAUDE_PROJECT_DIR || fallback || null;
}

module.exports = {
  PLUGIN_ID, claudeDir, codexHome, dataDir, dataFile, writeFileAtomic, readFileForUpdate, withLock, SHARED_LOCK_WAIT_MS, shareEffort, DEFAULT_STATE, readState, writeState,
  putRoute, routeFor, putSessionSetting, preferFor, reviewFor, guidedFor, markGuided, helperGuidedFor, markHelperGuided, addCodexOutcome,
  PROJECT_CONFIG, readProjectConfig, projectDir, COLD_GUARD_TOKENS, addCost,
  MODEL_FAMILIES, GENERAL_TYPES, TIER_INFO,
};
