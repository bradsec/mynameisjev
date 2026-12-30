#!/usr/bin/env node
// Claude Code Statusline - Enhanced Edition
// Shows pretty bars for: context usage, session (5h) usage, weekly (7d) usage,
// plus the Jev router state (on/off, OpenRouter access)
// Line 2: git status + token counts
// Line 3: Codex plan usage, while the codex plugin is enabled
//
// Wrap mode (`/mynameisjev:statusline wrap`) records the same data for the
// Jev router but prints the user's own status line instead of this one.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

// ── Visual helpers ────────────────────────────────────────────────────────────

// ANSI helpers — reset is explicit so colors never bleed across segments.
// NO_COLOR (https://no-color.org): any non-empty value turns colors off.
const R = '\x1b[0m';
const NO_COLOR = !!process.env.NO_COLOR;

function color(ansi, text) { return NO_COLOR ? String(text) : `${ansi}${text}${R}`; }

// Named palette — every color defined once, used by name throughout
function bold(t)       { return color('\x1b[1m',           t); }
function white(t)      { return color('\x1b[97m',          t); }   // bright white — primary info
function softBlue(t)   { return color('\x1b[38;5;111m',    t); }   // #87afff — model name
function cyan(t)       { return color('\x1b[38;5;87m',     t); }   // bright cyan — metric labels
function green(t)      { return color('\x1b[38;5;120m',    t); }   // soft green — healthy
function amber(t)      { return color('\x1b[38;5;214m',    t); }   // orange-amber — moderate
function orange(t)     { return color('\x1b[38;5;208m',    t); }   // deep orange — elevated
function red(t)        { return color('\x1b[38;5;203m',    t); }   // soft red — high
function critical(t)   { return color('\x1b[1;38;5;196m',  t); }   // bold bright red — critical (no blink: distracting, not supported everywhere)
function mutedGray(t)  { return color('\x1b[38;5;244m',    t); }   // separator / secondary

// Color ramp for usage bars — green → amber → orange → red → bold red
function usageColor(pct, text) {
  if (pct <  50) return green(text);
  if (pct <  65) return amber(text);
  if (pct <  80) return orange(text);
  if (pct <  92) return red(text);
  return critical(text);
}

// Build a labelled metric block with distinct label styling:
//   LABEL ████░░░░  nn%
//
// - Label: bright cyan, bold — immediately identifiable
// - Filled bar + percentage: usage-colored — state at a glance
// - Empty bar: muted gray — low visual weight
function metricBar(label, pct, segments) {
  if (!Number.isFinite(pct)) return '';
  pct = Math.max(0, Math.min(100, pct));
  const filled = Math.round((pct / 100) * segments);
  const empty  = segments - filled;
  const filledBar = usageColor(pct, '█'.repeat(filled));
  const emptyBar  = mutedGray('░'.repeat(empty));
  const pctStr    = bold(usageColor(pct, String(Math.round(pct)) + '%'));
  if (segments <= 0) return `${cyan(bold(label))} ${pctStr}`;
  return `${cyan(bold(label))} ${filledBar}${emptyBar} ${pctStr}`;
}

// Cache hit-rate bar: like metricBar but the color ramp is inverted because a
// HIGH hit rate is healthy (cheap, fast) while a low one is not. Coloring by
// (100 - pct) reuses the usageColor ramp so 90% hit reads green, 10% reads red.
function cacheBar(label, pct, segments) {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled  = Math.round((clamped / 100) * segments);
  const empty   = segments - filled;
  const inv      = 100 - clamped;
  const filledBar = usageColor(inv, '█'.repeat(filled));
  const emptyBar  = mutedGray('░'.repeat(empty));
  const pctStr    = bold(usageColor(inv, String(Math.round(clamped)) + '%'));
  if (segments <= 0) return `${cyan(bold(label))} ${pctStr}`;
  return `${cyan(bold(label))} ${filledBar}${emptyBar} ${pctStr}`;
}

// Per-turn cache hit rate: fraction of input tokens served from the prompt
// cache for the last API call. Denominator is all input tokens (fresh + cache
// read + cache write). This is a fallback; it reflects one turn, not the
// session. Returns null when the fields are absent or no input yet.
function turnCacheHitRate(currentUsage) {
  if (!currentUsage || currentUsage.cache_read_input_tokens == null) return null;
  const fresh = currentUsage.input_tokens ?? 0;
  const read  = currentUsage.cache_read_input_tokens ?? 0;
  const write = currentUsage.cache_creation_input_tokens ?? 0;
  if (![fresh, read, write].every(n => Number.isFinite(n) && n >= 0)) return null;
  const total = fresh + read + write;
  if (!Number.isFinite(total) || total <= 0) return null;
  return (read / total) * 100;
}

// Session cache hit rate. Claude Code v2.1.251+ sends a `prompt_cache` object
// whose `hit_ratio` (0..1) is cache-read tokens over all input tokens for the
// whole main conversation. Prefer it; fall back to the per-turn estimate on
// older clients or before the first response.
function cacheHitRate(data) {
  const ratio = data.prompt_cache?.hit_ratio;
  if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) return ratio * 100;
  return turnCacheHitRate(data.context_window?.current_usage);
}

// " ↺ HH:MM" (or " ↺ Day HH:MM") for a reset time in epoch seconds, or ''
// when the value is missing or implausible.
// short (narrow layout): " ↺20:30", or " ↺Sat" with withDay.
function resetSuffix(epochSec, withDay, short = false) {
  if (!Number.isFinite(epochSec) || Math.abs(epochSec) > 8.64e12) return '';
  const d = new Date(epochSec * 1000);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const dayName = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
  if (short) return mutedGray(` ↺${withDay ? dayName : hm}`);
  return mutedGray(` ↺ ${withDay ? `${dayName} ` : ''}${hm}`);
}

