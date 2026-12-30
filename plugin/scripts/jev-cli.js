#!/usr/bin/env node
// jev-cli — backs the /mynameisjev:* commands: on/off/status, Claude and Codex
// usage limits, the Codex model per size tier, and the opt-in features
// (output style, sync, updates, auto-transfer, status line).

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const st = require('./jev-state');
const codex = require('./jev-codex');
const skills = require('./jev-skills');
const sync = require('./jev-sync');
const plugins = require('./jev-plugins');
const updates = require('./jev-updates');
const tiebreak = require('./jev-tiebreak');

const state = st.readState();
function saveSettings() {
  if (!st.writeState(state, { waitMs: 5000 })) throw new Error("could not save settings: state file is locked by another process; try again");
}

const [command = 'status', ...rawArgs] = process.argv.slice(2);
const cmd = command.toLowerCase();
const args = cmd === 'style' ? rawArgs : rawArgs.map((a) => a.toLowerCase());
const print = (lines) => lines.forEach((l) => console.log(l));
const onOff = (b) => (b ? 'on' : 'off');
const codexAccess = () => `Codex access: ${state.codexFullAccess === true ? 'full' : 'sandbox'}`;
// Claude Code sets this for commands run in a session; the hooks get the
// same ID as session_id.
const sessionId = process.env.CLAUDE_CODE_SESSION_ID || null;

const COMMANDS = {
  on, off, status, limits, codex: codexCommand, sync: syncCommand, style: styleCommand,
  update: updateCommand, transfer: transferCommand, statusline: statuslineCommand, prefer: preferCommand, review: reviewCommand,
  report, coldguard: coldguardCommand, handoff: handoffPath, enforce: enforceCommand,
  decide: decideCommand, check: checkCommand, compare: compareCommand,
  tiebreak: tiebreakCommand, 'tiebreak-status': tiebreakStatus,
};
// Most arguments a command takes; extra ones are refused before any state
// write. Commands not listed parse their own arguments.
const MAX_ARGS = {
  on: 0, off: 0, status: 0, limits: 0, handoff: 0, 'tiebreak-status': 0,
  report: 1, sync: 1, style: 1, update: 1, transfer: 1, coldguard: 1, enforce: 1, check: 1, tiebreak: 1,
  statusline: 2, codex: 4,
};

(async () => {
  const run = COMMANDS[cmd];
  if (!run) {
    console.log(`Unknown command "${cmd}". Commands: ${Object.keys(COMMANDS).join(', ')}.`);
    return;
  }
  try {
    if (args.length > (MAX_ARGS[cmd] ?? Infinity)) {
      throw new Error(`/mynameisjev:${cmd} takes at most ${MAX_ARGS[cmd]} argument${MAX_ARGS[cmd] === 1 ? '' : 's'}, got: ${args.join(' ')}`);
    }
    await run(args);
  } catch (e) {
    console.log(`Error: ${e.message}`);
  }
})();

// Flip a boolean feature flag from an "on"/"off" argument. Returns true when
// the argument was handled.
function toggle(key, label, arg) {
  if (arg !== 'on' && arg !== 'off') return false;
  state[key] = arg === 'on';
  saveSettings();
  console.log(`${label}: ${arg}.`);
  return true;
}

async function on() {
  state.enabled = true;
  saveSettings();
  console.log('Jev router: ON');
  if (!process.env.OPENROUTER_API_KEY) {
    console.log('WARNING: OPENROUTER_API_KEY is not set in this shell, so the router stays silent. Add it to your shell profile and restart Claude Code.');
  }
  console.log('While on, your message text is sent to OpenRouter/TypeSafe for sizing. Turn it off for private work: /mynameisjev:off');
  if (state.sync) {
    const chosen = skills.outputStyle(state.outputStyle);
    print(await sync.ensureAll({ style: chosen.skill, reason: chosen.reason }));
  }
}

async function off() {
  state.enabled = false;
  saveSettings();
  console.log('Jev router: OFF');
}

