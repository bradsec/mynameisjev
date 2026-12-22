const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Point every path at a throwaway config before loading the scripts.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-router-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CODEX_HOME = path.join(tmp, 'codex');
// Codex routing needs the codex plugin's companion script to exist.
const companionDir = path.join(tmp, 'claude', 'plugins', 'cache', 'openai-codex', 'codex', '1.0.0', 'scripts');
fs.mkdirSync(companionDir, { recursive: true });
fs.writeFileSync(path.join(companionDir, 'codex-companion.mjs'), '');

const router = require('../plugin/scripts/jev-router');

// A classifier result as the router receives it from Jev.
const result = (over = {}) => ({ size: 'everyday', confidence: 0.9, contained: 0.9, heavy: 0.1, coding: 0.1, shift: null, ...over });
const codexOk = { ok: true, available: true, text: 'Codex 5h 0%, weekly 36%' };
const codexBusy = { ok: false, available: true, text: 'Codex 5h 90%, weekly 36%, Codex near its limit' };
const noCodex = { ok: false, available: false, text: '' };
const ctx = (over = {}) => ({ sessionFamily: 'opus', claude: null, claudeLow: false, codexNow: noCodex, codexCache: null, overrides: {}, ...over });

test('skips slash commands, short messages and bare confirmations', () => {
  assert.ok(router.looksSkippable('/mynameisjev:status'));
  assert.ok(router.looksSkippable('short one'));
  assert.ok(router.looksSkippable('yes do that please'));
  assert.ok(!router.looksSkippable('Write a short email to my landlord about the faucet.'));
});

test('delegation: suppressed when the task needs the conversation', () => {
  const a = router.delegationAdvice('large', result({ size: 'large', contained: 0.2 }), 'opus');
  assert.match(a.suppress, /not self-contained/);
  assert.match(router.delegationAdvice('large', result({ size: 'large', contained: null }), 'opus').suppress, /not self-contained/);
});

test('delegation: tiny tasks with little output stay inline', () => {
  assert.match(router.delegationAdvice('tiny', result(), 'opus').suppress, /start-up costs more/);
});

