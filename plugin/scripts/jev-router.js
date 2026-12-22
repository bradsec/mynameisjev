#!/usr/bin/env node
// jev-router — UserPromptSubmit hook. Asks Jev (typesafe/jev-1.14 via OpenRouter)
// how big each message is, and leaves a note for Claude when a pinned helper
// agent (mynameisjev:tiny/everyday/large) would help: a cheaper model than the
// session's, a stronger one, or the same model keeping bulky output out of the
// main context. In the same call it asks whether the message starts a new task
// unrelated to the previous prompt in this session, and if so tells the user
// /clear would help.
//
// Codex (via the codex plugin) is a second route: self-contained coding work,
// or any self-contained work once Claude's plan usage passes CLAUDE_ROUTE_PCT,
// goes to a Codex model picked by size (jev-codex.js), while Codex has
// headroom. Near Claude's limit the user is told about /codex:transfer, and
// from AUTO_TRANSFER_PCT the router runs the transfer itself, at most once
// per AUTO_TRANSFER_EVERY_MS in each session.
//
// A leading "+tiny", "+everyday", "+large", "+hardest", "+codex[:<size>]" or
// "+claude" on a message routes it without a Jev call (see parseOverride).
// A project's .claude/mynameisjev.json can turn sizing off or set the
// Codex preference for that project (jev-state.js readProjectConfig).
//
// With the cold-cache guard on, the first message after the prompt cache
// expired on a large context is blocked once, so the user can /compact or
// /clear before paying to re-cache it. Sending it again goes through.
//
// Contract: never blocks (except the opt-in cold-cache guard), never slows the prompt down noticeably, and stays
// silent on any error (missing key, network failure, bad response, timeout).
// Silent outcomes are recorded in state.lastSilent so `/mynameisjev:status` can tell
// an error apart from a low-confidence result. Reasons never include prompt
// text; the only prompt text stored is sanitized state.lastPrompt (up to 1,000 characters).
// Likely secrets are stripped (jev-redact.js) from everything sent or stored.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const st = require('./jev-state');
const codex = require('./jev-codex');
const skills = require('./jev-skills');
const sync = require('./jev-sync');
const updates = require('./jev-updates');
const { redact, sanitize } = require('./jev-redact');
const { askJev } = require('./jev-api');
const jevPace = require('./jev-pace');
const tiebreak = require('./jev-tiebreak');

// Written by the jev-model-switch PostModelSwitch hook.
const modelsPath = path.join(st.dataDir, 'session-models.json');
// Written by the status line (cc-statusline.js): Claude's 5h/7d plan usage.
const claudeLimitsPath = path.join(st.dataDir, 'claude-limits.json');
// Claude plan usage at which work moves to Codex, and at which the user is
// told to hand the whole session over with /codex:transfer. Set well below
// 100%: one long Claude turn can use 10% or more of a 5-hour window, and at
// 100% Claude can't act at all, not even to hand work over.
const CLAUDE_ROUTE_PCT = 80;
const CLAUDE_TRANSFER_PCT = 85;
// From here the router copies the session into Codex (at most every 10 minutes per session, and
// the usage watch once mid-turn), so an up-to-date `codex resume` target
// exists when Claude stops answering.
const AUTO_TRANSFER_PCT = 90;
// Runs alongside the Jev call inside the 5s hook timeout; a 2.3MB transcript
// transfers in about 0.4s.
const TRANSFER_TIMEOUT_MS = 4000;
// Each transfer holds up a prompt and leaves another Codex thread, so a session
// past AUTO_TRANSFER_PCT is copied again only after this long. The last copy's
// resume command stays valid in the meantime.
const AUTO_TRANSFER_EVERY_MS = 10 * 60 * 1000;
const transferredRecently = (state, sessionId, now = Date.now()) => {
  const last = state.lastTransfer;
  const at = last && Date.parse(last.at);
  return Boolean(last && sessionId && last.session === sessionId && Number.isFinite(at) && now - at < AUTO_TRANSFER_EVERY_MS);
};
// Codex usage above which Codex stops taking routed work.
const CODEX_MAX_PCT = 85;
// Older Codex caches are not trusted for routing (background refresh runs
// every CACHE_MAX_AGE_MS while prompts arrive).
const CODEX_CACHE_USABLE_MS = 15 * 60 * 1000;
// Longest the prompt hook waits on a Codex usage read it needs for routing.
const CODEX_REFRESH_MS = 1500;
const TIMEOUT_MS = 3000;
// A shift notice interrupts the user, so only fire when Jev is confident.
const SHIFT_THRESHOLD = 0.8;
// Yes/no answers at or above this count as yes for the delegation checks.
const NOUL_THRESHOLD = 0.5;
// Enough transcript tail to hold the last assistant entry; entries carrying
// large tool results can run to tens of KB.
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
// Written by the status line: each session's prompt cache expiry and the
// tokens a cold request re-caches.
const promptCachePath = path.join(st.dataDir, 'prompt-cache.json');
const { COLD_GUARD_TOKENS } = st;
// Messages in a row sized below (or above) the session's model before Jev
// suggests switching the whole session. Upward needs fewer: quality is at stake.
const STREAK_DOWN = 5;
const STREAK_UP = 3;

const readState = st.readState;

// The hook never fails a prompt over a state write. Near the end of the
// prompt budget a write waits for the lock only until writeDeadline (set by
// main), so it cannot carry the hook toward Claude Code's 5 s timeout.
let writeDeadline = Infinity;
function writeState(state) {
  try {
    st.writeState(state, { waitMs: Math.max(0, Math.min(500, writeDeadline - Date.now())) });
  } catch (e) {
    // best-effort only
  }
}

function recordSilent(state, counter, reason) {
  state.stats[counter] += 1;
  state.lastSilent = { at: new Date().toISOString(), reason };
  writeState(state);
}

// Tier -> pinned helper agent, model and effort (defined in jev-state.js).
const TIER_INFO = st.TIER_INFO;

// "opus, high effort" or "haiku".
const helperLabel = (info) => `${info.model}${info.effort ? `, ${info.effort} effort` : ''}`;

// Cost/capability order of model families: 1 for the cheapest.
const MODEL_RANK = Object.fromEntries(st.MODEL_FAMILIES.map((family, i) => [family, i + 1]));

function modelFamily(model) {
  if (typeof model !== 'string') return null;
  return Object.keys(MODEL_RANK).find((f) => model.includes(f)) || null;
}

// UserPromptSubmit input carries no model field, so read it from the newest
// main-thread assistant entry in the transcript. Returns { family, at } with
// family a MODEL_RANK key and at the entry's epoch ms, or null when unknown
// (new session, unreadable transcript).
function transcriptModel(transcriptPath) {
  if (!transcriptPath) return null;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    // The first line may be cut mid-entry; its JSON.parse fails and is skipped.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"assistant"')) continue;
      let entry;
      try { entry = JSON.parse(lines[i]); } catch (e) { continue; }
      if (entry.type !== 'assistant' || entry.isSidechain) continue;
      const family = modelFamily(entry.message && entry.message.model);
      if (family) return { family, at: Date.parse(entry.timestamp) || 0 };
      // e.g. "<synthetic>" error entries: keep looking further back.
    }
    return null;
  } catch (e) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The session's current model family. A /model switch recorded by the
// jev-model-switch hook wins when it is newer than the transcript's last
// reply, which covers the prompt right after a switch, before the new model
// has replied.
function sessionModelFamily(sessionId, transcriptPath) {
  const fromTranscript = transcriptModel(transcriptPath);
  let switched = null;
  try {
    const record = JSON.parse(fs.readFileSync(modelsPath, 'utf8'))[sessionId];
    const family = record && modelFamily(record.model);
    if (family) switched = { family, at: Date.parse(record.at) || 0 };
  } catch (e) {
    // No switch recorded yet.
  }
  if (switched && (!fromTranscript || switched.at > fromTranscript.at)) return switched.family;
  return fromTranscript ? fromTranscript.family : null;
}