async function status() {
  const s = state.stats;
  const total = s.tiny + s.everyday + s.large + s.hardest + s.unsure + s.skipped + s.failed;
  const available = codex.codexAvailable();
  print([
    `Jev router: ${state.enabled ? 'ON' : 'OFF'}`,
    'Messages sized:',
    `  tiny (haiku):     ${s.tiny}`,
    `  everyday (sonnet):${s.everyday}`,
    `  large (opus):     ${s.large}`,
    `  hardest (opus):   ${s.hardest}`,
    `  unsure (<60%):    ${s.unsure}`,
    `  skipped (short):  ${s.skipped}`,
    `  failed (error):   ${s.failed}`,
    `  total seen:       ${total}`,
    // These overlap the size counts above, so they stay out of the total.
    `Topic shifts flagged: ${s.shift}`,
    `Delegation notes suppressed (no gain): ${s.suppressed}`,
    `Effort suggestions shown: ${s.effortNotices || 0}`,
    `Jev cost so far: $${state.cost.toFixed(6)}`,
  ]);
  if (state.lastSilent) console.log(`Last silent: ${state.lastSilent.reason} (${state.lastSilent.at})`);
  const project = st.readProjectConfig(st.projectDir(process.cwd()));
  if (project) {
    console.log(project.error
      ? `Project config: ${project.path} is not usable (${project.error}); sizing is off here until it is fixed.`
      : `Project config: ${project.path}: sizing ${project.router ? 'on' : 'off'}${project.prefer ? `, prefer ${project.prefer}` : ''}`);
  }

  console.log(`Codex: ${available ? 'available' : 'not available (needs the codex plugin enabled and the codex CLI on PATH)'}`);
  console.log(codexAccess());
  print(sync.projectInstructions(st.projectDir(process.cwd())).lines);
  if (available) {
    const usable = project && !project.error ? project : null;
    console.log(`Prefer: ${st.preferFor(state, sessionId, usable)} in this session, ${state.prefer} by default (/mynameisjev:prefer [--default] codex | claude)`);
    console.log(`Review of Codex work: ${onOff(st.reviewFor(state, sessionId))} in this session, ${onOff(state.review !== false)} by default (/mynameisjev:review [--default] on | off)`);
    console.log(`Routed to Codex: ${s.codex}`);
    console.log(`Auto-transfer: ${onOff(state.autoTransfer)}, transfers so far: ${s.transfers}` +
      (state.lastTransfer ? ` (latest: codex resume ${state.lastTransfer.threadId})` : ''));
  }

  console.log(`Features: output style ${state.outputStyle || 'off'}, sync ${onOff(state.sync)}, daily update check ${onOff(state.updates)}, cold-cache guard ${onOff(state.coldGuard)}, enforce hand-offs ${onOff(state.enforce)}, completeness check ${onOff(state.completeCheck)}, tiebreak ${onOff(state.tiebreak)}`);
  if (state.tiebreak || s.tiebreaks) console.log(`Tiebreak calls: ${s.tiebreaks || 0}`);
  if (state.completeCheck || s.checks) console.log(`Completeness checks: ${s.checks || 0} run, ${s.checkBlocks || 0} continued (${s.checkScope || 0} for edits beyond the request)`);
  const style = skills.outputStyle(state.outputStyle);
  if (state.outputStyle) console.log(`Output style: ${state.outputStyle}, ${style.skill ? style.skill.id : style.reason}, Codex block ${skills.codexStatus()}`);
  if (state.sync) {
    const rtk = sync.rtkStatus();
    const yn = (b) => (b ? 'active' : 'missing');
    console.log(`RTK: binary ${rtk.binary ? 'found' : 'missing'}, Claude hook ${yn(rtk.claudeHook)}${available ? `, Codex rules ${yn(rtk.codexRules)}` : ''}`);
    if (available) console.log(`Codex AGENTS.md: ${sync.agentsStatus({ style: style.skill })}`);
    // `codex plugin list` takes about half a second, so only with sync on.
    try {
      const pairs = await plugins.pluginPairs();
      if (available && !pairs.length) console.log('Plugins on both sides: none found');
      pairs.forEach((p) => console.log(`Plugins on both sides: ${plugins.describePair(p)}`));
    } catch (e) {
      console.log(`Plugins on both sides: discovery failed (${e.message})`);
    }
  }
  statusLineOverrideWarnings().forEach((w) => console.log(w));
  if (state.updates) {
    const found = updates.readCache();
    console.log(`Updates: ${found ? `${found.updates.length} available, checked ${new Date(found.checkedAt).toLocaleString()}` : 'not checked yet'}`);
  }
}

// What the router did and what it saved: notes given vs hand-offs that ran,
// and the tokens the helper subagents used per model.
// Jev calls and cost per feature. Cost recorded before per-feature tracking
// (0.3.14) only reached the total, so it shows as "earlier", with the
// messages sized before then (the sizing stats count every sizing call).
function printCosts() {
  const features = ['sizing', 'check', 'decide', 'compare', 'tiebreak'];
  const used = features.filter((f) => state.costs[f] && state.costs[f].calls > 0);
  const calls = used.reduce((n, f) => n + state.costs[f].calls, 0);
  const tracked = used.reduce((n, f) => n + state.costs[f].cost, 0);
  const s = state.stats;
  const sized = s.tiny + s.everyday + s.large + s.hardest + s.unsure;
  const earlierCalls = Math.max(0, sized - ((state.costs.sizing && state.costs.sizing.calls) || 0));
  console.log(`Jev calls: ${calls + earlierCalls}, cost $${state.cost.toFixed(6)}`);
  for (const f of used) {
    console.log(`  ${f.padEnd(9)} ${String(state.costs[f].calls).padStart(5)}   $${state.costs[f].cost.toFixed(6)}`);
  }
  const earlier = state.cost - tracked;
  if (earlier >= 0.0000005 || earlierCalls > 0) {
    console.log(`  ${'earlier'.padEnd(9)} ${String(earlierCalls || '').padStart(5)}   $${Math.max(0, earlier).toFixed(6)}   (before per-feature tracking)`);
  }
}