test('delegation: cheaper helper than the session model', () => {
  assert.match(router.delegationAdvice('everyday', result(), 'opus'), /cheaper than this session's opus/);
});

test('delegation: same model only for bulky output', () => {
  assert.match(router.delegationAdvice('large', result({ size: 'large' }), 'opus').suppress, /same model/);
  assert.match(router.delegationAdvice('large', result({ size: 'large', heavy: 0.9 }), 'opus'), /bulky intermediate output/);
});

test('delegation: stronger helper than the session model', () => {
  assert.match(router.delegationAdvice('hardest', result({ size: 'hardest' }), 'sonnet'), /stronger than this session's sonnet/);
});

test('delegation: names the plugin agents', () => {
  assert.match(router.delegationAdvice('everyday', result(), 'opus'), /"mynameisjev:everyday"/);
});

test('delegation: the first helper note carries the brief rules, later ones do not', () => {
  const full = router.delegationAdvice('everyday', result(), 'opus');
  assert.match(full, /Done when/);
  assert.match(full, /at most twice/);
  assert.doesNotMatch(router.delegationAdvice('everyday', result(), 'opus', { guided: true }), /Done when/);
});

test('route: without Codex, coding work gets Claude advice', () => {
  const r = router.routeAdvice('everyday', result({ coding: 0.9 }), ctx());
  assert.strictEqual(r.codex, false);
  assert.match(r.note, /mynameisjev:everyday/);
});

test('route: with Codex, self-contained coding goes to Codex', () => {
  const r = router.routeAdvice('everyday', result({ coding: 0.9 }), ctx({ codexNow: codexOk }));
  assert.strictEqual(r.codex, true);
  assert.match(r.note, /Route it to Codex/);
  assert.match(r.note, /jev-codex-run\.js" --model gpt-6.2-sol --effort medium/);
});

test('route: busy Codex falls back to Claude', () => {
  const r = router.routeAdvice('everyday', result({ coding: 0.9 }), ctx({ codexNow: codexBusy }));
  assert.strictEqual(r.codex, false);
});

test('route: low Claude usage sends non-coding work to Codex', () => {
  const claude = { pct: 87, window: '5h', resetsAt: 0 };
  const r = router.routeAdvice('everyday', result(), ctx({ codexNow: codexOk, claude, claudeLow: true }));
  assert.strictEqual(r.codex, true);
  assert.match(r.note, /Claude 5h usage at 87%/);
});

test('thresholds: route at 80%, warn at 85%, auto-transfer at 90%', () => {
  assert.deepStrictEqual(router.THRESHOLDS, { route: 80, transfer: 85, auto: 90, codexMax: 85 });
  assert.strictEqual(router.limitNoticeFor({ pct: 81, window: '5h', resetsAt: 0 }, codexOk, false).key, '5h:0:route');
});

test('route: with Claude low, work that needs the conversation gets a sub-step note', () => {
  const claude = { pct: 82, window: '5h', resetsAt: 0 };
  const r = router.routeAdvice('large', result({ size: 'large', contained: 0.1 }), ctx({ codexNow: codexOk, claude, claudeLow: true }));
  assert.strictEqual(r.codex, true);
  assert.match(r.note, /Delegate without asking[\s\S]*Do not make edits yourself/);
});

test('route: with Claude fine, work that needs the conversation stays quiet', () => {
  const r = router.routeAdvice('large', result({ size: 'large', contained: 0.1 }), ctx({ codexNow: codexOk }));
  assert.match(r.suppress, /not self-contained/);
});

test('route: unknown containment never routes the whole task', () => {
  const r = router.routeAdvice('everyday', result({ contained: null, coding: 0.9 }), ctx({ codexNow: codexOk }));
  assert.notStrictEqual(r.codex, true);
  const steps = router.routeAdvice('everyday', result({ contained: null, coding: 0.9 }), ctx({ codexNow: codexOk, preferCodex: true }));
  assert.strictEqual(steps.model, 'steps');
});

test('limit notice: none below 80%', () => {
  assert.strictEqual(router.limitNoticeFor({ pct: 60, window: '5h', resetsAt: 0 }, codexOk, false), null);
});

test('limit notice: leaves Codex out entirely when unavailable', () => {
  const n = router.limitNoticeFor({ pct: 87, window: '5h', resetsAt: 0 }, noCodex, true);
  assert.match(n.text, /Close to the limit\.$/);
  assert.doesNotMatch(n.text, /Codex|transfer/);
});

test('limit notice: suggests /codex:transfer when Codex is available', () => {
  const n = router.limitNoticeFor({ pct: 87, window: '5h', resetsAt: 0 }, codexOk, false);
  assert.match(n.text, /run \/codex:transfer/);
});

test('limit notice: auto-transfer takes over from 90%', () => {
  const claude = { pct: 91, window: '5h', resetsAt: 0 };
  assert.strictEqual(router.limitNoticeFor(claude, codexOk, true), null);
  assert.ok(router.limitNoticeFor(claude, codexOk, false), 'still notified when auto-transfer is off');
});

test('transcript: newest main-thread reply wins, subagent and synthetic entries skipped', () => {
  const file = path.join(tmp, 't.jsonl');
  const line = (o) => JSON.stringify(o);
  fs.writeFileSync(file, [
    line({ type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { model: 'claude-sonnet-5' } }),
    line({ type: 'assistant', timestamp: '2026-01-01T00:01:00Z', message: { model: 'claude-opus-5-5' } }),
    line({ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-4-5' } }),
    line({ type: 'assistant', message: { model: '<synthetic>' } }),
    line({ type: 'user', message: {} }),
  ].join('\n'));
  assert.strictEqual(router.transcriptModel(file).family, 'opus');
  assert.strictEqual(router.transcriptModel(path.join(tmp, 'missing.jsonl')), null);
});

test('transcript: Sonnet 5.5 model id maps to the sonnet family', () => {
  const file = path.join(tmp, 's55.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', timestamp: '2026-09-30T00:00:00Z', message: { model: 'claude-sonnet-5-5' } }));
  assert.strictEqual(router.transcriptModel(file).family, 'sonnet');
});

test('prefer codex: self-contained work goes to Codex at low Claude usage', () => {
  const r = router.routeAdvice('everyday', result(), ctx({ codexNow: codexOk, preferCodex: true }));
  assert.strictEqual(r.codex, true);
  assert.match(r.note, /prefer-Codex mode is on/);
});

test('prefer codex: work that needs the conversation gets the sub-step note', () => {
  const r = router.routeAdvice('large', result({ size: 'large', contained: 0.1 }), ctx({ codexNow: codexOk, preferCodex: true }));
  assert.strictEqual(r.model, 'steps');
  assert.match(r.note, /^Jev: prefer-Codex mode is on\. Delegate without asking/);
});

test('prefer codex: tiny jobs stay on Claude, and a busy Codex falls back', () => {
  assert.match(router.routeAdvice('tiny', result({ size: 'tiny' }), ctx({ codexNow: codexOk, preferCodex: true })).suppress, /hand-off costs more/);
  assert.match(router.routeAdvice('tiny', result({ size: 'tiny', contained: 0.1 }), ctx({ codexNow: codexOk, preferCodex: true })).suppress, /hand-off costs more/);
  assert.strictEqual(router.routeAdvice('tiny', result({ size: 'tiny', contained: 0.1, heavy: 0.9 }), ctx({ codexNow: codexOk, preferCodex: true })).model, 'steps');
  assert.strictEqual(router.routeAdvice('everyday', result(), ctx({ codexNow: codexBusy, preferCodex: true })).codex, false);
});

test('codex notes: Claude writes the brief, has the final say, and reviews when on', () => {
  const on = router.routeAdvice('everyday', result({ coding: 0.9 }), ctx({ codexNow: codexOk, review: true }));
  assert.match(on.note, /You have final say/);
  assert.match(on.note, /Goal; Context .*Done when; Verify with/);
  assert.match(on.note, /Verify with \(check and expected result\)/);
  assert.match(on.note, /checks and results \(including failed or skipped\)/);
  assert.match(on.note, /each hunk must trace to the brief; reject out-of-scope changes/);
  assert.match(on.note, /reject out-of-scope changes and overbuilt code/);
  assert.match(on.note, /Check advice against the code/);
  assert.match(on.note, /read what new tests assert/);
  assert.match(on.note, /After two send-backs per task, stop and report to the user/);
  assert.match(on.note, /jev-codex-run\.js" --model \S+ --effort \S+ <<'(JEV_BRIEF_[a-f0-9]+)'\n<the brief>\n\1\n/, 'brief goes on stdin, not as a quoted argument');
  assert.match(on.note, /token-efficiently/);
  assert.match(on.note, /installed skills .*fit/);
  assert.doesNotMatch(on.note, /ponytail|superpowers|caveman/i, 'no plugin or skill names');
  assert.match(on.note, /Notes for the lead/);
  const run = on.note.match(/node "[^"]+\/jev-codex-run\.js"/)[0];
  assert.ok(on.note.includes(`${run} status <job-id>`));
  assert.ok(on.note.includes(`${run} result <job-id>`));
  assert.match(on.note, /conflicts with the code, .*report/);
  assert.match(on.note, /--resume-last/);
  assert.match(on.note, /Weigh Notes for the lead/);
  assert.match(on.note, /Keep your own brief and replies short/, 'Claude is held to it as well');
  assert.match(on.note, /only for material risks, disagreements or suggestions/);
  assert.match(on.note, /Never omit failed\/skipped checks, blockers or uncertainty/);
  assert.match(on.note, /Review the diff the wrapper prints after --write tasks \(git diff only for background tasks or a cut diff\)/);
  assert.match(on.note, /without --write are read-only/);
  assert.match(on.note, /temp-dir tests, builds/);
  assert.match(on.note, /--resume-last keeps a read-only thread read-only/);
  assert.match(on.note, /latest completed task in this session/);
  assert.match(on.note, /another task is in flight or finished later, start fresh with a self-contained brief/);
  assert.match(on.note, /run the final relevant check yourself/);
  assert.match(on.note, /do not retry or work around sandbox, permission or network denials/);
  assert.match(on.note, /explicitly asks you \(Claude\) to do the work yourself, do it here/);
  const off = router.routeAdvice('everyday', result({ coding: 0.9 }), ctx({ codexNow: codexOk, review: false }));
  assert.match(off.note, /final say/);
  assert.match(off.note, /Notes for the lead/);
  assert.match(off.note, /--resume-last/, 'follow-ups keep the Codex thread without review too');
  assert.doesNotMatch(off.note, /git diff --stat/);
  assert.doesNotMatch(off.note, /After two send-backs/);
  assert.doesNotMatch(off.note, /overbuilt/);
});

test('codex notes: tell Codex to use rtk only when it is installed', () => {
  const note = () => router.routeAdvice('everyday', result({ coding: 0.9 }), ctx({ codexNow: codexOk, review: true })).note;
  const savedPath = process.env.PATH;
  const bin = fs.mkdtempSync(path.join(tmp, 'bin-'));
  try {
    process.env.PATH = bin;
    assert.doesNotMatch(note(), /rtk/);
    const name = process.platform === 'win32' ? 'rtk.exe' : 'rtk';
    fs.writeFileSync(path.join(bin, name), '');
    assert.match(note(), /prefix its shell commands with rtk/);
  } finally {
    process.env.PATH = savedPath;
  }
});

test('codex notes: sub-step note allows review fixes only with review on', () => {
  const steps = (review) => router.routeAdvice('large', result({ size: 'large', contained: 0.1 }), ctx({ codexNow: codexOk, preferCodex: true, review })).note;
  assert.match(steps(true), /exception is small fixes while reviewing/);
  assert.match(steps(true), /final say/);
  assert.match(steps(true), /do it here instead/);
  assert.match(steps(true), /jev-codex-run\.js" <<'JEV_BRIEF_[a-f0-9]+'/);
  assert.doesNotMatch(steps(true), /"<the brief>"/);
  assert.doesNotMatch(steps(false), /small fixes/);
  assert.match(steps(false), /Do not make edits yourself/);
});

test('codex notes: full guidance once per session, then a short pointer', () => {
  const note = (over) => router.routeAdvice('everyday', result({ coding: 0.9 }), ctx({ codexNow: codexOk, review: true, ...over })).note;
  // Bound the note text independently of the plugin's installation path.
  const size = (text) => text.replace(/node "[^"\n]+"/g, 'node "<script>"').length;
  const short = note({ guided: true });
  assert.match(short, /Same Codex rules as earlier this session/);
  assert.match(short, /jev-codex-run\.js"/, 'still has the command');
  assert.match(short, /--model .*--effort/);
  assert.match(short, /--write/);
  assert.doesNotMatch(short, /Keep the brief|Tasks without --write|For a follow-up|git diff --stat|Notes for the lead|explicitly asks you/);
  assert.match(short, /jev-codex-run\.js/);
  assert.ok(size(short) < 680, `short note is ${size(short)} characters`);
  const steps = router.routeAdvice('large', result({ size: 'large', contained: 0.1 }), ctx({ codexNow: codexOk, preferCodex: true, review: true, guided: true })).note;
  assert.match(steps, /Same Codex rules as earlier this session/);
  assert.doesNotMatch(steps, /Keep the brief|Tasks without --write|For a follow-up|git diff --stat|exception is small fixes/);
  assert.ok(size(steps) < 680, `steps note is ${size(steps)} characters`);
});

test('first notes stay bounded with review on and off', () => {
  for (const review of [false, true]) {
    const note = router.routeAdvice('everyday', result({ coding: 0.9 }), ctx({ codexNow: codexOk, review })).note;
    const normalized = note.replace(/node "[^"\n]+"/g, 'node "<script>"');
    assert.ok(normalized.length < (review ? 2900 : 2400), `${review}: ${normalized.length} characters`);
  }
});

test('first full Codex note names project instructions, later note stays short', () => {
  const project = path.join(tmp, 'instructions');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'AGENTS.md'), '# Rules\n');
  const note = (guided) => router.routeAdvice('everyday', result({ coding: 0.9 }),
    ctx({ codexNow: codexOk, review: true, guided, cwd: project })).note;
  assert.match(note(false), /Codex reads AGENTS\.md here\. Claude can omit those project rules from the brief\./);
  assert.doesNotMatch(note(true), /Codex reads AGENTS\.md here/);
});

test('Codex notes mention recent limits only', () => {
  const note = (codexLimits) => router.routeAdvice('everyday', result({ coding: 0.9 }), ctx({ codexNow: codexOk, codexLimits })).note;
  assert.match(note({ readonly: new Date().toISOString(), network: new Date().toISOString() }), /Codex recently hit a read-only sandbox/);
  assert.match(note({ network: new Date().toISOString() }), /Codex recently hit a network denial/);
  assert.doesNotMatch(note({}), /Codex recently hit/);
});

test('route: a message asking Claude itself to do it gets no hand-off', () => {
  for (const over of [{ coding: 0.9 }, { contained: 0.1 }]) {
    const r = router.routeAdvice('large', result({ size: 'large', self: 0.9, ...over }), ctx({ codexNow: codexOk, preferCodex: true }));
    assert.match(r.suppress, /asked Claude/);
  }
  assert.ok(router.routeAdvice('everyday', result({ coding: 0.9, self: 0.1 }), ctx({ codexNow: codexOk })).codex);
  assert.ok(!router.askedClaude(result({ self: null })));
});

test('override: parses "+" prefixes, not look-alikes', () => {
  assert.deepStrictEqual(router.parseOverride('+large build the parser'), { target: 'tier', tier: 'large', token: '+large' });
  assert.deepStrictEqual(router.parseOverride('+codex fix it'), { target: 'codex', tier: 'everyday', token: '+codex' });
  assert.deepStrictEqual(router.parseOverride('+CODEX:hardest redesign'), { target: 'codex', tier: 'hardest', token: '+CODEX:hardest' });
  assert.deepStrictEqual(router.parseOverride('+claude'), { target: 'claude', tier: null, token: '+claude' });
  assert.deepStrictEqual(router.parseOverride('+fable write it'), { target: 'fable', tier: null, token: '+fable' });
  assert.deepStrictEqual(router.parseOverride('+astra fix it'), { target: 'codex', tier: 'astra', token: '+astra' });
  assert.deepStrictEqual(router.parseOverride('+codex:astra fix it'), { target: 'codex', tier: 'astra', token: '+codex:astra' });
  assert.strictEqual(router.parseOverride('+larger plan'), null);
  assert.strictEqual(router.parseOverride('!codex fix it'), null);
  assert.strictEqual(router.parseOverride('use +codex here'), null);
});

test('override: tier and claude notes', () => {
  const tier = router.overrideAdvice(router.parseOverride('+tiny rename x'), ctx());
  assert.match(tier.note, /"mynameisjev:tiny" subagent \(haiku, medium effort\)\. Delegate it without asking/);
  assert.deepStrictEqual(tier.route, ['claude', 'haiku', 'suggested']);
  assert.strictEqual(tier.effort, 'medium');
  const here = router.overrideAdvice(router.parseOverride('+claude do it'), ctx());
  assert.match(here.note, /Handle this message here/);
  assert.deepStrictEqual(here.route, ['claude', 'opus', 'session']);
});

test('override: codex routes with the asked size, even when Codex looks busy', () => {
  const r = router.overrideAdvice(router.parseOverride('+codex:tiny x'), ctx({ codexNow: codexOk }));
  assert.match(r.note, /jev-codex-run\.js" --model gpt-6-luna --effort low/);
  assert.deepStrictEqual(r.route, ['codex', 'gpt-6-luna', 'suggested']);
  assert.strictEqual(r.notice, null);
  const busy = router.overrideAdvice(router.parseOverride('+codex x'), ctx({ codexNow: codexBusy }));
  assert.match(busy.note, /Route it to Codex/);
  assert.match(busy.notice, /near its limit/);
});

test('override: codex falls back to Claude when unavailable', () => {
  const r = router.overrideAdvice(router.parseOverride('+codex x'), ctx());
  assert.match(r.note, /Codex is not available, so handle it here/);
  assert.match(r.notice, /"\+codex" ignored/);
  assert.strictEqual(r.route[0], 'claude');
});

test('explicit Fable uses a general-purpose Agent or the Fable session', () => {
  const o = router.parseOverride('+fable write it');
  const r = router.overrideAdvice(o, ctx());
  assert.match(r.note, /Agent tool.*general-purpose.*model: "fable".*self-contained prompt/);
  assert.deepStrictEqual(r.route, ['claude', 'fable', 'suggested']);
  const here = router.overrideAdvice(o, ctx({ sessionFamily: 'fable' }));
  assert.match(here.note, /Handle this message here/);
  assert.deepStrictEqual(here.route, ['claude', 'fable', 'session']);
});

test('explicit Astra uses the frontier tier even with a saved hardest override', () => {
  for (const prefix of ['+astra', '+codex:astra']) {
    const r = router.overrideAdvice(router.parseOverride(`${prefix} fix it`), ctx({ codexNow: codexOk, overrides: { hardest: { model: 'gpt-6.1-sol' } } }));
    assert.match(r.note, /jev-codex-run\.js" --model gpt-6.3-astra --effort high/);
    assert.deepStrictEqual(r.route, ['codex', 'gpt-6.3-astra', 'suggested']);
  }
  assert.match(router.overrideAdvice(router.parseOverride('+astra fix it'), ctx()).notice, /Codex is not available/);
});

test('explicit Astra with no frontier model in the Codex list says so and does not claim the model', () => {
  const codexCache = { models: [
    { id: 'gpt-6.1-sol', description: 'Latest workhorse model.', isDefault: true },
    { id: 'gpt-6-luna', description: 'Fast and affordable model.' },
  ] };
  for (const o of [router.parseOverride('+astra fix it'), router.parseOverride('+codex:astra fix it'), { target: 'codex', tier: 'astra', token: null }]) {
    const r = router.overrideAdvice(o, ctx({ codexNow: codexOk, codexCache }));
    assert.deepStrictEqual(r.route, ['codex', 'default', 'suggested']);
    assert.match(r.notice, /no frontier model.*Codex's default model/);
    assert.match(r.note, /no frontier model.*Codex's default model/);
    assert.doesNotMatch(r.note, /requested this model/);
    assert.doesNotMatch(r.note, /--model/);
  }
  const busy = router.overrideAdvice(router.parseOverride('+astra fix it'), ctx({ codexNow: codexBusy, codexCache }));
  assert.match(busy.notice, /no frontier model/);
  assert.match(busy.notice, /near its limit/);
});

test('+codex:<size> whose model is not in the Codex list says it runs on the default model', () => {
  const codexCache = { models: [
    { id: 'gpt-6.1-sol', description: 'Latest workhorse model.', isDefault: true },
    { id: 'gpt-6-luna', description: 'Fast and affordable model.' },
  ] };
  for (const size of ['large', 'hardest']) {
    const r = router.overrideAdvice(router.parseOverride(`+codex:${size} fix it`), ctx({ codexNow: codexOk, codexCache }));
    assert.deepStrictEqual(r.route, ['codex', 'default', 'suggested']);
    assert.match(r.notice, new RegExp(`"\\+codex:${size}".*no model for the ${size} size.*Codex's default model`));
    assert.match(r.note, /Codex's default model/);
    assert.doesNotMatch(r.note, /--model/);
  }
  // Sizes whose model is listed, and everyday (Codex's default anyway), stay quiet.
  for (const prefix of ['+codex:tiny', '+codex']) {
    assert.strictEqual(router.overrideAdvice(router.parseOverride(`${prefix} fix it`), ctx({ codexNow: codexOk, codexCache })).notice, null);
  }
  const noDefault = { models: [{ id: 'gpt-6-luna', description: 'Fast and affordable model.' }] };
  assert.strictEqual(router.overrideAdvice(router.parseOverride('+codex fix it'), ctx({ codexNow: codexOk, codexCache: noDefault })).notice, null);
});

test('explicit Fable with the session model not yet known leaves the choice to Claude', () => {
  for (const o of [router.parseOverride('+fable write it'), { target: 'fable', tier: null, token: null }]) {
    const r = router.overrideAdvice(o, ctx({ sessionFamily: null }));
    assert.match(r.note, /If this session already runs Fable, handle this message here/);
    assert.match(r.note, /Otherwise delegate it without asking with the Agent tool.*general-purpose.*model: "fable"/);
  }
  assert.doesNotMatch(router.overrideAdvice(router.parseOverride('+fable write it'), ctx()).note, /If this session/);
});

test('model streak: suggests a cheaper session model after 5 smaller messages', () => {
  let streak = null;
  let notice = null;
  for (const tier of ['tiny', 'everyday', 'tiny', 'everyday']) {
    ({ streak, notice } = router.modelStreak(streak, 's', 'opus', tier));
    assert.strictEqual(notice, null);
  }
  ({ streak, notice } = router.modelStreak(streak, 's', 'opus', 'tiny'));
  assert.match(notice, /last 5 messages were sized for sonnet or less, but this session runs opus\. \/model sonnet/);
  assert.strictEqual(streak, null, 'starts over after the notice');
});

test('model streak: suggests a stronger model after 3 larger messages', () => {
  let r = router.modelStreak(null, 's', 'sonnet', 'large');
  r = router.modelStreak(r.streak, 's', 'sonnet', 'hardest');
  r = router.modelStreak(r.streak, 's', 'sonnet', 'large');
  assert.match(r.notice, /sized for opus, but this session runs sonnet\. \/model opus may give better results/);
});

test('model streak and helpers never suggest fable', () => {
  let r = { streak: null };
  for (let i = 0; i < 10; i++) {
    r = router.modelStreak(r.streak, 's', 'haiku', 'hardest');
    if (r.notice) assert.doesNotMatch(r.notice, /fable/);
  }
  for (const info of Object.values(router.TIER_INFO)) assert.notStrictEqual(info.model, 'fable');
});

test('model streak: a same-size message, another session or a model switch starts over', () => {
  const one = router.modelStreak(null, 's', 'opus', 'tiny').streak;
  assert.strictEqual(router.modelStreak(one, 's', 'opus', 'large').streak, null);
  assert.strictEqual(router.modelStreak(one, 't', 'opus', 'tiny').streak.count, 1);
  assert.strictEqual(router.modelStreak(one, 's', 'sonnet', 'tiny').streak.count, 1);
  assert.strictEqual(router.modelStreak(one, 's', null, 'tiny').streak, null);
});

test('cold cache: only past expiry and over the size threshold', () => {
  const file = path.join(tmp, 'claude', 'mynameisjev', 'prompt-cache.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    big: { expires_at: 1000, ttl: '5m', recache: 180000 },
    small: { expires_at: 1000, ttl: '5m', recache: 20000 },
    unknown: { expires_at: 1000, ttl: '5m', recache: null },
  }));
  assert.strictEqual(router.coldCache('big', 999), null, 'still warm');
  const cold = router.coldCache('big', 1000 + 75 * 60);
  assert.deepStrictEqual(cold, { key: 'big:1000', idleSec: 4500, ttl: '5m', recache: 180000 });
  assert.match(router.coldGuardReason(cold), /expired 1h 15m ago \(5m lifetime\), so this message would re-send about 180k tokens/);
  assert.strictEqual(router.coldCache('small', 5000), null);
  assert.strictEqual(router.coldCache('unknown', 5000), null);
  assert.strictEqual(router.coldCache('missing', 5000), null);
});

test('claudeLow: past 80%, or a pace that runs out before the reset from 60%', () => {
  assert.ok(router.claudeLow({ pct: 81, fivePct: 81, pace: null }));
  assert.ok(!router.claudeLow({ pct: 70, fivePct: 70, pace: null }));
  assert.ok(router.claudeLow({ pct: 70, fivePct: 70, pace: { beforeReset: true, minutesToFull: 30 } }));
  assert.ok(!router.claudeLow({ pct: 70, fivePct: 70, pace: { beforeReset: false, minutesToFull: 30 } }));
  assert.ok(!router.claudeLow(null));
  const claude = { pct: 70, fivePct: 70, window: '5h', resetsAt: 0, pace: { beforeReset: true, minutesToFull: 30 } };
  assert.match(router.limitNoticeFor(claude, codexOk, false).text, /At this pace the 5h limit is reached in ~30m, before the reset\. .*Routing self-contained work to Codex/);
  const r = router.routeAdvice('everyday', result(), ctx({ codexNow: codexOk, claude, claudeLow: true }));
  assert.match(r.note, /usage at 70%, on pace to run out before the reset/);
});

test('helpers carry their effort: hardest has its own xhigh helper', () => {
  assert.match(router.delegationAdvice('hardest', result({ size: 'hardest' }), 'sonnet'), /"mynameisjev:hardest" subagent \(opus, xhigh effort\)/);
  assert.match(router.delegationAdvice('everyday', result(), 'opus'), /\(sonnet, medium effort\)/);
  assert.match(router.overrideAdvice(router.parseOverride('+large x'), ctx()).note, /"mynameisjev:large" subagent \(opus, high effort\)/);
});

test('effortLevel rounds a Jev score to a level, null when missing', () => {
  assert.strictEqual(router.effortLevel(0.2), 'low');
  assert.strictEqual(router.effortLevel(1.6), 'high');
  assert.strictEqual(router.effortLevel(3), 'xhigh');
  assert.strictEqual(router.effortLevel(undefined), null);
});

test('effort streak: suggests lower effort after 5 lighter messages', () => {
  let streak = null;
  let notice = null;
  for (const level of ['low', 'medium', 'low', 'medium']) {
    ({ streak, notice } = router.effortStreak(streak, 's', 'high', level));
    assert.strictEqual(notice, null);
  }
  ({ streak, notice } = router.effortStreak(streak, 's', 'high', 'low'));
  assert.match(notice, /last 5 messages needed medium effort or less, but this session runs high\. \/effort medium/);
  assert.strictEqual(streak, null, 'starts over after the notice');
});

test('effort streak: suggests higher effort after 3 heavier messages, max counts as above xhigh', () => {
  let r = router.effortStreak(null, 's', 'low', 'high');
  r = router.effortStreak(r.streak, 's', 'low', 'xhigh');
  r = router.effortStreak(r.streak, 's', 'low', 'high');
  assert.match(r.notice, /needed xhigh effort, but this session runs low\. \/effort xhigh may give better results/);
  assert.strictEqual(router.effortStreak(null, 's', 'max', 'xhigh').streak.dir, 'down');
});

test('effort streak: silent when the session effort or the level is unknown, resets on a change', () => {
  assert.deepStrictEqual(router.effortStreak(null, 's', null, 'low'), { streak: null, notice: null });
  assert.deepStrictEqual(router.effortStreak(null, 's', 'high', null), { streak: null, notice: null });
  assert.deepStrictEqual(router.effortStreak(null, 's', 'turbo', 'low'), { streak: null, notice: null });
  const one = router.effortStreak(null, 's', 'high', 'low').streak;
  assert.strictEqual(router.effortStreak(one, 's', 'high', 'high').streak, null);
  assert.strictEqual(router.effortStreak(one, 's2', 'high', 'low').streak.count, 1);
  assert.strictEqual(router.effortStreak(one, 's', 'xhigh', 'low').streak.count, 1);
});

test('sessionEffort reads the level the status line saved for the session', () => {
  const file = path.join(tmp, 'claude', 'mynameisjev', 'session-effort.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ s1: { level: 'high', at: Date.now() } }));
  assert.strictEqual(router.sessionEffort('s1'), 'high');
  assert.strictEqual(router.sessionEffort('s2'), null);
});

test('codex model notice: silent on the first list and when nothing changed, names changed tiers', () => {
  const list = (tinyId) => ({ models: [
    { id: 'gpt-6.1-sol', description: 'Latest workhorse model.', isDefault: true },
    { id: 'gpt-6-astra', description: 'Frontier intelligence.' },
    { id: tinyId, description: 'Fast and affordable model.' },
  ] });
  assert.strictEqual(router.modelChangeNotice(null, { models: [] }), null, 'no list, nothing to record');
  const first = router.modelChangeNotice(null, list('gpt-6-luna'));
  assert.deepStrictEqual(first.seen, { tiny: 'gpt-6-luna', everyday: 'gpt-6.1-sol', large: 'gpt-6-astra', hardest: 'gpt-6-astra' });
  assert.strictEqual(first.text, null, 'first list is recorded silently');
  assert.strictEqual(router.modelChangeNotice(first.seen, list('gpt-6-luna')), null);
  const next = router.modelChangeNotice(first.seen, list('gpt-7-luna'));
  assert.match(next.text, /^Jev: Codex's model list changed: tiny now uses gpt-7-luna \(was gpt-6-luna\)\./);
  assert.doesNotMatch(next.text, /everyday/);
  assert.match(next.text, /\/mynameisjev:codex/);
});

test('web work is not handed to Codex whole', () => {
  const r = router.routeAdvice('large', result({ size: 'large', coding: 0.9, web: 0.9 }), ctx({ codexNow: codexOk, preferCodex: true, sessionFamily: 'sonnet' }));
  assert.notStrictEqual(r.codex, true);
  assert.match(r.note, /mynameisjev:large/);
  const steps = router.routeAdvice('large', result({ size: 'large', contained: 0.1 }), ctx({ codexNow: codexOk, preferCodex: true })).note;
  assert.match(steps, /do web search, URL fetches and downloads yourself/);
  assert.doesNotMatch(steps, /research step/);
});

test('unsized messages get the sub-step note only for coding or heavy work that is not tiny', () => {
  assert.strictEqual(router.unsureHasSteps(result({ coding: 0.1, heavy: 0.1 })), false);
  assert.strictEqual(router.unsureHasSteps(result({ coding: 0.9 })), true);
  assert.strictEqual(router.unsureHasSteps(result({ heavy: 0.9 })), true);
  assert.strictEqual(router.unsureHasSteps(result({ size: 'tiny', coding: 0.9 })), false);
  assert.strictEqual(router.unsureHasSteps(result({ size: 'tiny', heavy: 0.9 })), true);
  assert.strictEqual(router.unsureHasSteps(result({ coding: null, heavy: null })), false);
});

test('auto-transfer runs again only after ten minutes in the same session', () => {
  const now = Date.parse('2026-11-15T12:00:00Z');
  const at = (min) => ({ lastTransfer: { at: new Date(now - min * 60000).toISOString(), session: 's1' } });
  assert.strictEqual(router.transferredRecently(at(5), 's1', now), true);
  assert.strictEqual(router.transferredRecently(at(11), 's1', now), false);
  assert.strictEqual(router.transferredRecently(at(5), 's2', now), false);
  assert.strictEqual(router.transferredRecently({}, 's1', now), false);
});