// Decide whether a delegation note is worth adding. Returns the note text, or
// { suppress: reason } when handing off would not pay for itself.
// Claude checks a helper's work as it does Codex's (BRIEF, reviewRule). Sent with
// the first helper note of a session or since its last compaction
// (st.helperGuidedFor); later notes rely on it being in context.
const HELPER_BRIEF = ' If you delegate, give the subagent a brief that ends with Done when and Verify with (check and expected result). ' +
  'Check its report against them; send it back at most twice, then report to the user.';
const helperBrief = (guided) => (guided ? '' : HELPER_BRIEF);

function delegationAdvice(tier, result, sessionFamily, { guided } = {}) {
  const info = TIER_INFO[tier];
  const head = `Jev sized this message as ${tier.toUpperCase()} (confidence ${result.confidence.toFixed(2)}).`;
  const contained = result.contained !== null && result.contained >= NOUL_THRESHOLD;
  const heavy = result.heavy !== null && result.heavy >= NOUL_THRESHOLD;

  if (!contained) return { suppress: `${tier}: needs the conversation's context, not self-contained` };
  // A subagent starts with an empty cache and re-derives context, which costs
  // more than a one-line job saves.
  if (tier === 'tiny' && !heavy) return { suppress: 'tiny: subagent start-up costs more than it saves' };

  if (!sessionFamily) {
    return `${head} Session model unknown. If this is self-contained work, consider delegating it to the "${info.agent}" subagent (${helperLabel(info)}).${helperBrief(guided)}`;
  }
  const agentRank = MODEL_RANK[info.model];
  const sessionRank = MODEL_RANK[sessionFamily];
  if (agentRank < sessionRank) {
    return `${head} The "${info.agent}" subagent (${helperLabel(info)}) is cheaper than this session's ${sessionFamily} and fits the job; consider delegating it.${helperBrief(guided)}`;
  }
  if (agentRank > sessionRank) {
    return `${head} The "${info.agent}" subagent (${helperLabel(info)}) is stronger than this session's ${sessionFamily}; delegate it if quality matters more than cost.${helperBrief(guided)}`;
  }
  if (heavy) {
    return `${head} "${info.agent}" runs the same model as this session (${sessionFamily}), so it saves no cost, but delegating keeps this task's bulky intermediate output out of the main context.${helperBrief(guided)}`;
  }
  return { suppress: `${tier}: same model as session (${sessionFamily}), little output to isolate` };
}

// The session's prompt cache when it has gone cold on a context worth
// guarding, or null: { key, idleSec, ttl, recache }. key identifies this
// expiry, so the guard blocks once per cold spell.
function coldCache(sessionId, nowSec) {
  let pc;
  try {
    pc = JSON.parse(fs.readFileSync(promptCachePath, 'utf8'))[sessionId];
  } catch (e) {
    return null;
  }
  if (!pc || !Number.isFinite(pc.expires_at) || !Number.isFinite(pc.recache)) return null;
  if (nowSec < pc.expires_at || pc.recache < COLD_GUARD_TOKENS) return null;
  return { key: `${sessionId}:${pc.expires_at}`, idleSec: nowSec - pc.expires_at, ttl: pc.ttl, recache: pc.recache };
}

function coldGuardReason(cold) {
  const mins = Math.round(cold.idleSec / 60);
  const ago = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
  return `Jev cold-cache guard: the prompt cache expired ${ago} ago${cold.ttl ? ` (${cold.ttl} lifetime)` : ''}, ` +
    `so this message would re-send about ${Math.round(cold.recache / 1000)}k tokens of context at the full cache-write price. ` +
    'Send it again to go ahead, or run /compact (keeps a summary) or /clear first. ' +
    'Turn the guard off with /mynameisjev:coldguard off.';
}

// Tracks messages in a row sized for a weaker (or stronger) model than the
// session's. Returns { streak, notice }: the streak to store, and a notice
// for the user once it is long enough (then the streak starts over). Only
// the user can switch the session model, so the notice goes to them.
// streak: { session, family, dir: 'down' | 'up', rank, count } or null.
function modelStreak(streak, sessionId, sessionFamily, tier) {
  if (!sessionId || !sessionFamily) return { streak: null, notice: null };
  const sessionRank = MODEL_RANK[sessionFamily];
  const rank = MODEL_RANK[TIER_INFO[tier].model];
  const dir = rank < sessionRank ? 'down' : rank > sessionRank ? 'up' : null;
  if (!dir) return { streak: null, notice: null };
  const same = streak && streak.session === sessionId && streak.family === sessionFamily && streak.dir === dir;
  // The model that covers every message in the streak.
  const next = { session: sessionId, family: sessionFamily, dir, rank: same ? Math.max(streak.rank, rank) : rank, count: same ? streak.count + 1 : 1 };
  if (next.count < (dir === 'down' ? STREAK_DOWN : STREAK_UP)) return { streak: next, notice: null };
  const target = Object.keys(MODEL_RANK).find((f) => MODEL_RANK[f] === next.rank);
  const notice = dir === 'down'
    ? `Jev: the last ${next.count} messages were sized for ${target} or less, but this session runs ${sessionFamily}. ` +
      `/model ${target} would cost less per message; the switch re-reads the context uncached once.`
    : `Jev: the last ${next.count} messages were sized for ${target}, but this session runs ${sessionFamily}. ` +
      `/model ${target} may give better results for work like this.`;
  return { streak: null, notice };
}

// Effort levels Jev scores a message on, and the session levels they compare
// with (max sits above every scored level).
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'];
const EFFORT_RANK = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 };

function effortLevel(score) {
  if (!Number.isFinite(score)) return null;
  return EFFORT_LEVELS[Math.min(EFFORT_LEVELS.length - 1, Math.max(0, Math.round(score)))];
}

// The session's effort level as tool-use hooks or the status line last saw it, or null.
function sessionEffort(sessionId) {
  if (!sessionId) return null;
  try {
    const saved = JSON.parse(fs.readFileSync(st.dataFile('session-effort.json'), 'utf8'))[sessionId];
    return saved && typeof saved.level === 'string' ? saved.level : null;
  } catch (e) {
    return null;
  }
}

// Like modelStreak, for /effort: messages in a row that needed less (or
// more) effort than the session runs at.
function effortStreak(streak, sessionId, sessionLevel, level) {
  const sessionRank = EFFORT_RANK[sessionLevel];
  const rank = EFFORT_RANK[level];
  if (!sessionId || sessionRank === undefined || rank === undefined) return { streak: null, notice: null };
  const dir = rank < sessionRank ? 'down' : rank > sessionRank ? 'up' : null;
  if (!dir) return { streak: null, notice: null };
  const same = streak && streak.session === sessionId && streak.level === sessionLevel && streak.dir === dir;
  const next = { session: sessionId, level: sessionLevel, dir, rank: same ? Math.max(streak.rank, rank) : rank, count: same ? streak.count + 1 : 1 };
  if (next.count < (dir === 'down' ? STREAK_DOWN : STREAK_UP)) return { streak: next, notice: null };
  const target = EFFORT_LEVELS[next.rank];
  const notice = dir === 'down'
    ? `Jev: the last ${next.count} messages needed ${target} effort or less, but this session runs ${sessionLevel}. ` +
      `/effort ${target} would answer faster and cost less.`
    : `Jev: the last ${next.count} messages needed ${target} effort, but this session runs ${sessionLevel}. ` +
      `/effort ${target} may give better results for work like this.`;
  return { streak: null, notice };
}