async function report(reportArgs = []) {
  if (reportArgs.some((a) => a !== '--session')) throw new Error('usage: /mynameisjev:report [--session]');
  const s = state.stats;
  const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
  printCosts();
  print([
    'Hand-offs (notes given / runs):',
    `  Claude helpers:   ${s.helper} / ${s.helperRuns}`,
    `  Codex:            ${s.codex} / ${s.codexRuns}`,
    `  "+" overrides:    ${s.forced}`,
    `  subagent models set by enforce: ${s.enforced}`,
    `  Claude edits sent to Codex by enforce: ${s.editsBlocked || 0}`,
    `  Codex results returned: ${s.codexReturns || 0}, fixed by Claude ${s.reviewFixes || 0}, sent back ${s.reviewSendBacks || 0}`,
    // Per model; results recorded before per-model tracking are only in the totals above.
    ...Object.entries(state.codexOutcomes).map(([model, o]) =>
      `    ${model}: ${o.returns} returned, fixed by Claude ${o.fixes}, sent back ${o.sendBacks} (${o.returns ? Math.round((100 * o.sendBacks) / o.returns) : 0}%)`),
    `  turns ended at the usage limit: ${s.limitHits}`,
    `  notes suppressed (no gain): ${s.suppressed}`,
    `Topic shifts flagged: ${s.shift}`,
  ]);
  const families = Object.keys(state.helperTokens);
  if (families.length === 0) {
    console.log('Helper subagent tokens: none recorded yet.');
  } else {
    console.log('Helper subagent tokens (from their transcripts):');
    for (const f of families) {
      const t = state.helperTokens[f];
      console.log(`  ${f.padEnd(7)} ${String(t.runs).padStart(4)} runs   input ${fmt(t.input)}, cache write ${fmt(t.cacheWrite)}, cache read ${fmt(t.cacheRead)}, output ${fmt(t.output)}`);
    }
  }
  // A copy, settled here: two hooks that overlapped on one Codex thread leave shares that the
  // ledger only corrects at Stop, and reading the report must not change the state.
  const ledger = structuredClone(state.handoffLedger || {});
  const threads = new Set(Object.values(ledger).flatMap((session) => (session.tasks || []).map((task) => task.threadId)));
  for (const threadId of threads) require('./jev-handoff-ledger').settle(ledger, threadId);
  const sessions = reportArgs.includes('--session') ? (sessionId && ledger[sessionId] ? [ledger[sessionId]] : []) : Object.values(ledger);
  const tasks = sessions.flatMap((session) => session.tasks || []);
  const byModel = {};
  let unknown = 0;
  const overhead = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  let overheadKnown = 0;
  for (const task of tasks) {
    if (!task.codex) unknown++;
    else {
      const model = task.codex.model;
      const total = byModel[model] || (byModel[model] = { runs: 0, input: 0, cacheRead: 0, output: 0, reasoningOutput: 0 });
      total.runs++;
      for (const key of ['input', 'cacheRead', 'output', 'reasoningOutput']) total[key] += task.codex[key];
    }
    if (task.claude) {
      overheadKnown++;
      for (const key of Object.keys(overhead)) overhead[key] += task.claude[key];
    }
  }
  console.log(`Codex tokens${reportArgs.includes('--session') ? ' (this session)' : ''}:`);
  for (const [model, t] of Object.entries(byModel)) {
    console.log(`  ${model}: ${t.runs} tasks, input ${fmt(t.input)}, cached input ${fmt(t.cacheRead)}, output ${fmt(t.output)}, reasoning output ${fmt(t.reasoningOutput)}`);
  }
  if (!Object.keys(byModel).length) console.log('  none recorded yet');
  if (unknown) {
    // Why tasks found no Codex job (jev-handoff-ledger.js task.miss); older tasks have no reason.
    const misses = {};
    for (const task of tasks) if (!task.codex && task.miss) misses[task.miss] = (misses[task.miss] || 0) + 1;
    const why = Object.entries(misses).sort((a, b) => b[1] - a[1]).map(([miss, n]) => `${miss} ${n}`).join(', ');
    console.log(`  unknown: ${unknown} tasks${why ? ` (${why})` : ''}`);
  }
  const overheadFields = (values) => `input ${fmt(values.input)}, cache write ${fmt(values.cacheWrite)}, cache read ${fmt(values.cacheRead)}, output ${fmt(values.output)}`;
  const overheadMean = Object.fromEntries(Object.entries(overhead).map(([key, value]) => [key, Math.round(value / overheadKnown)]));
  console.log(`Claude hand-off overhead: ${overheadKnown ? `total ${overheadFields(overhead)}; mean per hand-off ${overheadFields(overheadMean)} (${overheadKnown} measured)` : 'unknown'}`);
  print([
    'Runs count every mynameisjev:* subagent and Codex task, including ones started without a Jev note.',
    'Codex tokens come from local rollout files; missing data shows as unknown.',
  ]);
}