// Hooks never receive prompt_cache, so share when each session's cache goes
// cold and what re-caching would cost with the Jev router's cold-cache guard
// (jev-router.js). Keyed by session; a reply with no cache tokens has a null
// expires_at, so the last known expiry is kept. Written only on change.
const PROMPT_CACHE_KEEP_MS = 2 * 24 * 60 * 60 * 1000;

function sharePromptCache(session, pc) {
  const st = require('./jev-state');
  let file;
  try { file = st.dataFile('prompt-cache.json'); } catch (_) { return; }
  try { st.withLock(st.dataFile('prompt-cache.lock'), st.SHARED_LOCK_WAIT_MS, () => updateSharedPromptCache(file, session, pc)); } catch (_) {}
}

function updateSharedPromptCache(file, session, pc) {
  let all = {};
  const raw = require('./jev-state').readFileForUpdate(file);
  if (raw !== null) try { all = JSON.parse(raw); } catch (_) {}
  const prev = all[session] || {};
  const next = {
    expires_at: Number.isFinite(pc.expires_at) ? pc.expires_at : (prev.expires_at ?? null),
    ttl: pc.ttl || prev.ttl || null,
    // null right after a compaction, until the next reply: the old size no
    // longer applies, so don't keep it.
    recache: Number.isFinite(pc.recache_tokens_if_cold) ? pc.recache_tokens_if_cold : null,
  };
  if (JSON.stringify([prev.expires_at, prev.ttl, prev.recache]) === JSON.stringify([next.expires_at, next.ttl, next.recache])) return;
  const now = Date.now();
  for (const [id, v] of Object.entries(all)) {
    if (!v || !(now - v.at < PROMPT_CACHE_KEEP_MS)) delete all[id];
  }
  all[session] = { ...next, at: now };
  try { require('./jev-state').writeFileAtomic(file, JSON.stringify(all)); } catch (_) {}
}

// Hooks never receive rate_limits, so share them with the Jev router
// (jev-router.js) through a file, with a history of 5h samples for the pace
// (jev-pace.js). Written only when the numbers change, since the status line
// re-runs on every update. Returns what the file now holds.
function shareLimits(fiveHour, sevenDay) {
  const pick = w => (Number.isFinite(w?.used_percentage)
    ? { used_percentage: w.used_percentage, resets_at: w.resets_at ?? null }
    : null);
  const limits = { five_hour: pick(fiveHour), seven_day: pick(sevenDay) };
  const limitsPath = require('./jev-state').dataFile('claude-limits.json');
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(limitsPath, 'utf8')); } catch (_) {}
  const unchanged = prev &&
    JSON.stringify([prev.five_hour, prev.seven_day]) === JSON.stringify([limits.five_hour, limits.seven_day]);
  if (unchanged) return prev;
  const now = Date.now();
  const history = limits.five_hour && Number.isFinite(limits.five_hour.resets_at)
    ? require('./jev-pace').recordSample(prev?.history, limits.five_hour, now)
    : [];
  const saved = { at: now, ...limits, history };
  try { require('./jev-state').writeFileAtomic(limitsPath, JSON.stringify(saved)); } catch (_) {}
  return saved;
}

// Everything the Jev router needs from the status line payload. Runs in both
// modes, before rendering, so a slow render can't lose it. Returns the saved
// limits (for the pace shown next to the 5H bar), or null.
function recordForJev(data) {
  let limits = null;
  try {
    const fiveHour = data.rate_limits?.five_hour;
    const sevenDay = data.rate_limits?.seven_day;
    if (fiveHour || sevenDay) limits = shareLimits(fiveHour, sevenDay);
    if (data.session_id && data.prompt_cache?.caching_observed) sharePromptCache(data.session_id, data.prompt_cache);
    if (data.session_id && typeof data.effort?.level === 'string') require('./jev-state').shareEffort(data.session_id, data.effort.level);
  } catch (_) {
    // Never break the status line over the shared files.
  }
  return limits;
}

// The cold-cache guard will block the next message (jev-router.js coldCache):
// on, this cold spell not blocked yet, and a re-cache big enough to guard.
function coldGuardArmed(state, session, pc) {
  if (!state?.enabled || !state.coldGuard || !session) return false;
  const { COLD_GUARD_TOKENS } = require('./jev-state');
  // A reply with no cache tokens has a null expires_at; the shared file keeps
  // the last known one, which is the expiry the guard keys on.
  let expires = pc.expires_at;
  if (!Number.isFinite(expires)) {
    try {
      expires = JSON.parse(fs.readFileSync(require('./jev-state').dataFile('prompt-cache.json'), 'utf8'))[session]?.expires_at;
    } catch (_) {
      return false;
    }
  }
  return Number.isFinite(expires) && Number.isFinite(pc.recache_tokens_if_cold) &&
    pc.recache_tokens_if_cold >= COLD_GUARD_TOKENS &&
    state.sessions?.[session]?.coldGuardKey !== `${session}:${expires}` && state.coldGuardKey !== `${session}:${expires}`;
}

// ── Wrap mode ─────────────────────────────────────────────────────────────────
// In wrap mode the user's previous status line command renders instead of
// this one: it gets the same JSON on stdin and its output is printed as is,
// followed by the JEV segment on its own line when statusLineJev is set.
// Claude Code runs status line commands through a shell, so this does too,
// and through the same one: a command written for one shell can fail under
// another. Returns true when it handled the output.
const WRAPPED_TIMEOUT_MS = 5000;

// Every Windows shell below is started by absolute path. Windows looks for a
// bare or relative executable name in the current directory before PATH, and
// the status line runs in the project directory, so a file planted in a
// project could otherwise run on every refresh.
function absoluteFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  try { return fs.statSync(file).isFile(); } catch (_) { return false; }
}

// Full path of a program on PATH that can start without a shell, or null.
// findOnPath skips relative and empty PATH entries; on Windows it can also
// return a .cmd or .bat shim, which only a shell can start.
function programOnPath(name) {
  const file = require('./jev-exec').findOnPath(name);
  return file && (process.platform !== 'win32' || /\.(exe|com)$/i.test(file)) ? file : null;
}