// Highest Claude plan usage across the 5h and 7d windows, as saved by the
// status line, or null when unknown (API-key sessions have no plan limits):
// { pct, window, resetsAt, fivePct, pace } with the 5h window's usage and
// pace (jev-pace.js) alongside.
function claudePeak() {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(claudeLimitsPath, 'utf8'));
  } catch (e) {
    return null;
  }
  const nowSec = Date.now() / 1000;
  let peak = null;
  for (const [name, w] of [['5h', saved.five_hour], ['7d', saved.seven_day]]) {
    if (!w || !Number.isFinite(w.used_percentage)) continue;
    // A window whose reset time has passed has started over.
    const pct = Number.isFinite(w.resets_at) && w.resets_at < nowSec ? 0 : w.used_percentage;
    if (!peak || pct > peak.pct) peak = { pct, window: name, resetsAt: w.resets_at };
  }
  if (peak) {
    const five = saved.five_hour;
    peak.fivePct = five && Number.isFinite(five.used_percentage) && !(Number.isFinite(five.resets_at) && five.resets_at < nowSec)
      ? five.used_percentage : 0;
    peak.pace = jevPace.pace(saved, Date.now());
  }
  return peak;
}

// Whether work should move to Codex: usage past CLAUDE_ROUTE_PCT, or a 5h
// pace that reaches 100% before the reset (jev-pace.js paceRoutes).
function claudeLow(claude) {
  return !!claude && (claude.pct >= CLAUDE_ROUTE_PCT || jevPace.paceRoutes(claude.fivePct, claude.pace));
}

// " At this pace the 5h limit is reached in ~40m, before the reset." or ''.
function paceText(claude) {
  const p = claude && claude.pace;
  if (!p || !p.beforeReset || p.minutesToFull === null) return '';
  return ` At this pace the 5h limit is reached in ${jevPace.fmtMinutes(p.minutesToFull)}, before the reset.`;
}

function fmtReset(epochSec, withDay) {
  if (!Number.isFinite(epochSec)) return 'unknown';
  const d = new Date(epochSec * 1000);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return withDay ? `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${hm}` : hm;
}

// Whether Codex can take work now, with a short status for notices. An old
// or missing cache counts as unavailable: routing to a Codex that turns out
// to be at its limit wastes the hand-off.
// available is false when Codex isn't set up (see codex.codexAvailable); then
// notices leave Codex out entirely instead of reporting it missing.
function codexStatus(cache) {
  if (!codex.codexAvailable()) return { ok: false, available: false, text: '' };
  const unknown = (why) => ({ ok: false, available: true, text: why });
  if (!cache || Date.now() - cache.at > CODEX_CACHE_USABLE_MS) return unknown('Codex usage not known yet');
  if (cache.error) return unknown(`Codex usage unavailable (${cache.error})`);
  const l = cache.limits || {};
  const five = l.primary ? `${Math.round(l.primary.usedPercent)}%` : '?';
  const week = l.secondary ? `${Math.round(l.secondary.usedPercent)}%` : '?';
  const text = `Codex 5h ${five}, weekly ${week}`;
  if (codex.limitReached(cache)) return { ok: false, available: true, text: `${text}, Codex limit reached` };
  const peak = codex.codexPeak(cache);
  if (peak && peak.pct >= CODEX_MAX_PCT) return { ok: false, available: true, text: `${text}, Codex near its limit` };
  return { ok: true, available: true, text };
}

// Where the current message is headed, for the status line: the session's
// own Claude model, or a suggested Claude helper / Codex model.
// jev-usage-watch.js upgrades a suggestion to how: 'ran' when it runs.
// session scopes the hand-off enforcement (jev-agent-model.js) to the
// conversation the suggestion was made in.
function setRoute(state, target, model, how, session, effort) {
  st.putRoute(state, { at: new Date().toISOString(), target, model: model || 'claude', how, session: session || null, ...(effort ? { effort } : {}) });
}

// Choose between Codex, a Claude helper, and no note. Codex takes
// self-contained work when it has headroom and either Claude is running low
// or the task is coding (Codex bills a separate ChatGPT-plan quota). Returns
// { note, codex } or { suppress: reason }.
function routeAdvice(tier, result, ctx) {
  const contained = result.contained !== null && result.contained >= NOUL_THRESHOLD;
  const heavy = result.heavy !== null && result.heavy >= NOUL_THRESHOLD;
  const coding = result.coding !== null && result.coding >= NOUL_THRESHOLD;
  const web = needsWeb(result);

  // The user asked Claude itself to do it: no hand-off, and with no Codex
  // route the edit guard (jev-codex-steps.js) stays off.
  if (askedClaude(result)) return { suppress: 'the user asked Claude to do it' };

  const companion = codex.companionPath();
  // Codex first: Claude's usage is past the routing threshold, or the user
  // turned prefer-Codex mode on.
  const codexFirst = ctx.claudeLow || ctx.preferCodex;
  // Work that needs this conversation can't move to Codex whole, but its
  // self-contained steps can: with Codex first, that is the note to give.
  if (!contained && codexFirst && ctx.codexNow.ok && companion) {
    if (tier === 'tiny' && !heavy) return { suppress: 'tiny: hand-off costs more than it saves' };
    return { note: subStepAdvice(ctx.claudeLow ? ctx.claude : null, companion, ctx), codex: true, model: 'steps' };
  }
  // Web work handed to Codex whole fails in a sandbox without network and
  // costs a round trip; a Claude helper (large, hardest) has web search.
  if (contained && !web && ctx.codexNow.ok && companion && (codexFirst || coding)) {
    // Same start-up argument as for Claude helpers: a one-line job is
    // cheaper done in place than handed off.
    if (tier === 'tiny' && !heavy) return { suppress: 'tiny: hand-off costs more than it saves' };
    const reason = ctx.claudeLow
      ? `Claude ${ctx.claude.window} usage at ${Math.round(ctx.claude.pct)}%${ctx.claude.pct < CLAUDE_ROUTE_PCT ? ', on pace to run out before the reset' : ''}`
      : ctx.preferCodex ? 'prefer-Codex mode is on'
        : 'self-contained coding task; Codex uses a separate quota';
    const choice = codex.tierChoice(tier, ctx.overrides, ctx.codexCache);
    return { note: codexAdvice(tier, result, reason, choice, companion, ctx), codex: true, model: choice.model || 'default' };
  }

  const advice = delegationAdvice(tier, result, ctx.sessionFamily, { guided: ctx.helperGuided });
  return typeof advice === 'string' ? { note: advice, codex: false, model: TIER_INFO[tier].model, effort: TIER_INFO[tier].effort } : advice;
}

const askedClaude = (result) => result.self !== null && result.self !== undefined && result.self >= NOUL_THRESHOLD;
// An unsized message gets the sub-step note only when it is coding or heavy
// work and not a likely tiny job: the confident path (routeAdvice) suppresses
// tiny jobs too, and other work has no steps for Codex.
const unsureHasSteps = (result) => {
  const over = (v) => v !== null && v !== undefined && v >= NOUL_THRESHOLD;
  return (over(result.coding) || over(result.heavy)) && !(result.size === 'tiny' && !over(result.heavy));
};
const needsWeb = (result) => result.web !== null && result.web !== undefined && result.web >= NOUL_THRESHOLD;

// Note for Claude when its plan usage is high but the message can't go to
// Codex whole: keep coordinating here, send the self-contained steps there.
// `claude` is the usage peak when that is the reason, or null in prefer-Codex
// mode. opts as for codexCall.
function subStepAdvice(claude, companion, opts = {}) {
  const { review, guided, codexFullAccess, cwd } = opts;
  const why = claude
    ? `Jev: Claude ${claude.window} usage is at ${Math.round(claude.pct)}% (resets ${fmtReset(claude.resetsAt, claude.window === '7d')}).${paceText(claude)} `
    : 'Jev: prefer-Codex mode is on. ';
  if (guided) return `${why}Delegate steps to Codex:\n${taskCommand('')}\n${shortRules(opts)}`;
  return why +
    'Delegate without asking: keep only coordination and decisions here. Send every file edit, test run and code search to Codex' +
    (codexFullAccess ? '' : '; do web search, URL fetches and downloads yourself, since Codex\'s sandbox may have no network. Send the rest') +
    ` with one Bash call:\n${taskCommand('')}\n${taskRules(opts)}` +
    `${brief()}\n${projectInstructionNote(cwd)}` +
    (review
      ? 'Do not do the work yourself, whether with Edit/Write or through Bash (sed -i, file-writing heredocs, scripts); batch small edits into one Codex task. ' +
        `The exception is small fixes while reviewing what Codex returned. ${reviewRule(codexFullAccess)} `
      : 'Do not make edits yourself, whether with Edit/Write or through Bash (sed -i, file-writing heredocs, scripts); batch small edits into one Codex task. ') +
    `${DIRECT_ASK} Keep your own replies short.`;
}