function fmtWindow(label, pct, resetsAt) {
  const when = Number.isFinite(resetsAt) ? new Date(resetsAt * 1000).toLocaleString() : 'unknown';
  return `  ${label.padEnd(8)}${String(Math.round(pct)).padStart(3)}%   resets ${when}`;
}

async function limits() {
  console.log('Claude (from the status line):');
  let claude = null;
  try { claude = JSON.parse(fs.readFileSync(path.join(st.dataDir, 'claude-limits.json'), 'utf8')); } catch (e) { /* none yet */ }
  if (!claude) {
    console.log('  not recorded yet (needs a Claude subscription and the mynameisjev status line; see /mynameisjev:statusline)');
  } else {
    if (claude.five_hour) console.log(fmtWindow('5h', claude.five_hour.used_percentage, claude.five_hour.resets_at));
    if (claude.seven_day) console.log(fmtWindow('7d', claude.seven_day.used_percentage, claude.seven_day.resets_at));
  }

  if (!codex.codexAvailable()) {
    console.log('Codex: not available (needs the codex plugin enabled and the codex CLI on PATH).');
    return;
  }
  console.log('Codex (live):');
  const cache = await codex.refreshCache();
  const l = cache.limits;
  if (l.primary) console.log(fmtWindow('5h', l.primary.usedPercent, l.primary.resetsAt));
  if (l.secondary) console.log(fmtWindow('weekly', l.secondary.usedPercent, l.secondary.resetsAt));
  console.log(`  plan: ${l.planType || 'unknown'}${l.reachedType ? `, limit reached (${l.reachedType})` : ''}`);
  const TH = require('./jev-router').THRESHOLDS;
  print([
    `Routing: self-contained coding work goes to Codex while Codex is under ${TH.codexMax}%.`,
    `From ${TH.route}% Claude usage, work moves to Codex (whole tasks, or their self-contained steps);`,
    `at ${TH.transfer}% Jev warns and suggests /codex:transfer` +
      (state.autoTransfer ? `; from ${TH.auto}% it copies the session into Codex.` : '.'),
    'Usage is also checked after each tool call, so a long turn crossing a threshold is caught mid-turn.',
  ]);
}

async function codexCommand([sub = 'show', tier, model, effort]) {
  if (sub === 'access') {
    if (model !== undefined || (tier !== undefined && !['full', 'sandbox'].includes(tier))) {
      throw new Error('usage: /mynameisjev:codex access [full | sandbox]');
    }
    if (tier) {
      state.codexFullAccess = tier === 'full';
      saveSettings();
    }
    console.log(codexAccess());
    if (tier === 'full') console.log('Warning: Codex --write tasks in all projects run with your full rights, no sandbox and no approvals. A bad brief or prompt injection can change any file you can access, use the network and control your VMs.');
    return;
  }
  if (!codex.codexAvailable()) throw new Error('Codex is not available (needs the codex plugin enabled and the codex CLI on PATH).');
  const cache = await codex.refreshCache();
  if (sub === 'reset') {
    state.codexTiers = {};
    saveSettings();
    console.log('Codex tier models reset: picked from the Codex model list again.');
  } else if (sub === 'set') {
    if (!codex.DEFAULT_TIERS[tier]) throw new Error(`tier must be one of: ${Object.keys(codex.DEFAULT_TIERS).join(', ')}`);
    if (!model) throw new Error('usage: /mynameisjev:codex set <tier> <model> [effort]');
    const ids = cache.models.map((m) => m.id);
    if (!ids.includes(model)) throw new Error(`unknown model "${model}". Available: ${ids.join(', ')}`);
    if (effort && !codex.TASK_EFFORTS.includes(effort)) throw new Error(`effort must be one of: ${codex.TASK_EFFORTS.join(', ')}`);
    state.codexTiers = { ...state.codexTiers, [tier]: effort ? { model, effort } : { model } };
    saveSettings();
    console.log(`Codex ${tier} -> ${model}${effort ? ` (${effort})` : ''}`);
  } else if (sub !== 'show') {
    throw new Error('usage: /mynameisjev:codex [show | set <tier> <model> [effort] | reset | access [full | sandbox]]');
  }
  console.log('Codex model per Jev size (picked from the Codex model list unless custom):');
  for (const t of Object.keys(codex.DEFAULT_TIERS)) {
    const c = codex.tierChoice(t, state.codexTiers, cache);
    const asked = codex.tierChoice(t, state.codexTiers, cache, true);
    const prefix = asked.model !== c.model ? ` (+codex:${t}: ${asked.model || 'Codex default'})` : '';
    console.log(`  ${t.padEnd(9)}${c.model || 'Codex default'}, effort ${c.effort || 'default'}${state.codexTiers[t] ? ' (custom)' : ''}${prefix}`);
  }
  console.log('Available Codex models:');
  for (const m of cache.models) console.log(`  ${m.id}${m.isDefault ? ' (default)' : ''}: ${m.description}`);
}