// Git Bash's bash.exe on Windows, or null. CLAUDE_CODE_GIT_BASH_PATH counts
// only when it names an existing bash or sh, as in Claude Code. A bare
// bash.exe on PATH is not trusted: System32 has one that starts WSL.
function gitBash() {
  const set = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (set && /^(bash|sh)(\.exe)?$/i.test(path.basename(set)) && absoluteFile(set)) return set;
  const candidates = [];
  // git.exe sits in Git\cmd, Git\bin or Git\mingw64\bin.
  const git = programOnPath('git');
  if (git) candidates.push(path.join(path.dirname(git), '..', 'bin', 'bash.exe'), path.join(path.dirname(git), '..', '..', 'bin', 'bash.exe'));
  for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
    if (root) candidates.push(path.join(root, 'Git', 'bin', 'bash.exe'));
  }
  return candidates.find(absoluteFile) || null;
}

// How to start the wrapped command: { file, args, shell }, or null when
// Windows has no shell to run it. On Windows Claude Code uses Git Bash when it
// is installed and PowerShell otherwise (PowerShell 7 before 5.1), never
// cmd.exe, which is what `shell: true` means there.
function wrappedInvocation(command) {
  if (process.platform !== 'win32') return { file: command, args: [], shell: true };
  const bash = gitBash();
  if (bash) return { file: bash, args: ['-c', command], shell: false };
  const root = process.env.SystemRoot;
  const powershell = programOnPath('pwsh') ||
    [root && path.isAbsolute(root) ? root : 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'].join(path.sep);
  if (!absoluteFile(powershell)) return null;
  return { file: powershell, args: ['-NoProfile', '-NonInteractive', '-Command', command], shell: false };
}

function runWrapped(input, data, state) {
  if (!state) return false;
  const command = state.statusLineMode === 'wrap' && state.previousStatusLine?.command;
  if (typeof command !== 'string' || !command.trim()) return false;
  // A wrapped command that is itself this status line would loop forever.
  if (process.env.JEV_STATUSLINE_WRAPPED) return false;
  const inv = wrappedInvocation(command);
  const r = inv ? spawnSync(inv.file, inv.args, {
    input,
    env: { ...process.env, JEV_STATUSLINE_WRAPPED: '1' },
    shell: inv.shell,
    encoding: 'utf8',
    timeout: WRAPPED_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  }) : null;
  let out = r?.stdout ? r.stdout.replace(/\n+$/, '') : '';
  if (!r) {
    out = mutedGray('mynameisjev: no shell found to run your status line command (Git Bash or PowerShell)');
  } else if (!out && (r.error || r.status !== 0)) {
    const why = r.error?.code === 'ETIMEDOUT' ? `timed out after ${WRAPPED_TIMEOUT_MS / 1000}s` : `exit ${r.status}`;
    out = mutedGray(`mynameisjev: your status line command failed (${why})`);
  }
  if (state.statusLineJev) {
    const jev = jevSegment(state, projectConfig(data.workspace?.project_dir || data.workspace?.current_dir || data.cwd), data.session_id);
    if (jev) out = out ? `${out}\n${jev}` : jev;
  }
  process.stdout.write(out);
  return true;
}

// Width of a rendered line in terminal columns: ANSI codes take none, and
// every character used here (including the bar and arrow glyphs) takes one.
function visibleWidth(text) {
  return [...text.replace(/\x1b\[[0-9;]*m/g, '')].length;
}

// Columns to leave free on each row. Claude Code indents the status line and
// cuts off what overflows; its docs ask for at least four columns spare.
const STATUS_MARGIN = 4;

// Usable width of a status line row, or null when unknown (no limit).
// JEV_STATUSLINE_COLUMNS overrides the COLUMNS Claude Code sets (raise the
// margin by hand when statusLine.padding is set: twice the padding).
function statusColumns() {
  let cols = parseInt(process.env.JEV_STATUSLINE_COLUMNS, 10);
  if (cols > 0) return Math.max(10, cols);
  cols = parseInt(process.env.COLUMNS, 10);
  return cols > 0 ? Math.max(10, cols - STATUS_MARGIN) : null;
}

const COLS = statusColumns();

// The first layout that fits the terminal, else null; without a known width,
// the first.
function fitLine(layouts) {
  if (!COLS) return layouts[0];
  return layouts.find((l) => visibleWidth(l) <= COLS) ?? null;
}

// Cut a rendered segment to width columns, keeping its colors, with "…".
function truncateVisible(text, width) {
  if (visibleWidth(text) <= width) return text;
  let out = '';
  let used = 0;
  for (const part of text.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith('\x1b[')) { out += part; continue; }
    for (const ch of part) {
      if (used >= width - 1) return out + (NO_COLOR ? '…' : `${R}…`);
      out += ch;
      used++;
    }
  }
  return out;
}

// Pack segments into as few rows of at most width columns as possible, in
// order, joined by " · ". Rows that would overflow wrap instead of being cut
// off by Claude Code; a single segment wider than a row is truncated.
function flow(segments, width) {
  const sepW = 3;
  const rows = [];
  let row = '';
  for (const seg of segments.filter(Boolean)) {
    if (row && visibleWidth(row) + sepW + visibleWidth(seg) <= width) {
      row += mutedGray(' · ') + seg;
      continue;
    }
    if (row) rows.push(row);
    row = truncateVisible(seg, width);
  }
  if (row) rows.push(row);
  return rows;
}

// ── Jev router state (line 1) ─────────────────────────────────────────────────
function projectConfig(dir) {
  try { return require('./jev-state').readProjectConfig(dir); }
  catch (_) { return undefined; }
}

function sessionCost(state, project, session, claude, sep) {
  const usd = Number.isFinite(claude) ? claude : 0;
  if (!state?.enabled || project === undefined || project?.error || project?.router === false || !process.env.OPENROUTER_API_KEY) {
    return { costPart: usd >= 0.01 ? `${cyan(bold('$'))} ${white(usd.toFixed(2))}` : '' };
  }
  const or = require('./jev-openrouter');
  const currency = state.statusLineCurrency;
  let cache;
  try {
    cache = or.readCache(session);
    if (cache) or.refreshInBackgroundIfStale(cache, currency);
  } catch (_) { /* Show Claude's share even when the cache is unavailable. */ }
  const { balance, spend, rates } = cache || {};
  const costPart = or.money(usd + (spend ?? 0), currency, rates, true);
  if (!Number.isFinite(balance)) return { costPart };
  const color = balance < 1 ? red : balance < 5 ? amber : white;
  const left = color(or.money(balance, currency, rates));
  const fullCost = cyan(bold('OR')) + ' ' + left + ' left' + (costPart ? sep + costPart + ' session' : '');
  return { costPart, fullCost };
}

// Show router state for this project and session using the last Jev call for access status.
function jevSegment(state, project, session) {
  if (!state || project === undefined) return '';
  const label = cyan(bold('JEV'));
  if (!state.enabled) return `${label} ${mutedGray('off')}`;
  if (project && project.error) return `${label} ${red('project config error')}`;
  const prefer = require('./jev-state').preferFor(state, session, project);
  // Prefer-Codex mode is a standing choice, so it stays visible.
  // Review is on by default, so only its absence is marked.
  const review = require('./jev-state').reviewFor(state, session) ? '' : ` ${mutedGray('review off')}`;
  const route = (prefer === 'codex' ? ` ${cyan('codex-first')}` : '') + review + routeSuffix(require('./jev-state').routeFor(state, session));
  if (project && !project.router) return `${label} ${mutedGray('off in project')}${route}`;
  if (!process.env.OPENROUTER_API_KEY) return `${label} ${red('no key')}`;
  const last = state.lastCall;
  if (!last) return `${label} ${amber('on')}${route}`;
  if (!last.ok) return `${label} ${red(String(last.error || 'error').slice(0, 24))}${route}`;
  return `${label} ${green('✓')}${route}`;
}

// Where Jev sent the latest message: " → opus" (grey, the session's own
// model), " → codex gpt-6.2-sol?" (amber, suggested) or " → sonnet ✓" (green,
// the hand-off ran). Hidden once older than 30 minutes.
function routeSuffix(route) {
  if (!route || Date.now() - Date.parse(route.at) > 30 * 60 * 1000) return '';
  const where = route.target === 'codex'
    ? `codex${route.model && route.model !== 'default' ? ` ${route.model}` : ''}`
    : route.model;
  if (route.how === 'ran') return ` ${green(`→ ${where} ✓`)}`;
  if (route.how === 'suggested') return ` ${amber(`→ ${where}?`)}`;
  return ` ${mutedGray(`→ ${where}`)}`;
}

// ── Codex usage (third line) ──────────────────────────────────────────────────
// Shown only while Codex is available (codex plugin enabled, codex CLI on
// PATH; see jev-codex.js codexAvailable). Reads the usage cache the Jev
// router keeps (jev-codex.js) so the status line never waits on Codex;
// a stale cache triggers that module's background refresh (lock-guarded, so
// frequent status line runs start at most one). Returns '' when unavailable.
// jobRunning: a Codex task of this session is running, so usage is refreshed
// every minute instead of every five.
// How full the context window is of the Codex thread this session last
// used: its companion tasks' thread, or the thread an automatic transfer
// started, whichever is newer. { usedPercent, tokens, window } or null.
// The thread's rollout file is looked up once and remembered; a thread with
// no rollout yet is looked up again after a minute.
const CODEX_CONTEXT_RETRY_MS = 60 * 1000;

function codexContext(state, session) {
  if (!session) return null;
  let thread = null;
  try { thread = require('./jev-codex-jobs').sessionThread(session); } catch (_) {}
  const t = state?.lastTransfer;
  if (t?.session === session && t.threadId && !(thread && thread.at >= Date.parse(t.at))) {
    thread = { threadId: t.threadId, at: Date.parse(t.at) };
  }
  if (!thread) return null;
  const ledger = require('./jev-handoff-ledger');
  const st = require('./jev-state');
  let cacheFile = null;
  let cached = null;
  try {
    cacheFile = st.dataFile('codex-context.json');
    cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  } catch (_) {}
  let file = cached?.threadId === thread.threadId ? cached.file : undefined;
  if (file && !fs.existsSync(file)) file = undefined;
  if (file === null && !(Date.now() - cached.at < CODEX_CONTEXT_RETRY_MS)) file = undefined;
  if (file === undefined) {
    file = ledger.rolloutFile(thread.threadId);
    if (cacheFile) {
      try { st.writeFileAtomic(cacheFile, JSON.stringify({ threadId: thread.threadId, file, at: Date.now() })); } catch (_) {}
    }
  }
  return file ? ledger.codexContextFrom(file) : null;
}

// Returns the line's segments (joined by " · " on wide terminals, packed into
// rows on narrow ones), or []. bars: length of the usage bars, 0 for none.
// ctx: the Codex thread's context (codexContext), shown first when known.
// Narrow layout (compact): no plan, age or transfer note (codexTransferNote),
// short reset times, or none without resets.
function codexParts(state, jobRunning, bars = 6, ctx = null, { compact = false, resets = true } = {}) {
  let codex;
  try {
    codex = require('./jev-codex');
  } catch (_) {
    return [];
  }
  if (!codex.codexAvailable()) return [];
  const cache = codex.readCache();
  codex.refreshInBackgroundIfStale(cache, jobRunning ? codex.ACTIVE_MAX_AGE_MS : codex.CACHE_MAX_AGE_MS);
  const label = cyan(bold('CODEX'));
  const ctxPart = ctx ? metricBar('CTX', Math.round(ctx.usedPercent), bars ? bars + 2 : 0) : '';
  if (cache?.error) return [`${label} ${mutedGray(`usage unavailable: ${cache.error}`)}`, ctxPart].filter(Boolean);
  if (!cache?.limits) return [`${label} ${mutedGray('usage loading…')}`, ctxPart].filter(Boolean);

  const l = cache.limits;
  const nowSec = Date.now() / 1000;
  // A window whose reset time has passed has started over.
  const pctOf = w => (Number.isFinite(w.resetsAt) && w.resetsAt < nowSec ? 0 : Math.round(w.usedPercent));
  const parts = [l.planType && !compact ? `${label} ${green(l.planType)}` : label];
  if (ctxPart) parts.push(ctxPart);
  const reset = (w, withDay) => (resets ? resetSuffix(w.resetsAt, withDay, compact) : '');
  if (l.primary) parts.push(metricBar('5H', pctOf(l.primary), bars) + reset(l.primary, false));
  if (l.secondary) parts.push(metricBar('7D', pctOf(l.secondary), bars) + reset(l.secondary, true));
  if (codex.limitReached(cache)) parts.push(red(compact ? 'LIMIT' : 'LIMIT REACHED'));
  if (compact) {
    // The label and the first window share one segment, so the row reads
    // "CODEX 5H 100%" rather than "CODEX · 5H 100%".
    return parts.length > 1 ? [`${parts[0]} ${parts[1]}`, ...parts.slice(2)] : parts;
  }
  const ageMin = Math.floor((Date.now() - cache.at) / 60000);
  if (ageMin >= (jobRunning ? 2 : 15)) parts.push(mutedGray(`${ageMin}m old`));
  // A recent automatic transfer means Claude is near its limit: keep the
  // command to continue in Codex in view (it is easy to miss as a notice).
  const note = codexTransferNote(state);
  if (note) parts.push(note);
  return parts;
}

function codexTransferNote(state) {
  const last = state?.lastTransfer;
  return last && Date.now() - Date.parse(last.at) < 5 * 60 * 60 * 1000 ? red(`→ codex resume ${last.threadId}`) : '';
}

// ── Codex task (fourth line) ──────────────────────────────────────────────────
// This session's running Codex companion task: elapsed time, phase and the
// latest step from its log. A finished task stays for a few minutes with its
// outcome. Returns the line's segments, or [] when there is none.
function codexJobParts(job) {
  if (!job) return [];
  const label = cyan(bold('CODEX TASK'));
  const now = Date.now();
  if (job.status === 'queued' || job.status === 'running') {
    const parts = [`${label} ${amber(job.status)} ${job.startedAt ? require('./jev-codex-jobs').fmtElapsed(now - job.startedAt) : ''}`.trimEnd()];
    if (job.phase && job.phase !== job.status) parts.push(job.phase);
    if (job.last) parts.push(mutedGray(job.last.length > 80 ? `${job.last.slice(0, 79)}…` : job.last));
    return parts;
  }
  const took = job.startedAt && job.completedAt ? ` after ${require('./jev-codex-jobs').fmtElapsed(job.completedAt - job.startedAt)}` : '';
  const outcome = job.status === 'completed' ? green(`done ✓${took}`) : red(`${job.status}${took}`);
  return [`${label} ${outcome}`, mutedGray(`/codex:result ${job.id}`)];
}

// ── Git status ────────────────────────────────────────────────────────────────
// Returns null when cwd is not inside a git repo (or git is not on PATH).
// execFileSync with argument arrays: no shell involved, fixed arguments only.
// git starts by full path: a bare name would let Windows pick up a git.exe
// from the project directory.
let gitProgram;

// --no-optional-locks is a global git flag, so it goes before the subcommand.
// Pass { skipRemote: true } to skip the remote-URL lookup when the caller
// already has repo identity from the statusline payload.
function getGitInfo(cwd, { skipRemote = false } = {}) {
  if (gitProgram === undefined) gitProgram = programOnPath('git');
  if (!gitProgram) return null;
  const opts = { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000 };

  const run = args => {
    try { return execFileSync(gitProgram, args, opts).trim(); } catch (_) { return null; }
  };

  // One call gives branch, upstream ahead/behind and the changed files; it
  // fails outside a repo or without git. The status line re-runs on every
  // update, so each extra git process shows up as lag in large repos.
  const status = run(['--no-optional-locks', 'status', '--porcelain=v2', '--branch']);
  if (status === null) return null;
  const git = parseGitStatus(status);
  const remote = skipRemote ? null : getRemote(run);
  return { ...git, remote };
}

// Parses `git status --porcelain=v2 --branch` output.
function parseGitStatus(status) {
  let oid = null;
  let head = null;
  let unpushed = 0;
  let behind = 0;
  let dirtyCount = 0;
  for (const line of status.split('\n')) {
    if (!line) continue;
    if (!line.startsWith('# ')) { dirtyCount++; continue; }
    const [key, ...rest] = line.slice(2).split(' ');
    if (key === 'branch.oid') oid = rest[0];
    else if (key === 'branch.head') head = rest[0];
    else if (key === 'branch.ab') {
      unpushed = Math.abs(parseInt(rest[0], 10)) || 0;
      behind   = Math.abs(parseInt(rest[1], 10)) || 0;
    }
  }
  // Detached HEAD shows the short SHA, like `git rev-parse --short`.
  const branch = head && head !== '(detached)'
    ? head
    : (oid && oid !== '(initial)' ? oid.slice(0, 7) : '?');
  return { branch, dirtyCount, unpushed, behind };
}

// Remote of origin (or the first remote when there is no origin), as
// host/owner/repo without credentials, query or fragment; null when none.
function getRemote(run) {
  const remoteUrl = run(['remote', 'get-url', 'origin']) ||
                    (() => {
                      const remotes = run(['remote']);
                      if (!remotes) return null;
                      const first = remotes.split('\n').find(Boolean);
                      return first ? run(['remote', 'get-url', first]) : null;
                    })();
  if (!remoteUrl) return null;
  if (remoteUrl.includes('://')) {
    try {
      const url = new URL(remoteUrl);
      return `${url.host}${url.pathname.replace(/\.git$/, '')}`;
    } catch (_) {
      return null;
    }
  }
  return remoteUrl.replace(/^[^@/]+@([^:]+):/, '$1/').replace(/\.git$/, '');
}

// Short project name: the repo's (from the payload, the remote, or the folder
// holding .git), else the directory's.
function projectName(cwd, repo, git) {
  const named = repo?.name || git?.remote?.split('/').pop();
  if (named) return named;
  if (git) {
    for (let d = cwd; ; d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, '.git'))) return path.basename(d);
      if (path.dirname(d) === d) break;
    }
  }
  return path.basename(cwd);
}