// When Codex's model list moves a size tier to another model (jev-codex.js
// autoTiers), tell the user once. before is the tier models last seen
// (state.codexModelsSeen). Returns { seen, text } to record when they
// differ, text null for the first list; null when nothing changed.
function modelChangeNotice(before, cache) {
  if (!cache || !Array.isArray(cache.models) || cache.models.length === 0) return null;
  const seen = Object.fromEntries(Object.entries(codex.autoTiers(cache)).map(([t, c]) => [t, c.model]));
  if (!before) return { seen, text: null };
  const changed = Object.keys(seen).filter((t) => before[t] !== seen[t]);
  if (changed.length === 0) return null;
  const name = (m) => m || 'the Codex default';
  return {
    seen,
    text: `Jev: Codex's model list changed: ${changed.map((t) => `${t} now uses ${name(seen[t])} (was ${name(before[t])})`).join(', ')}. ` +
      'Models you set with /mynameisjev:codex set still apply; /mynameisjev:codex show lists them.',
  };
}

// Identifies one usage crossing: window, reset and level ('route',
// 'transfer' or 'auto'). state.limitNotice and sessions[id].limitNote hold
// it, written here and by the usage watch (jev-usage-watch.js), so every
// writer builds it with this one function.
const limitKey = (claude, level) => `${claude.window}:${claude.resetsAt}:${level}`;

// User notice once Claude usage crosses a threshold, or null below it. The
// key identifies window, reset and level so each crossing is announced once.
function limitNoticeFor(claude, codexNow, autoTransferOn) {
  if (!claudeLow(claude)) return null;
  // With auto-transfer on, the per-prompt transfer notice takes over here.
  if (autoTransferOn && codexNow.available && claude.pct >= AUTO_TRANSFER_PCT) return null;
  const level = claude.pct >= CLAUDE_TRANSFER_PCT ? 'transfer' : 'route';
  const head = `Jev: Claude ${claude.window} usage at ${Math.round(claude.pct)}% ` +
    `(resets ${fmtReset(claude.resetsAt, claude.window === '7d')}).${paceText(claude)}` +
    (codexNow.available ? ` ${codexNow.text}.` : '');
  let text = head;
  if (level === 'transfer') {
    if (!codexNow.available) text = `${head} Close to the limit.`;
    else if (autoTransferOn) text = `${head} Close to the limit. From ${AUTO_TRANSFER_PCT}% Jev copies this session into Codex (again at most every 10 minutes) and shows the \`codex resume\` command; run /codex:transfer to do it now.`;
    else text = `${head} Close to the limit: run /codex:transfer to continue this session in Codex.`;
  } else if (codexNow.available) {
    text = codexNow.ok ? `${head} Routing self-contained work to Codex until the reset.` : `${head} Codex can't take work, so it stays on Claude.`;
  }
  return { key: limitKey(claude, level), text };
}

// Copy the session into a new Codex thread with the plugin's transfer command
// (the same one /codex:transfer runs). Resolves { threadId, resumeCommand }
// or { error }; never rejects. Earlier auto-transfer threads are left alone:
// the user may have resumed one and kept working in it.
//
// Codex imports a given source file only once: importing it again after it
// grows fails. So each transfer imports a fresh copy under its own name,
// which gives an up-to-date thread every time and leaves the real transcript
// unimported for a manual /codex:transfer. The copy must sit under
// ~/.claude/projects (the plugin rejects other paths) and is deleted once
// imported; the Codex thread does not need it.
function autoTransfer(transcriptPath, sessionId, cwd, timeoutMs = TRANSFER_TIMEOUT_MS) {
  const companion = codex.companionPath();
  if (!companion) return Promise.resolve({ error: 'Codex plugin not installed' });
  const copyDir = path.join(os.homedir(), '.claude', 'projects', 'jev-transfers');
  const copyPath = path.join(copyDir, `${sessionId || 'session'}-${Date.now()}.jsonl`);
  try {
    fs.mkdirSync(copyDir, { recursive: true });
    fs.copyFileSync(transcriptPath, copyPath);
  } catch (e) {
    return Promise.resolve({ error: `could not copy the transcript: ${e.message}` });
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [companion, 'transfer', '--json', '--source', copyPath],
      { cwd: cwd || process.cwd(), timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        try { fs.unlinkSync(copyPath); } catch (e) { /* already gone */ }
        if (err) {
          const detail = (stderr || '').trim().split('\n').pop() || err.message.split('\n')[0];
          resolve({ error: err.killed ? `timed out after ${timeoutMs}ms` : detail });
          return;
        }
        try {
          const payload = JSON.parse(stdout.slice(stdout.indexOf('{')));
          if (!payload.threadId) throw new Error('no thread id');
          resolve({ threadId: payload.threadId, resumeCommand: payload.resumeCommand || `codex resume ${payload.threadId}` });
        } catch (e) {
          resolve({ error: 'unexpected transfer output' });
        }
      });
  });
}

// Count a finished transfer and remember its thread (and session) for the
// status line and jev-stop-failure.js.
function recordTransfer(state, t, session) {
  if (!t.threadId) return;
  state.stats.transfers += 1;
  state.lastTransfer = { at: new Date().toISOString(), threadId: t.threadId, session: session || null };
  writeState(state);
}

// User notice for an automatic transfer. The resume command gets its own
// line: it is the one thing the user needs once Claude stops answering.
function transferNotice(claude, codexNow, t) {
  const head = `Jev: Claude ${claude.window} usage at ${Math.round(claude.pct)}% ` +
    `(resets ${fmtReset(claude.resetsAt, claude.window === '7d')}). ${codexNow.text}.`;
  if (!t.threadId) return `${head} Automatic Codex transfer failed (${t.error}); run /codex:transfer.`;
  return `${head} This session is copied into Codex up to now (older copies stay; codex delete --force <id> removes one).\n` +
    `>>> If Claude stops answering, continue in a terminal: ${t.resumeCommand}`;
}

// Note telling Claude to hand the task to Codex. Calls the companion script
// directly: the plugin's codex:codex-rescue agent is itself a Claude Sonnet
// subagent, which would spend the Claude usage this route is meant to save.
function codexAdvice(tier, result, reason, choice, companion, opts) {
  return `Jev sized this message as ${tier.toUpperCase()} (confidence ${result.confidence.toFixed(2)}). ` +
    `Route it to Codex (${reason}) ${codexCall(choice, companion, opts)}` +
    (opts.guided ? '' : `\n${DIRECT_ASK}`);
}

// Claude stays in charge of Codex hand-offs as the senior developer: it
// writes the brief, has the final say on the result and, with review on,
// checks it. The user's message alone leaves Codex
// without the conversation's context.
const BRIEF = 'You have final say: accept, fix or reject Codex\'s proposal. Do not pass the user\'s message through as is. ' +
  'Write a short brief: Goal; Context (needed files, decisions, findings); Constraints (style, scope, exclusions); ' +
  'Done when; Verify with (check and expected result). Tell Codex to work token-efficiently, read only what it needs, ' +
  'and use installed skills that fit (simple solutions, test-first, debugging, terse output). ' +
  'End report: files changed; checks and results (including failed or skipped); Notes for the lead only for material risks, disagreements or suggestions. ' +
  'Never omit failed/skipped checks, blockers or uncertainty. If the brief conflicts with the code, stop and report. ' +
  'Tell Codex: do not retry or work around sandbox, permission or network denials; report blocked. ' +
  'Keep your own brief and replies short; read only what you need and use fitting installed skills.';