async function syncCommand([arg]) {
  if (toggle('sync', 'Sync', arg) && !state.sync) {
    print(sync.projectInstructions(st.projectDir(process.cwd())).lines);
    return;
  }
  if (arg && arg !== 'on') throw new Error('usage: /mynameisjev:sync [on | off]');
  if (!state.sync) {
    console.log('Sync is off; turn it on with /mynameisjev:sync on. It generates ~/.codex/AGENTS.md from ~/.claude/CLAUDE.md (replacing the current file, with one backup), sets up the RTK Claude hook and reports plugins Codex lacks.');
    print(sync.projectInstructions(st.projectDir(process.cwd())).lines);
    return;
  }
  const chosen = skills.outputStyle(state.outputStyle);
  print(await sync.ensureAll({ style: chosen.skill, reason: chosen.reason }));
}

async function styleCommand([arg]) {
  if (arg !== undefined) {
    state.outputStyle = arg === 'off' ? null : arg;
    saveSettings();
  }
  const chosen = skills.outputStyle(state.outputStyle);
  console.log(`Output style: ${state.outputStyle || 'off'}`);
  console.log(`Chosen skill: ${chosen.skill ? chosen.skill.id : chosen.reason}`);
  const candidates = chosen.candidates || skills.outputStyleCandidates();
  console.log(`Candidates: ${candidates.length ? candidates.map((s) => s.id).join(', ') : 'none found'}`);
  if (arg !== undefined) {
    if (state.sync) console.log(`Codex AGENTS.md: ${sync.syncAgents({ style: chosen.skill })}`);
    else console.log('Turn on /mynameisjev:sync to mirror it into Codex.');
  }
  console.log(`Codex block: ${skills.codexStatus()}`);
}

// For a per-session setting: [--default] <value>. Returns { isDefault, value }.
function sessionArgs(args, usage) {
  const isDefault = args.includes('--default');
  const rest = args.filter((a) => a !== '--default');
  if (rest.length > 1) throw new Error(usage);
  if (!isDefault && rest[0] && !sessionId) {
    throw new Error(`this shell has no Claude Code session ID (CLAUDE_CODE_SESSION_ID), so only the default can change. ${usage}`);
  }
  return { isDefault, value: rest[0] };
}

async function preferCommand(args) {
  const usage = 'usage: /mynameisjev:prefer [--default] [codex | claude]';
  const { isDefault, value } = sessionArgs(args, usage);
  if (value === 'codex' || value === 'claude') {
    if (isDefault) state.prefer = value;
    else st.putSessionSetting(state, sessionId, 'prefer', value);
    saveSettings();
  } else if (value) {
    throw new Error(usage);
  }
  const project = st.readProjectConfig(st.projectDir(process.cwd()));
  const prefer = isDefault ? state.prefer : st.preferFor(state, sessionId, project && !project.error ? project : null);
  console.log(isDefault ? `Default for new sessions: ${state.prefer}.` : `This session: ${prefer} (default for new sessions: ${state.prefer}).`);
  if (prefer === 'codex') {
    console.log('Prefer: codex. Self-contained work goes to Codex at any Claude usage, and Claude hands the self-contained steps of other work to Codex while it coordinates.');
    console.log('Tiny one-line jobs stay on Claude, and work falls back to Claude while Codex is near its limit.');
    if (!codex.codexAvailable()) console.log('WARNING: Codex is not available (needs the codex plugin enabled and the codex CLI on PATH), so work stays on Claude until it is.');
  } else {
    console.log('Prefer: claude. Work goes to Codex only for self-contained coding tasks, or once Claude usage passes the routing threshold.');
  }
  console.log('Either way, Claude is the senior developer: it writes each Codex brief, has the final say on what Codex returns, and does the work itself when you ask it to directly.');
}

async function reviewCommand(args) {
  const usage = 'usage: /mynameisjev:review [--default] [on | off]';
  const { isDefault, value } = sessionArgs(args, usage);
  if (value === 'on' || value === 'off') {
    if (isDefault) state.review = value === 'on';
    else st.putSessionSetting(state, sessionId, 'review', value === 'on');
    saveSettings();
  } else if (value) {
    throw new Error(usage);
  }
  const review = isDefault ? state.review !== false : st.reviewFor(state, sessionId);
  console.log(isDefault ? `Review of Codex work, default for new sessions: ${onOff(review)}.`
    : `Review of Codex work, this session: ${onOff(review)} (default for new sessions: ${onOff(state.review !== false)}).`);
  console.log(review
    ? 'When Codex returns, Claude reads the diff, rejects out-of-scope or overbuilt code, checks recommendations against the code and runs the smallest relevant check. It fixes small issues itself, and sends larger ones back to Codex.'
    : 'Claude reports what Codex returns without reviewing it.');
  if (!codex.codexAvailable()) console.log('WARNING: Codex is not available (needs the codex plugin enabled and the codex CLI on PATH), so there is no Codex work to review.');
}