// ── Account / plan ──────────────────────────────────────────────────────────
// Account name and subscription plan are NOT in the statusLine JSON payload
// (open feature requests anthropics/claude-code#24679, #26219). They live in
// the global config file ~/.claude.json under `oauthAccount`. Read it directly:
// docs warn that shelling out to `claude auth whoami` from hooks hangs.
// Honors CLAUDE_CONFIG_DIR. The field is internal/undocumented, so every access
// is guarded and a missing file or shape is treated as "no account info".
function getAccountInfo() {
  // An explicit CLAUDE_CONFIG_DIR wins outright so a different account root
  // never leaks the home account.
  const configFile = process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
    : path.join(os.homedir(), '.claude.json');

  // ~/.claude.json grows with project history, so keep the result keyed on
  // the file's size and mtime and parse it again only when it changes.
  let stat;
  try { stat = fs.statSync(configFile); } catch (_) { return null; }
  const key = `${configFile}:${stat.size}:${stat.mtimeMs}`;
  let cacheFile = null;
  try {
    cacheFile = require('./jev-state').dataFile('account-cache.json');
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (cached.key === key) return cached.info;
  } catch (_) {}
  const info = readAccountInfo(configFile);
  if (cacheFile) {
    try { fs.writeFileSync(cacheFile, JSON.stringify({ key, info })); } catch (_) {}
  }
  return info;
}