const RTK_BRIEF = 'RTK is installed: tell Codex to prefix its shell commands with rtk (for example rtk git status) to cut command output.';
// The brief text, with the RTK line only when the rtk CLI is on PATH: Codex
// has no hook to add the prefix for it.
const brief = () => (sync.rtkBinary() ? `${BRIEF} ${RTK_BRIEF}` : BRIEF);
const reviewRule = (fullAccess) => 'Review the diff the wrapper prints after --write tasks (git diff only for background tasks or a cut diff), not whole files: ' +
  'each hunk must trace to the brief; reject out-of-scope changes and overbuilt code (needless abstraction); read what new tests assert; run the final relevant check yourself. ' +
  'Check advice against the code. Weigh Notes for the lead: act on each or tell the user why not. ' +
  `Fix issues under ~10 lines yourself; else send back with ${fullAccess ? '--write --resume-last for full-access tasks, --resume-last for others' : '--resume-last'}. ` +
  'After two send-backs per task, stop and report to the user. Give a one- or two-line outcome.';

// The user notice for a session on a model below Opus that is about to review
// Codex work, or null. Once per session and model; only the user can switch
// models, so it does not go to Claude.
function reviewerNotice(state, sessionId, family) {
  if (!sessionId || !family || MODEL_RANK[family] >= MODEL_RANK.opus) return null;
  if (state.sessions?.[sessionId]?.reviewerNote === family) return null;
  st.putSessionSetting(state, sessionId, 'reviewerNote', family);
  return `Jev: Claude reviews Codex's work on this session's model (${family}). /model opus gives a stronger final review.`;
}

const DIRECT_ASK = 'If the user\'s message explicitly asks you (Claude) to do the work yourself, do it here instead.';
// After the first Codex note of a session (or since its last compaction) the
// full brief and review text is already in Claude's context, so later notes
// only point back to it (st.guidedFor).

const taskCommand = (flags) => codex.taskCommand(flags, '<the brief>');
const STDIN_RULE = 'Keep the brief in the quoted heredoc, never an argument; put flags before <<.';
const SANDBOX_RULE = 'Tasks without --write are read-only; add --write for writing checks (temp-dir tests, builds). --resume-last keeps a read-only thread read-only; start fresh with --write. Codex may have no network: keep web steps here.';
const FULL_ACCESS = '--write tasks have full access (network, devices, VMs). Web and VM steps can go to Codex with --write.';
const limitLine = ({ codexLimits: limits, codexFullAccess }) => (limits?.readonly ? 'Codex recently hit a read-only sandbox: pass --write for checks that write. ' : '') +
  (!codexFullAccess && limits?.network ? 'Codex recently hit a network denial: do web steps yourself, and tell Codex to report blocked commands without retrying. ' : '');
// The companion resumes the latest Codex task thread of this Claude session.
const RESUME_RULE = 'Follow-ups (fixes, send-backs, answers to notes): --resume-last keeps context in the latest completed task in this session. ' +
  'Without it, tasks start new threads. If another task is in flight or finished later, start fresh with a self-contained brief.';
const shortRules = (opts) => 'Flags: --model, --effort, --write as needed. ' +
  (opts.codexFullAccess ? `${FULL_ACCESS} ` : '') + `${limitLine(opts)}Same Codex rules as earlier this session.`;
const taskRules = (opts) => {
  const rules = opts.codexFullAccess
    ? `Tasks without --write are read-only. ${FULL_ACCESS} --write --resume-last resumes the latest completed full-access task in this repo. If unsure, start fresh.`
    : `The wrapper runs companion task. ${SANDBOX_RULE} ${RESUME_RULE}`;
  return `${STDIN_RULE} ${rules} ${limitLine(opts)}`;
};
const projectInstructionNote = (cwd) => {
  const project = sync.projectInstructions(cwd);
  return project.readsProject ? `${project.line}. Claude can omit those project rules from the brief.\n` : '';
};

// opts.review: Claude checks each Codex result and fixes small issues
// itself. opts.guided: this session already has the full text.
function codexCall(choice, companion, opts = {}) {
  const { review, guided, codexFullAccess, cwd } = opts;
  const flags = [
    choice.model ? `--model ${choice.model}` : null,
    choice.effort ? `--effort ${choice.effort}` : null,
  ].filter(Boolean).join(' ');
  if (guided) return `with one Bash call:\n${taskCommand(flags)}\n${shortRules(opts)}`;
  return 'with one Bash call from this conversation, not the codex:codex-rescue agent (that agent runs on Claude):\n' +
    // Forward slashes work in Git Bash on Windows too.
    `${taskCommand(flags)}\n` +
    `${brief()}\n${projectInstructionNote(cwd)}` +
    `${taskRules(opts)}For long multi-step work add --background; it prints a job ID. ` +
    (codexFullAccess ? 'Check with ' :
      'Then, if the Monitor tool is available, run this with it to get Codex\'s progress as it works (it exits when the job ends):\n' +
      `node "${path.join(__dirname, 'jev-codex-jobs.js').replace(/\\/g, '/')}" watch <job-id>\n` +
      'Otherwise check with ') +
    `${codex.runCommand('status <job-id>')}. Read final output with ${codex.runCommand('result <job-id>')}.` +
    (review ? `\n${reviewRule(codexFullAccess)}` : '');
}

// A routing override at the start of a message: "+large fix the parser".
// Not "!": a leading "!" puts Claude Code's prompt into bash mode. Returns
// { target: 'tier' | 'codex' | 'claude' | 'fable', tier, token } or null.
const OVERRIDE = /^\+(tiny|everyday|large|hardest|claude|fable|astra|codex(?::(tiny|everyday|large|hardest|astra))?)(?=\s|$)/i;

function parseOverride(prompt) {
  const m = OVERRIDE.exec(prompt.trim());
  if (!m) return null;
  const word = m[1].toLowerCase();
  if (word === 'claude') return { target: 'claude', tier: null, token: m[0] };
  if (word === 'fable') return { target: 'fable', tier: null, token: m[0] };
  if (word === 'astra') return { target: 'codex', tier: 'astra', token: m[0] };
  if (word.startsWith('codex')) return { target: 'codex', tier: (m[2] || 'everyday').toLowerCase(), token: m[0] };
  return { target: 'tier', tier: word, token: m[0] };
}