async function enforceCommand([arg]) {
  if (toggle('enforce', 'Enforce hand-offs', arg)) return;
  if (arg) throw new Error('usage: /mynameisjev:enforce [on | off]');
  console.log(`Enforce hand-offs: ${onOff(state.enforce)}. When on and Jev suggested a Claude helper for the message, a general-purpose subagent Claude starts without choosing a model runs on that helper's model. When the message is routed to Codex, Claude's own Edit/Write/NotebookEdit calls are denied and sent to Codex instead. usage: /mynameisjev:enforce [on | off]`);
}

async function coldguardCommand([arg]) {
  if (toggle('coldGuard', 'Cold-cache guard', arg)) return;
  if (arg) throw new Error('usage: /mynameisjev:coldguard [on | off]');
  console.log(`Cold-cache guard: ${onOff(state.coldGuard)}. When on, the first message after the prompt cache expired on a context of 100k tokens or more is blocked once, so you can /compact or /clear first; sending it again goes through. Needs the mynameisjev status line. usage: /mynameisjev:coldguard [on | off]`);
}

async function checkCommand([arg]) {
  if (toggle('completeCheck', 'Completeness check', arg)) return;
  if (arg) throw new Error('usage: /mynameisjev:check [on | off]');
  console.log(`Completeness check: ${onOff(state.completeCheck)}. When on, Jev checks at each stop that Claude's reply covers every part of your request; if a part looks missed, Claude continues once to finish it or say why. Sends your request and Claude's final reply to OpenRouter each turn. usage: /mynameisjev:check [on | off]`);
}

// A new file for /mynameisjev:handoff to write, outside the project so it is
// never committed: <data dir>/handoffs/<project>-<YYYYMMDD-HHMMSS>.md, with
// -2, -3 and so on when that file already exists.
async function handoffPath() {
  const dir = st.projectDir(process.cwd());
  const name = path.basename(dir || 'session').replace(/[^A-Za-z0-9._-]/g, '-') || 'session';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const folder = path.join(st.dataDir, 'handoffs');
  fs.mkdirSync(folder, { recursive: true });
  let file = path.join(folder, `${name}-${stamp}.md`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(folder, `${name}-${stamp}-${n}.md`);
  console.log(file);
}

// decide and compare read their input as JSON on stdin; the commands pass it
// through a quoted heredoc so the user's "|", quotes and path case never go
// through a shell or the lowercased argv. Exits 1 on failure so Claude sees
// the call failed.
async function stdinCommand(name, run) {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    let input;
    try { input = JSON.parse(raw); } catch (e) { throw new Error(`${name} expects JSON on stdin (${e.message})`); }
    print(await run(input));
  } catch (e) {
    process.exitCode = 1;
    throw e;
  }
}

// Wraps askJev so each call's cost is recorded under the feature, and saved
// even when the command then fails.
function costedAsk(feature) {
  const { askJev } = require('./jev-api');
  return async (...args) => {
    const data = await askJev(...args);
    st.addCost(state, feature, data && data.usage && data.usage.cost);
    // A cost counter is not worth losing a paid answer over: a locked state skips it.
    st.writeState(state, { waitMs: 5000 });
    return data;
  };
}

// --auto marks a call from the jev-tiebreak skill: it passes the tiebreak
// gate (on, and under the per-turn cap) or Claude is told to decide itself.
function autoGate(args) {
  if (!args.includes('--auto')) return true;
  const r = tiebreak.claim(state);
  if (!r.ok) {
    console.log(r.message);
    return false;
  }
  st.writeState(state, { waitMs: 5000 });
  return true;
}

async function tiebreakCommand([arg]) {
  if (toggle('tiebreak', 'Tiebreak', arg)) return;
  if (arg) throw new Error('usage: /mynameisjev:tiebreak [on | off]');
  console.log(`Tiebreak: ${onOff(state.tiebreak)}. When on, Claude may ask Jev to pick at a reversible fork mid-task (at most ${tiebreak.MAX_PER_TURN} calls per turn) and tells you what Jev picked. It asks you instead about product, security, data, cost or API choices. usage: /mynameisjev:tiebreak [on | off]`);
}

async function tiebreakStatus() {
  console.log(tiebreak.statusLine(state));
}

async function decideCommand(args) {
  if (!autoGate(args)) return;
  const ask = costedAsk(args.includes('--auto') ? 'tiebreak' : 'decide');
  await stdinCommand('decide', (input) => require('./jev-decide').decide(input, process.env.OPENROUTER_API_KEY, ask));
}

async function compareCommand(args) {
  if (!autoGate(args)) return;
  const cwd = process.cwd();
  const ask = costedAsk(args.includes('--auto') ? 'tiebreak' : 'compare');
  await stdinCommand('compare', (input) => require('./jev-compare').compare(input, process.env.OPENROUTER_API_KEY, { root: st.projectDir(cwd), cwd, ask }));
}