function readAccountInfo(configFile) {
  try {
    const acct = JSON.parse(fs.readFileSync(configFile, 'utf8')).oauthAccount;
    if (!acct) return null;

    const name = acct.displayName || null;

    // organizationType is e.g. "claude_max" / "claude_pro" -> "Max" / "Pro"
    let plan = null;
    const t = acct.organizationType;
    if (typeof t === 'string' && t.startsWith('claude_')) {
      const word = t.slice('claude_'.length);
      plan = word.charAt(0).toUpperCase() + word.slice(1);
    }

    return name || plan ? { name, plan } : null;
  } catch (_) {
    return null;
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

let input = '';
const stdinTimeout = setTimeout(() => process.exit(0), 3000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => (input += chunk));
process.stdin.on('end', () => {
  clearTimeout(stdinTimeout);
  try {
    const data = JSON.parse(input);
    const limits = recordForJev(data);
    let state = null;
    try { state = require('./jev-state').readState(); } catch (_) {}
    if (runWrapped(input, data, state)) return;

    const model    = data.model?.display_name || 'Claude';
    const effort   = data.effort?.level ? mutedGray(` [${data.effort.level}]`) : '';
    const dir      = data.workspace?.current_dir || data.cwd || process.cwd();
    const session  = data.session_id || '';
    const dirname  = path.basename(dir);
    const cw       = data.context_window || {};

    function fmtTokens(n) {
      if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
      if (n >= 1_000)     return (n / 1_000).toFixed(1)     + 'k';
      return String(n);
    }

    // ── Context bar ────────────────────────────────────────────────────────
    // Prefer used_percentage; otherwise use the complement of
    // remaining_percentage on older clients that do not send it.
    // Built per layout (see fitLine): compact layouts use shorter bars.
    const ctxPct = Number.isFinite(cw.used_percentage) ? Math.round(cw.used_percentage)
      : Number.isFinite(cw.remaining_percentage) ? 100 - cw.remaining_percentage : null;
    const ctxPart = (segments) => (ctxPct === null ? '' : metricBar('CTX', ctxPct, segments));

    // ── Context occupancy tokens ────────────────────────────────────────────
    // context_window.total_* are the tokens currently in the window (from the
    // most recent API response), not session cumulative. Pair with the window
    // size so the ratio is meaningful.
    let tokenPart = '';
    const totalIn  = cw.total_input_tokens;
    const totalOut = cw.total_output_tokens;
    const winSize  = cw.context_window_size;
    if (totalIn != null) {
      tokenPart = `${cyan(bold('TOK'))} ${cyan(bold('IN'))} ${white(fmtTokens(totalIn))}`;
      if (winSize) tokenPart += ` ${mutedGray('/')} ${white(fmtTokens(winSize))}`;
      if (totalOut != null) {
        tokenPart += ` ${mutedGray('·')} ${cyan(bold('OUT'))} ${white(fmtTokens(totalOut))}`;
      }
    }

    // ── Cache hit rate ─────────────────────────────────────────────────────
    // Session-wide when prompt_cache is present, else the per-turn estimate.
    const hitRate = cacheHitRate(data);
    let cacheNote = '';

    // Cache state: minutes until a warm cache expires, or the re-cache bill a
    // cold cache will charge on the next turn, plus unexplained misses and the
    // likely cause of the last one. Claude Code re-runs the status line when
    // expires_at passes, so the warm/cold flip shows up without a new turn.
    const pc = data.prompt_cache;
    if (pc?.caching_observed) {
      const nowSec = Date.now() / 1000;
      if (pc.warm && Number.isFinite(pc.expires_at)) {
        const mins = Math.max(0, Math.ceil((pc.expires_at - nowSec) / 60));
        cacheNote += ` ${mutedGray(`warm ${mins}m`)}`;
      } else {
        const recache = Number.isFinite(pc.recache_tokens_if_cold)
          ? ` re-cache ${fmtTokens(pc.recache_tokens_if_cold)}`
          : '';
        cacheNote += ` ${orange(`cold${recache}`)}`;
        if (coldGuardArmed(state, session, pc)) cacheNote += ` ${red('guard armed')}`;
      }
      if (pc.misses > 0) {
        const cause = pc.last_miss_cause?.causes?.[0];
        cacheNote += ` ${red(`miss ${pc.misses}${cause ? ` (${cause})` : ''}`)}`;
      }
    }
    const cacheFor = (segments) => ((hitRate != null ? cacheBar('CACHE', hitRate, segments) : '') + cacheNote).trim();
    const cachePart = cacheFor(6);

    // ── Rate limit bars (claude.ai subscription only) ──────────────────────
    const fiveHour  = data.rate_limits?.five_hour;
    const sevenDay  = data.rate_limits?.seven_day;
    const windowPart = (label, w, withDay, segments, resets) => (Number.isFinite(w?.used_percentage)
      ? metricBar(label, Math.round(w.used_percentage), segments) + (resets ? resetSuffix(w.resets_at, withDay) : '')
      : '');
    // Gateway spend limit: "SPEND ███░░░ 40% $20/$50 day".
    const spend = data.rate_limits?.spend_limit;
    const spendFor = (segments) => {
      if (!Number.isFinite(spend?.used_percentage)) return '';
      const usd = Number.isFinite(spend.used_usd) && Number.isFinite(spend.limit_usd)
        ? ` ${white(`$${Math.round(spend.used_usd)}/$${Math.round(spend.limit_usd)}`)}` : '';
      const period = { daily: 'day', weekly: 'wk', monthly: 'mo' }[spend.period];
      return metricBar('SPEND', Math.round(spend.used_percentage), segments) + usd +
        (period ? mutedGray(` ${period}`) : '') + resetSuffix(spend.resets_at, spend.period !== 'daily');
    };
    // At this pace the 5h window runs out before it resets: " →100% ~40m".
    let paceNote = '';
    try {
      const p = require('./jev-pace').pace(limits, Date.now());
      if (p?.beforeReset && p.minutesToFull !== null) {
        paceNote = ` ${orange(`→100% ${require('./jev-pace').fmtMinutes(p.minutesToFull)}`)}`;
      }
    } catch (_) {}

    // ── Git info ───────────────────────────────────────────────────────────
    // repo identity comes from the payload when available, so skip the extra
    // `git remote` calls in that case.
    let gitPart = '';
    const gitCwd = data.cwd || dir;
    const repo   = data.workspace?.repo;
    const git    = getGitInfo(gitCwd, { skipRemote: !!repo });
    let remoteLabel = null;
    if (repo && (repo.owner || repo.name)) {
      remoteLabel = [repo.host, repo.owner, repo.name].filter(Boolean).join('/');
    } else if (git?.remote) {
      remoteLabel = git.remote;
    }
    const project = projectName(path.resolve(gitCwd), repo, git);
    if (git) {
      // Branch: always shown
      gitPart = `${cyan(bold('GIT'))} ${white(git.branch)}`;

      // Dirty indicator: show count when there are changes, "clean" when not
      if (git.dirtyCount > 0) {
        gitPart += ` ${mutedGray('·')} ${cyan(bold('~'))}${white(String(git.dirtyCount))}`;
      } else {
        gitPart += ` ${mutedGray('·')} ${mutedGray('clean')}`;
      }

      // Unpushed / behind commits
      if (git.unpushed > 0) {
        gitPart += ` ${mutedGray('·')} ${cyan(bold('↑'))}${white(String(git.unpushed))}`;
      }
      if (git.behind > 0) {
        gitPart += ` ${mutedGray('·')} ${cyan(bold('↓'))}${white(String(git.behind))}`;
      }
    }

    // Open pull request for the branch: "PR #12 ✓" (approved), "±" (changes
    // requested), "…" (pending), "draft".
    const pr = data.pr;
    let prPart = '';
    if (Number.isFinite(pr?.number)) {
      const mark = { approved: green('✓'), changes_requested: red('±'), pending: amber('…'), draft: mutedGray('draft') }[pr.review_state];
      prPart = `${cyan(bold(pr.kind === 'mr' ? 'MR' : 'PR'))} ${white(`${pr.kind === 'mr' ? '!' : '#'}${pr.number}`)}${mark ? ` ${mark}` : ''}`;
    }

    // Narrow form: "GIT main ~3 ↑4" (clean shows nothing).
    const gitCompact = git
      ? [`${cyan(bold('GIT'))} ${white(git.branch)}`,
         git.dirtyCount > 0 ? `${cyan(bold('~'))}${white(String(git.dirtyCount))}` : '',
         git.unpushed > 0 ? `${cyan(bold('↑'))}${white(String(git.unpushed))}` : '',
         git.behind > 0 ? `${cyan(bold('↓'))}${white(String(git.behind))}` : ''].filter(Boolean).join(' ')
      : '';

    // ── Assemble output ────────────────────────────────────────────────────
    // Line 1: Name · Plan │ ModelName [effort] │ JEV ✓ │ CTX ████░░░░ nn% · 5H ████░░ nn% ↺HH:MM · 7D ████░░ nn%
    // Line 2: dirname · remote · GIT branch · ~n · ↑n · ↓n · TOK IN nn.nk / nnnk · OUT nn.nk · $ n.nn · CACHE ████░░ nn%
    // Line 3: CODEX plan · 5H ████░░ nn% ↺HH:MM · 7D ████░░ nn% ↺Day HH:MM · LIMIT REACHED (codex plugin enabled only)
    //
    // Visual hierarchy:
    //   - Model: soft blue (ambient context)
    //   - Dir: bright white (primary navigation anchor)
    //   - Separators: muted gray (structural, low weight)
    //   - Metric labels: bold cyan (scannable right-side anchors)
    //   - Bars + percentages: usage-colored (state at a glance)
    //   - Git branch/counts: bright white values, cyan labels

    const sep    = mutedGray(' │ ');
    const dotSep = mutedGray(' · ');

    // Account segment: "Alex · Max" (name white, plan soft green). Leading
    // position so identity/plan is the first thing read on line 1.
    const acct = getAccountInfo();
    const acctPart = acct
      ? [acct.name ? white(acct.name) : null, acct.plan ? green(acct.plan) : null]
          .filter(Boolean)
          .join(dotSep)
      : null;

    const config = projectConfig(data.workspace?.project_dir || dir);
    const jevPart = jevSegment(state, config, session) || null;
    const { costPart, fullCost = costPart } = sessionCost(state, config, session, data.cost?.total_cost_usd, dotSep);
    const line1For = ({ account, bars, resets }) => {
      const leftParts = [account ? acctPart : null, softBlue(model) + effort, jevPart]
        .filter(Boolean).join(sep);
      const rightParts = [
        ctxPart(bars ? 8 : 4),
        windowPart('5H', fiveHour, false, bars ? 6 : 3, resets) + (Number.isFinite(fiveHour?.used_percentage) ? paceNote : ''),
        windowPart('7D', sevenDay, true, bars ? 6 : 3, resets),
        spendFor(bars ? 6 : 3),
      ].filter(Boolean).join(dotSep);
      return rightParts ? leftParts + sep + rightParts : leftParts;
    };
    // Narrow terminals: drop the account first, then shorten the bars. When
    // even that does not fit (a phone over SSH), switch to the narrow layout.
    const line1 = fitLine([
      { account: true, bars: true, resets: true },
      { account: false, bars: true, resets: true },
      { account: false, bars: false, resets: true },
    ].map(line1For));

    let job = null;
    try { job = require('./jev-codex-jobs').sessionJob(session); } catch (_) {}
    const jobRunning = !!job && (job.status === 'queued' || job.status === 'running');
    const jobParts   = codexJobParts(job);
    let codexCtx = null;
    try { codexCtx = codexContext(state, session); } catch (_) {}

    let rows;
    if (line1 !== null) {
      // Line 2: dir + remote · git · tokens · cost · cache; when that doesn't
      // fit, the repo name replaces dir + remote, then the line wraps.
      const line2For = (withRemote, cost = costPart) => {
        const dirPart = withRemote ? white(dirname) + (remoteLabel ? dotSep + mutedGray(remoteLabel) : '') : white(project);
        return [dirPart, gitPart, prPart, tokenPart, cost, cachePart].filter(Boolean).join(dotSep);
      };
      const line2 = fitLine([line2For(true, fullCost), line2For(true), line2For(false)]);
      const fit = (parts) => (COLS ? flow(parts, COLS) : [parts.filter(Boolean).join(dotSep)]);
      rows = [
        line1,
        ...(line2 !== null ? [line2] : fit([white(project), gitPart, prPart, tokenPart, costPart, cachePart])),
        ...fit(codexParts(state, jobRunning, 6, codexCtx)),
        ...fit(jobParts),
      ];
    } else {
      // Narrow layout (a phone over SSH): a few fixed rows, most important
      // first, each shortened rather than wrapped, since Claude Code shows
      // only so many rows. 1: Claude usage, 2: Codex usage, 3: project name,
      // model, router and branch (the name goes last); then a Codex task while one runs or just ended. Each row
      // takes its first form that fits, else its last, cut with "…". No
      // bars: the colored percentage says the same, and phone fonts draw the
      // empty part of a bar as a dark block that reads as a gap.
      const row = (forms) => {
        const fits = forms.map((f) => f.filter(Boolean).join(dotSep)).filter(Boolean);
        if (!fits.length) return '';
        return fits.find((f) => visibleWidth(f) <= COLS) ?? truncateVisible(fits[fits.length - 1], COLS);
      };
      const shortReset = (w, withDay) => resetSuffix(w?.resets_at, withDay, true);
      const usage = (bars, resets5, resets7) => [
        ctxPart(bars),
        windowPart('5H', fiveHour, false, bars, false) + (resets5 ? shortReset(fiveHour, false) : '') +
          (Number.isFinite(fiveHour?.used_percentage) ? paceNote : ''),
        windowPart('7D', sevenDay, true, bars, false) + (resets7 ? shortReset(sevenDay, true) : ''),
        spendFor(0),
      ];
      const codex = (bars, resets) => codexParts(state, jobRunning, bars, codexCtx, { compact: true, resets });
      const jevShort = jevPart ? jevPart.replace(/ \x1b\[[0-9;]*m→ [^\x1b]*\x1b\[0m$/, '') : null;
      // "main ~1 ↑7"; a long name or branch keeps its start and end.
      const shorten = (s) => (s.length > 18 ? `${s.slice(0, 10)}…${s.slice(-7)}` : s);
      const name = white(shorten(project));
      const gitShort = git
        ? [white(shorten(git.branch)),
           git.dirtyCount > 0 ? `${cyan(bold('~'))}${white(String(git.dirtyCount))}` : '',
           git.unpushed > 0 ? `${cyan(bold('↑'))}${white(String(git.unpushed))}` : '',
           git.behind > 0 ? `${cyan(bold('↓'))}${white(String(git.behind))}` : ''].filter(Boolean).join(' ')
        : '';
      rows = [
        row([usage(0, true, true), usage(0, true, false), usage(0, false, false)]),
        row([codex(0, true), codex(0, false)]),
        row([
          [name, softBlue(model) + effort, jevPart, gitShort, prPart, fullCost],
          [name, softBlue(model) + effort, jevPart, gitShort, prPart, costPart],
          [name, softBlue(model) + effort, jevShort, gitShort, costPart],
          [name, softBlue(model), jevShort, gitShort, costPart],
          [name, softBlue(model), jevShort, gitShort],
          [name, softBlue(model), jevShort],
          [name, softBlue(model)],
          [name],
        ]),
        row([[codexTransferNote(state)]]),
        row([jobParts]),
      ];
    }
    const output = rows.filter(Boolean).join('\n');

    process.stdout.write(output);
  } catch (_) {
    // Silent fail — never break the statusline
  }
});