// Note and route for an override. Returns { note, route: [target, model, how],
// effort?, notice? } (route and effort as in setRoute); notice goes to the user when Codex was
// asked for but may not run.
function overrideAdvice(o, ctx) {
  const prefix = o.token
    ? `The "${o.token}" prefix on this message is a Jev routing override from the user, not part of the task. `
    : 'The user explicitly requested this model for the work. ';
  if (o.target === 'claude') {
    return { note: `${prefix}Handle this message here in this session, without delegating it.`, route: ['claude', ctx.sessionFamily, 'session'] };
  }
  if (o.target === 'fable') {
    if (ctx.sessionFamily === 'fable') return { note: `${prefix}Handle this message here in this Fable session.`, route: ['claude', 'fable', 'session'] };
    // No assistant turn or /model switch yet, so the session may already be
    // Fable. Claude knows its own model; the hook does not.
    const unknown = !ctx.sessionFamily;
    return {
      note: `${prefix}${unknown ? 'If this session already runs Fable, handle this message here. Otherwise delegate' : 'Delegate'} it without asking with the Agent tool, subagent_type: "general-purpose", model: "fable", and a self-contained prompt that carries any context it needs from this conversation.${helperBrief(ctx.helperGuided)}`,
      route: ['claude', 'fable', 'suggested'],
    };
  }
  if (o.target === 'tier') {
    const info = TIER_INFO[o.tier];
    return {
      note: `${prefix}The user wants it done by the "${info.agent}" subagent (${helperLabel(info)}). Delegate it without asking, ` +
        `with a self-contained prompt that carries any context it needs from this conversation.${helperBrief(ctx.helperGuided)}`,
      route: ['claude', info.model, 'suggested'],
      effort: info.effort,
    };
  }
  const companion = codex.companionPath();
  if (!ctx.codexNow.available || !companion) {
    return {
      note: `${prefix}The user asked for Codex, but Codex is not available, so handle it here.`,
      route: ['claude', ctx.sessionFamily, 'session'],
      notice: `Jev: ${o.token ? `"${o.token.trim()}"` : 'Astra request'} ignored: Codex is not available (needs the codex plugin enabled and the codex CLI on PATH).`,
    };
  }
  const choice = codex.tierChoice(o.tier === 'astra' ? 'hardest' : o.tier, o.tier === 'astra' ? {} : ctx.overrides, ctx.codexCache, true);
  // tierChoice drops a model Codex does not list. The user and Claude are
  // told, so neither assumes the asked-for model ran. Everyday is Codex's
  // default by definition, so it needs no notice.
  const what = choice.model || o.tier === 'everyday' ? null
    : o.tier === 'astra' ? 'no frontier model' : `no model for the ${o.tier} size`;
  const asked = o.token ? `"${o.token.trim()}"` : 'Astra request';
  const lead = what
    ? `${o.token ? prefix : ''}The user asked for ${o.tier === 'astra' ? 'Astra' : `Codex's ${o.tier} model`}, but Codex's model list has ${what}, so this runs on Codex's default model. `
    : prefix;
  return {
    note: `${lead}Route it to Codex ${codexCall(choice, companion, ctx)}`,
    route: ['codex', choice.model || 'default', 'suggested'],
    notice: [
      what ? `Jev: ${asked}${o.tier === 'astra' ? ' cannot use Astra' : ''}: Codex's model list has ${what}, so it runs on Codex's default model.` : null,
      // Asked for explicitly, so it goes even when usage looks high; the user
      // hears why it may fail.
      ctx.codexNow.ok ? null : `Jev: sending to Codex as asked, but ${ctx.codexNow.text}.`,
    ].filter(Boolean).join('\n') || null,
  };
}

// Asked in the same call as size when a previous prompt from this session is
// known. Output tokens are free, so the extra question costs only the
// previous prompt's input tokens.
const SHIFT_QUESTION = {
  type: 'noul',
  instructions: 'Does the message start a new task unrelated to the previous message, so earlier conversation context is no longer needed?',
  criteria: {
    true: 'a different topic or task; the earlier work is not needed to answer it',
    false: 'continues, follows up on, or depends on the previous task',
  },
};

// Below this confidence a size or model answer is not acted on.
const CONFIDENT = 0.6;

async function classify(prompt, previous, apiKey, timeoutMs = TIMEOUT_MS) {
  const state = { message: sanitize(prompt) };
  const questions = {
    size: {
      type: 'choice',
      instructions: "What's the smallest job size the message needs?",
      criteria: {
        tiny: 'a lookup, a rename, a one-line answer or a one-line code change',
        everyday: 'a normal email, post, or short document; a one-file code fix or a small feature',
        large: 'a multi-file build or change, a broad investigation, research, or a full report',
        hardest: 'strategy, or anything where a wrong call is expensive',
      },
    },
    contained: {
      type: 'noul',
      instructions: 'Could a helper with no access to the earlier conversation do this task from the message alone, plus any files or links it names?',
      criteria: {
        true: 'the message states the whole task; nothing said earlier is needed',
        false: 'it refers to or builds on earlier work, decisions, or answers ("that", "now do the next one", "yes")',
      },
    },
    heavy: {
      type: 'noul',
      instructions: 'Will doing this task produce a lot of intermediate output the final answer does not need, such as reading many files, long logs, test runs, or web research?',
      criteria: {
        true: 'many reads, searches, or long command output along the way',
        false: 'a direct answer or a small, targeted change',
      },
    },
    // Codex runs read-only by default and its sandbox may have no network, so
    // web work stays with Claude or a Claude helper (routeAdvice).
    web: {
      type: 'noul',
      instructions: 'Does the task need the internet: web search, fetching URLs, or cloning or downloading from the network?',
      criteria: {
        true: 'it needs web search, a URL fetch, or a network download',
        false: 'local files, code, and knowledge are enough',
      },
    },
    coding: {
      type: 'noul',
      instructions: 'Is this a software engineering task on code or a repository: writing, changing, debugging, testing, or reviewing code?',
      criteria: {
        true: 'the work is on code, scripts, config, or a repository',
        false: 'prose, a lookup, planning, or a question not about code',
      },
    },
    self: {
      type: 'noul',
      instructions: 'Does the message explicitly ask the assistant it is addressed to (Claude) to do the work itself, rather than hand it to another agent or model?',
      criteria: {
        true: 'it asks Claude itself to do it: "do it yourself", "use Claude for this", "don\'t delegate"',
        false: 'it does not say who should do the work',
      },
    },
    model: {
      type: 'choice',
      // Sent with every sized prompt: keep it short. The none criterion names
      // the cases a name match gets wrong, since this answer alone can start
      // the most expensive route.
      instructions: 'Does the user, in their own words, ask the Fable or Astra AI model to do this work?',
      criteria: {
        none: 'no such request: the name is only mentioned, is in quoted or pasted text (a log, email, code, someone else\'s words), is refused ("don\'t use fable"), or means something else (a story, the Fable compiler, Astra DB)',
        fable: 'the user asks the Fable model to do this work, such as "use fable for this"',
        astra: 'the user asks the Astra model to do this work, such as "have astra do it"',
      },
    },
    effort: {
      type: 'score',
      instructions: 'How much reasoning effort does the message need, regardless of how big the job is?',
      criteria: [
        'low: mechanical or obvious, little thinking needed',
        'medium: normal work with a few decisions',
        'high: multi-step reasoning or careful design',
        'xhigh: hard reasoning where a wrong call is expensive',
      ],
    },
  };
  if (previous) {
    state.previous_message = previous;
    questions.shift = SHIFT_QUESTION;
  }
  const data = await askJev(state, questions, { apiKey, timeoutMs });
  const answer = data.answers && data.answers.size;
  if (!answer) throw new Error('response had no size answer');
  const noul = (key) => {
    const value = data.answers[key] && data.answers[key].noul;
    return Number.isFinite(value) ? value : null;
  };
  // Gated like size: an unsure "fable" or "astra" must not spend the most
  // expensive route on a message that only mentions the name.
  const model = data.answers.model;
  const asked = model && ['fable', 'astra'].includes(model.choice) && Number.isFinite(model.confidence) && model.confidence >= CONFIDENT;
  return {
    size: answer.choice,
    confidence: answer.confidence,
    shift: noul('shift'),
    contained: noul('contained'),
    heavy: noul('heavy'),
    coding: noul('coding'),
    web: noul('web'),
    self: noul('self'),
    model: asked ? model.choice : 'none',
    effort: effortLevel(data.answers.effort && data.answers.effort.score),
    cost: (data.usage && data.usage.cost) || 0,
  };
}

// Cheap local check for a model the user can ask for by name.
const NAMES_MODEL = /\b(fable|astra)\b/i;

function looksSkippable(prompt) {
  const trimmed = prompt.trim();
  if (trimmed.startsWith('/')) return true;
  if (trimmed.length < 20) return true;
  if (/^(yes|no|ok|okay|sure|do that|go ahead|continue|thanks|please)\b/i.test(trimmed) && trimmed.length < 40) return true;
  return false;
}