async function transferCommand([arg]) {
  if (toggle('autoTransfer', 'Auto-transfer', arg)) {
    if (state.autoTransfer && !codex.codexAvailable()) console.log('Note: Codex is not available, so nothing is transferred until it is.');
    return;
  }
  if (arg) throw new Error('usage: /mynameisjev:transfer [on | off]');
  console.log(`Auto-transfer: ${onOff(state.autoTransfer)}. From 90% Claude usage, copies the session into a new Codex thread (again at most every 10 minutes per session) and shows the codex resume command. usage: /mynameisjev:transfer [on | off]`);
}

async function updateCommand([arg]) {
  if (toggle('updates', 'Daily update check', arg)) return;
  if (arg === '--check') {
    console.log('Checking (refreshes plugin marketplaces, may take a minute)...');
    const r = await updates.runCheck({ all: true });
    if (r.updates.length === 0) console.log(r.errors.length ? 'No updates found, but some checks failed.' : 'Everything checked is up to date.');
    r.updates.forEach((u) => console.log(`  ${updates.describe(u)}`));
    (r.missing || []).forEach((m) => console.log(`  not active: ${m} (use codex plugin add <id> if wanted)`));
    r.errors.forEach((e) => console.log(`  check failed: ${e}`));
    return;
  }
  if (arg) throw new Error('usage: /mynameisjev:update [--check | on | off]');
  const lines = await updates.applyUpdates();
  print(lines);
  if (lines.some((l) => l.startsWith('updated'))) {
    // An output-style skill update changes the rules used to build AGENTS.md.
    if (state.sync) console.log(`Codex AGENTS.md: ${sync.syncAgents({ style: skills.outputStyle(state.outputStyle).skill })}`);
    // Claude Code offers no way for a script or hook to trigger a plugin
    // reload, so this step stays with the user.
    console.log('Claude Code: run /reload-plugins (or restart) to load updated plugins; new sessions load them automatically.');
    if (codex.codexAvailable()) console.log('Codex: open interactive codex sessions keep the old versions until restarted.');
  }
}

// Plugins cannot set the main status line, so `install` writes a small
// launcher into the data directory (its path survives plugin updates, unlike
// the plugin's versioned install path) and points settings.json at it. The
// previous statusLine setting is kept in state and restored by `uninstall`.
// `wrap` installs the same launcher but has it print the previous status
// line's output, so Jev still gets the usage and cache data it records.
// The previous setting is also kept in a file next to settings.json, so
// `uninstall` can restore it after the data directory is gone.
async function statuslineCommand([arg, flag]) {
  if (arg === 'currency') {
    if (flag !== undefined) {
      const { currencies } = require('./jev-openrouter');
      const code = flag.toUpperCase();
      if (!currencies.includes(code)) throw new Error('Choose a currency from ' + currencies.join(', '));
      state.statusLineCurrency = code;
      saveSettings();
    }
    console.log(`Status line currency: ${state.statusLineCurrency}`);
    return;
  }
  const usage = 'usage: /mynameisjev:statusline [install | wrap [--with-jev] | uninstall | currency [CODE]]';
  // Seconds between timed re-renders of Jev's own status line.
  const refreshInterval = 60;
  const settingsPath = path.join(st.claudeDir, 'settings.json');
  const backupPath = path.join(st.claudeDir, 'statusline.jev-backup.json');
  const settings = readSettings(settingsPath);
  const launcher = st.dataFile('statusline.js');
  // On Windows Claude Code runs status line commands through Git Bash when it
  // is installed and through PowerShell otherwise. Git Bash strips unquoted
  // backslashes, so give it a forward-slash absolute path.
  const home = os.homedir();
  const command = process.platform === 'win32'
    ? `node "${launcher.replace(/\\/g, '/')}"`
    : `node "${launcher.startsWith(home + path.sep) ? `$HOME${launcher.slice(home.length)}` : launcher}"`;
  const current = settings.statusLine || null;
  const installed = !!current && current.command === command;
  // The user's own status line: the saved one while ours is installed.
  const previous = installed ? savedPrevious(backupPath) : current;

  if (flag && !(arg === 'wrap' && flag === '--with-jev')) {
    throw new Error(usage);
  }
  if (arg === 'install' || arg === 'wrap') {
    if (arg === 'wrap' && !(previous && typeof previous.command === 'string' && previous.command.trim())) {
      throw new Error('there is no status line of your own to wrap. Set one in settings.json first, or use /mynameisjev:statusline install for the Jev status line.');
    }
    writeLauncher(launcher);
    writeJsonAtomic(backupPath, { note: 'Your statusLine setting before /mynameisjev:statusline install; uninstall restores it.', statusLine: previous || null });
    state.previousStatusLine = previous || null;
    state.statusLineMode = arg === 'wrap' ? 'wrap' : 'full';
    state.statusLineJev = arg === 'wrap' && flag === '--with-jev';
    saveSettings();
    // Wrap keeps the wrapped setting's other fields (padding, refreshInterval).
    // Jev's own refreshes on a timer too, so the Codex line and the cache
    // countdown stay current while the session is idle.
    settings.statusLine = arg === 'wrap'
      ? { ...previous, type: 'command', command }
      : { type: 'command', command, refreshInterval };
    writeJsonAtomic(settingsPath, settings);
    if (arg === 'wrap') {
      console.log(`Status line: wrapping your own (${previous.command})${state.statusLineJev ? ', with the JEV segment on its own line' : ''}. Jev records usage and cache data from it; /mynameisjev:statusline uninstall restores it unwrapped.`);
    } else {
      console.log(installed
        ? 'Status line: Jev status line installed (launcher refreshed).'
        : `Status line installed.${previous ? ' Your previous status line is saved; /mynameisjev:statusline uninstall restores it, and /mynameisjev:statusline wrap keeps it with Jev\'s data recording.' : ''}`);
    }
    const problem = checkLauncher(launcher);
    if (problem) console.log(`WARNING: the status line did not render (${problem}). Run /reload-plugins or reinstall the plugin, then /mynameisjev:statusline ${arg} again.`);
  } else if (arg === 'uninstall') {
    if (!installed) {
      console.log('The mynameisjev status line is not the active one; nothing changed.');
    } else {
      const restore = savedPrevious(backupPath);
      if (restore) settings.statusLine = restore;
      else delete settings.statusLine;
      writeJsonAtomic(settingsPath, settings);
      fs.rmSync(backupPath, { force: true });
      state.previousStatusLine = null;
      state.statusLineMode = null;
      state.statusLineJev = false;
      saveSettings();
      console.log('Status line removed; the previous one is restored.');
    }
  } else if (arg) {
    throw new Error(usage);
  } else {
    const mode = !installed ? 'not installed'
      : state.statusLineMode === 'wrap' ? `installed, wrapping your own (${(previous || {}).command})${state.statusLineJev ? ' with the JEV segment' : ''}`
        : 'installed';
    console.log(`Status line: ${mode}. ${usage}`);
  }
  statusLineOverrideWarnings().forEach((w) => console.log(w));
}