// Pure decision helpers (exported for the tests in test/) and the usage
// helpers shared with the mid-turn usage watch (jev-usage-watch.js).
module.exports = {
  TIER_INFO, MODEL_RANK, modelFamily, transcriptModel, delegationAdvice,
  routeAdvice, limitKey, limitNoticeFor, modelChangeNotice, looksSkippable, subStepAdvice, parseOverride, overrideAdvice, askedClaude,
  coldCache, coldGuardReason, modelStreak, effortLevel, effortStreak, sessionEffort,
  claudePeak, claudeLow, paceText, codexStatus, autoTransfer, transferredRecently, unsureHasSteps, fmtReset, recordTransfer, transferNotice, readState, writeState, setRoute,
  THRESHOLDS: { route: CLAUDE_ROUTE_PCT, transfer: CLAUDE_TRANSFER_PCT, auto: AUTO_TRANSFER_PCT, codexMax: CODEX_MAX_PCT },
};

if (require.main === module) main();

function main() {
  let input = '';
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', async () => {
    // Counted from process start, as Claude Code's 5 s hook timeout is: Node
    // startup on a loaded machine can take most of a second.
    const deadline = Math.floor(performance.timeOrigin) + 4000;
    writeDeadline = deadline + 150;
    const remaining = () => Math.max(0, deadline - Date.now() - 100);
    const state = readState();
    if (!state.enabled) return;
    // Notices go to the user (systemMessage), context notes to Claude. Written
    // in `finally` so a limit notice still shows when sizing is skipped or fails.
    const output = {};
    const notices = [];
    let transfer = null;
    // Declared here so the transfer record in `finally` can name the session.
    let sessionId = null;
    let claude = null;
    let codexNow = null;
    try {
      let prompt;
      let transcriptPath;
      let cwd;
      try {
        const hookInput = JSON.parse(input);
        prompt = (hookInput.prompt || '').trim();
        sessionId = hookInput.session_id || null;
        transcriptPath = hookInput.transcript_path || null;
        cwd = hookInput.cwd || null;
      } catch (e) {
        recordSilent(state, 'failed', 'hook input was not valid JSON');
        return;
      }
      if (!prompt) return;

      // Before anything else: a blocked message gets no Jev call. Slash
      // commands pass, so /compact and /clear always work.
      if (state.coldGuard && sessionId && !prompt.startsWith('/')) {
        const cold = coldCache(sessionId, Date.now() / 1000);
        if (cold && state.sessions[sessionId]?.coldGuardKey !== cold.key && state.coldGuardKey !== cold.key) {
          st.putSessionSetting(state, sessionId, 'coldGuardKey', cold.key);
          writeState(state);
          output.decision = 'block';
          output.reason = coldGuardReason(cold);
          return;
        }
      }

      claude = claudePeak();
      let codexCache = codex.readCache();
      // After a break (a resumed session, say) the cache is too old to route
      // by, or predates a reset. Read it now: a background refresh would only
      // help the next prompt, leaving this one on Claude. Takes ~0.7 s and
      // leaves the Jev call at least 2 s.
      const refreshMs = Math.min(CODEX_REFRESH_MS, remaining() - 2000);
      if (codex.codexAvailable() && refreshMs >= 500 && codex.cacheOutdated(codexCache, CODEX_CACHE_USABLE_MS)) {
        codexCache = await codex.refreshOrRecord(refreshMs);
      }
      codex.refreshInBackgroundIfStale(codexCache);
      codexNow = codexStatus(codexCache);
      const models = codexNow.available ? modelChangeNotice(state.codexModelsSeen, codexCache) : null;
      if (models) {
        state.codexModelsSeen = models.seen;
        if (models.text) notices.push(models.text);
        writeState(state);
      }
      // Started now so it runs alongside the Jev call; awaited in `finally`.
      if (state.autoTransfer && codexNow.available && claude && claude.pct >= AUTO_TRANSFER_PCT && transcriptPath && !transferredRecently(state, sessionId)) {
        if (remaining() > 300) transfer = autoTransfer(transcriptPath, sessionId, cwd, Math.min(TRANSFER_TIMEOUT_MS, remaining()));
      }
      const isLow = claudeLow(claude);
      const limitNotice = limitNoticeFor(claude, codexNow, state.autoTransfer);
      // Once per window, reset and level, so the notice doesn't repeat on every prompt.
      if (limitNotice && state.limitNotice !== limitNotice.key) {
        state.limitNotice = limitNotice.key;
        notices.push(limitNotice.text);
        writeState(state);
      }
      // This prompt is routed, or the session copied, with the crossing in
      // view, so the tool hook (jev-usage-watch.js, same key) has nothing to
      // add in this session.
      const limitNote = transfer ? limitKey(claude, 'auto') : limitNotice && limitNotice.key;
      if (limitNote && sessionId && state.sessions[sessionId]?.limitNote !== limitNote) {
        st.putSessionSetting(state, sessionId, 'limitNote', limitNote);
        writeState(state);
      }

      // Codex's AGENTS.md is generated locally, cheap enough to keep in sync on
      // every prompt. RTK hook setup is too slow for this hook, so it only
      // gets a once-per-session pointer.
      if (state.sync && remaining() > 300) {
        try {
          const synced = sync.syncAgents({ style: skills.outputStyle(state.outputStyle).skill });
          if (synced === 'updated') {
            notices.push('Jev: regenerated ~/.codex/AGENTS.md to match CLAUDE.md, RTK and the output-style skill. Stop this with /mynameisjev:sync off.');
          } else if (synced.startsWith('skipped: ') && synced !== 'skipped: Codex not installed' && sessionId && state.sessions[sessionId]?.syncSkip !== synced) {
            // Sync is on but did nothing: said once per session and reason,
            // or Codex keeps running on stale instructions unnoticed. With no
            // Codex there is nothing to keep in sync.
            st.putSessionSetting(state, sessionId, 'syncSkip', synced);
            writeState(state);
            notices.push(`Jev: ~/.codex/AGENTS.md was not regenerated (${synced.slice('skipped: '.length)}). Run /mynameisjev:sync for details, or stop this with /mynameisjev:sync off.`);
          }
        } catch (e) {
          notices.push(`Jev: could not regenerate ~/.codex/AGENTS.md (${e.message}).`);
        }
      }
      // Daily update check runs in the background (jev-updates.js); its result
      // is announced once, on the first prompt after it lands.
      if (state.updates && remaining() > 300) {
        updates.refreshInBackgroundIfStale();
        const found = updates.readCache();
        if (found && found.checkedAt !== state.updatesNoticeAt) {
          const parts = [];
          if (found.updates.length > 0) {
            parts.push(`${found.updates.length} update${found.updates.length > 1 ? 's' : ''} available: ` +
              `${found.updates.map(updates.describe).join('; ')}. Run /mynameisjev:update to apply.`);
          }
          if (found.missing && found.missing.length > 0) {
            parts.push(`Not on Codex: ${found.missing.join(', ')}. Jev does not install plugins.`);
          }
          state.updatesNoticeAt = found.checkedAt;
          writeState(state);
          if (parts.length > 0) notices.push(`Jev: ${parts.join(' ')}`);
        }
      }
      if (sessionId && state.setupNoticeSession !== sessionId) {
        const missing = [];
        if (state.sync && !sync.rtkClaudeHook()) missing.push("RTK's Claude hook");
        if (missing.length > 0) {
          state.setupNoticeSession = sessionId;
          writeState(state);
          notices.push(`Jev: ${missing.join(' and ')} not active in Claude Code; run /mynameisjev:sync to install.`);
        }
      }

      // Every message runs on the session model unless a note below says
      // otherwise.
      const sessionFamily = sessionModelFamily(sessionId, transcriptPath);
      setRoute(state, 'claude', sessionFamily, 'session', sessionId);
      // Marks the turn for the tiebreak cap (jev-tiebreak.js); unlike
      // route.at, nothing else changes it mid-turn. Kept per session so a
      // prompt elsewhere does not start a new turn here; the global one
      // serves callers with no session ID.
      state.promptAt = new Date().toISOString();
      if (sessionId) st.putSessionSetting(state, sessionId, 'promptAt', state.promptAt);
      tiebreak.startTurn(state, sessionId);

      const project = st.readProjectConfig(st.projectDir(cwd));
      if (project && project.error && state.projectNotice !== `${sessionId}:${project.path}`) {
        state.projectNotice = `${sessionId}:${project.path}`;
        notices.push(`Jev: ${project.path} is not usable (${project.error}), so Jev does not size messages in this project until it is fixed.`);
      }
      const prefer = st.preferFor(state, sessionId, project);
      const review = st.reviewFor(state, sessionId);
      const guided = st.guidedFor(state, sessionId, review);
      const codexOpts = { review, guided, codexFullAccess: state.codexFullAccess === true, codexLimits: state.codexLimits, cwd };
      const helperGuided = st.helperGuidedFor(state, sessionId);
      // For every note that routes work to Codex.
      const markCodexNote = () => {
        st.markGuided(state, sessionId, review);
        const notice = review && reviewerNotice(state, sessionId, sessionFamily);
        if (notice) notices.push(notice);
      };

      // Overrides need no Jev call, so they work without a key and in
      // projects that turn sizing off.
      const override = parseOverride(prompt);
      // Routes this message as an explicit request says, whether a "+" prefix
      // or plain language. `count` bumps the stat for the caller's kind of
      // request, given the advice.
      const applyOverride = (request, count) => {
        const o = overrideAdvice(request, { sessionFamily, codexNow, codexCache, overrides: state.codexTiers, helperGuided, ...codexOpts });
        count(o);
        if (o.route[0] === 'codex') markCodexNote();
        else if (o.route[2] === 'suggested') st.markHelperGuided(state, sessionId);
        setRoute(state, ...o.route, sessionId, o.effort);
        state.lastSilent = null;
        writeState(state);
        if (o.notice) notices.push(o.notice);
        output.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext: o.note };
      };
      if (override) {
        applyOverride(override, () => { state.stats.forced += 1; });
        return;
      }

      if (project && !project.router) {
        recordSilent(state, 'skipped', project.error ? 'project config unusable' : 'sizing off for this project');
        return;
      }

      const apiKey = process.env.OPENROUTER_API_KEY;
      if (!apiKey) {
        recordSilent(state, 'failed', 'OPENROUTER_API_KEY not set');
        return;
      }

      // A short message that names Fable or Astra still goes to Jev: only the
      // model question can tell a request ("have Astra do it") from a mention.
      if (looksSkippable(prompt) && (prompt.startsWith('/') || !NAMES_MODEL.test(prompt))) {
        recordSilent(state, 'skipped', 'short or slash-command message');
        return;
      }

      // Only compare prompts from the same session: a new session already has a
      // fresh context, so a topic change there needs no /clear. Updated before
      // the request so a failed call still leaves the right baseline.
      const last = state.lastPrompt;
      const previous = sessionId && last && last.session === sessionId
        ? sanitize(last.text) : null;
      state.lastPrompt = sessionId ? { session: sessionId, text: sanitize(prompt) } : null;

      let result;
      try {
        if (remaining() < 300) return;
        result = await classify(prompt, previous, apiKey, Math.min(TIMEOUT_MS, remaining()));
      } catch (e) {
        const timedOut = e.name === 'AbortError';
        // Short form for the status line's JEV segment.
        state.lastCall = { at: new Date().toISOString(), ok: false, error: timedOut ? 'timeout' : e.message };
        recordSilent(state, 'failed', timedOut ? `timeout after ${TIMEOUT_MS}ms` : `request failed: ${e.message}`);
        return;
      }

      state.lastCall = { at: new Date().toISOString(), ok: true };
      st.addCost(state, 'sizing', result.cost);

      // Topic-shift notice goes to the user, not Claude: only the user can run
      // /clear or /compact, and a systemMessage adds nothing to Claude's context.
      if (result.shift !== null && result.shift >= SHIFT_THRESHOLD) {
        state.stats.shift += 1;
        notices.push(`Jev: this looks like a new task (p ${result.shift.toFixed(2)}). ` +
          'Run /clear to drop the old context for free, or /compact to keep a summary. ' +
          '/mynameisjev:handoff first saves a note of the old task to pick up later.');
      }

      // An explicit model request uses the same route as its prefix. A request
      // to do the work in this session takes precedence over delegation.
      if (result.model !== 'none' && !askedClaude(result)) {
        // Counted as the note it gives; `forced` is for "+" prefixes only.
        applyOverride({ target: result.model === 'fable' ? 'fable' : 'codex', tier: result.model === 'astra' ? 'astra' : null, token: null }, (o) => {
          if (o.route[0] === 'codex') state.stats.codex += 1;
          else if (o.route[2] === 'suggested') state.stats.helper += 1;
        });
        return;
      }

      const tier = TIER_INFO[result.size] ? result.size : null;
      const confident = Number.isFinite(result.confidence);
      if (!tier || !confident || result.confidence < CONFIDENT) {
        recordSilent(state, 'unsure', !tier ? `unknown size "${result.size}"`
          : !confident ? `${tier} with no confidence`
            : `${tier} at confidence ${result.confidence.toFixed(2)} (< 0.60)`);
        // Unsized work still runs on Claude; with Claude low, point its
        // self-contained steps at Codex anyway, when it has some worth handing off.
        const companion = codex.companionPath();
        if ((isLow || prefer === 'codex') && codexNow.ok && companion && !askedClaude(result) && unsureHasSteps(result)) {
          setRoute(state, 'codex', 'steps', 'suggested', sessionId);
          markCodexNote();
          writeState(state);
          output.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext: subStepAdvice(isLow ? claude : null, companion, codexOpts) };
        }
      } else {
        // Tier counts record sizing; `suppressed` (outside the total) counts
        // sized messages that got no note because delegating would not pay off.
        state.stats[tier] += 1;
        const streak = modelStreak(state.modelStreak, sessionId, sessionFamily, tier);
        state.modelStreak = streak.streak;
        if (streak.notice) notices.push(streak.notice);
        const effort = effortStreak(state.effortStreak, sessionId, sessionEffort(sessionId), result.effort);
        state.effortStreak = effort.streak;
        if (effort.notice) {
          notices.push(effort.notice);
          state.stats.effortNotices = (state.stats.effortNotices || 0) + 1;
        }
        const advice = routeAdvice(tier, result, {
          sessionFamily,
          claude,
          claudeLow: isLow,
          preferCodex: prefer === 'codex',
          ...codexOpts,
          helperGuided,
          codexNow,
          codexCache,
          overrides: state.codexTiers,
        });
        if (advice.note) {
          if (advice.codex) {
            state.stats.codex += 1;
            markCodexNote();
          } else {
            state.stats.helper += 1;
            st.markHelperGuided(state, sessionId);
          }
          setRoute(state, advice.codex ? 'codex' : 'claude', advice.model, 'suggested', sessionId, advice.effort);
          writeState(state);
          output.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext: advice.note };
        } else {
          recordSilent(state, 'suppressed', advice.suppress);
        }
      }
    } catch (e) {
      // Silent fail — router must never block a prompt.
      recordSilent(state, 'failed', `unexpected error: ${e.message}`);
    } finally {
      if (transfer) {
        const t = await transfer;
        recordTransfer(state, t, sessionId);
        notices.unshift(transferNotice(claude, codexNow, t));
      }
      if (notices.length > 0) output.systemMessage = notices.join('\n');
      if (Object.keys(output).length > 0) process.stdout.write(JSON.stringify(output));
    }
  });
}