// settings.json as an object; {} when it doesn't exist yet. Any other read
// or parse error stops the command, so a file we can't read is never replaced.
function readSettings(settingsPath) {
  let raw;
  try {
    raw = fs.readFileSync(settingsPath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`cannot read ${settingsPath}: ${e.message}`);
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (e) {
    throw new Error(`${settingsPath} is not valid JSON (${e.message}); fix it, then run this again`);
  }
  throw new Error(`${settingsPath} does not hold a JSON object; fix it, then run this again`);
}

// The status line setting saved at install: the backup file when it exists
// (it survives the data directory being deleted), else the copy in state.
function savedPrevious(backupPath) {
  try {
    return JSON.parse(fs.readFileSync(backupPath, 'utf8')).statusLine || null;
  } catch (e) {
    return state.previousStatusLine || null;
  }
}

// Replace a JSON file in one step (write a temp file, then rename), so a
// concurrent reader never sees half a file and a failed write leaves the old
// one. Writes through a symlink to its target, keeping dotfile setups intact.
function writeJsonAtomic(file, value) {
  let target = file;
  try { target = fs.realpathSync(file); } catch (e) { /* new file */ }
  const tmp = `${target}.jev-tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// Renders the status line once with sample input. Returns why it failed, or
// null when it printed something other than the launcher's error.
function checkLauncher(launcher) {
  const sample = JSON.stringify({ model: { display_name: 'Claude' }, workspace: { current_dir: process.cwd() }, cwd: process.cwd() });
  try {
    const out = execFileSync(process.execPath, [launcher], { input: sample, encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'ignore'] });
    if (!out.trim()) return 'it printed nothing';
    if (out.includes('mynameisjev status line: plugin not found')) return 'the installed mynameisjev plugin was not found';
    return null;
  } catch (e) {
    return e.killed ? 'it timed out' : `exit ${e.status}`;
  }
}

function writeLauncher(launcher) {
  fs.writeFileSync(launcher, `// Written by /mynameisjev:statusline install. Loads the status line from the
// currently installed mynameisjev plugin version.
const fs = require('fs');
const path = require('path');
const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(require('os').homedir(), '.claude');
try {
  const plugins = JSON.parse(fs.readFileSync(path.join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8')).plugins;
  require(path.join(plugins['${st.PLUGIN_ID}'][0].installPath, 'scripts', 'cc-statusline.js'));
} catch (e) {
  process.stdout.write('mynameisjev status line: plugin not found');
}
`);
}

// Project settings take precedence over ~/.claude/settings.json, so a
// statusLine set there hides Jev's and the data it records for the router.
function statusLineOverrideWarnings() {
  const dir = st.projectDir(process.cwd());
  if (!dir) return [];
  const warnings = [];
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = path.join(dir, '.claude', name);
    if (path.resolve(file) === path.resolve(st.claudeDir, 'settings.json')) continue;
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { continue; }
    if (parsed && parsed.statusLine) {
      warnings.push(`WARNING: ${file} sets its own statusLine, which takes precedence in this project, so Jev's status line and the usage data the router needs are not recorded here. Remove it there to use Jev's.`);
    }
  }
  return warnings;
}
