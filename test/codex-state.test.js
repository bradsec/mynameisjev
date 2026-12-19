const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-codex-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CODEX_HOME = path.join(tmp, 'codex');

const st = require('../plugin/scripts/jev-state');
const codex = require('../plugin/scripts/jev-codex');

test('task command uses a short wrapper command and a random quoted heredoc', () => {
  const command = codex.taskCommand('--write', 'brief');
  const delimiter = command.match(/<<'([^']+)'/)[1];
  assert.match(delimiter, /^JEV_BRIEF_[a-f0-9]{6}$/);
  assert.match(command, /node ".*\/jev-codex-run\.js" --write <<'/);
  assert.ok(command.endsWith(`\nbrief\n${delimiter}`));
  assert.notStrictEqual(delimiter, codex.taskCommand('', 'brief').match(/<<'([^']+)'/)[1]);
  assert.doesNotMatch(command, /mktemp|jev_err|2>|\\/);
});

test('task command preserves shell metacharacters on stdin', () => {
  const scripts = path.join(process.env.CLAUDE_CONFIG_DIR, 'plugins/cache/openai-codex/codex/1.0.0/scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, 'codex-companion.mjs'), 'process.stdin.pipe(process.stdout);');
  const brief = 'Goal: "quotes" and \'single quotes\'\n$HOME $(exit 9) `exit 8`';
  const result = spawnSync('bash', ['-c', codex.taskCommand('', brief)], { encoding: 'utf8' });
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, `${brief}\n`, '']);
  fs.rmSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'plugins'), { recursive: true });
});

test('task command escapes its wrapper path and normalizes Windows separators', () => {
  const vm = require('vm');
  const script = path.resolve(__dirname, '../plugin/scripts/jev-codex.js');
  const directory = path.join(tmp, process.platform === 'win32' ? "wrapper '$HOME' `exit 8`" : 'wrapper " $HOME `exit 8`');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'jev-codex-run.js'), 'process.stdin.pipe(process.stdout);');
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(script, 'utf8'), {
    require: require('module').createRequire(script), module, process,
    __dirname: directory.replace(/\//g, '\\'),
  });
  const command = module.exports.taskCommand('', 'brief');
  const result = spawnSync('bash', ['-c', command], { encoding: 'utf8' });
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, 'brief\n', '']);
});

test('defaults: router only, every optional feature off', () => {
  const s = st.readState();
  assert.strictEqual(s.enabled, false);
  assert.strictEqual(s.outputStyle, null);
  for (const flag of ['sync', 'updates', 'autoTransfer']) assert.strictEqual(s[flag], false, flag);
});

test('state lives in ~/.claude/mynameisjev', () => {
  assert.strictEqual(st.dataDir, path.join(tmp, 'claude', 'mynameisjev'));
  const s = st.readState();
  s.enabled = true;
  st.writeState(s);
  assert.strictEqual(st.readState().enabled, true);
});

test('Codex limits older than seven days expire on read', () => {
  const state = st.readState();
  state.codexLimits = { readonly: new Date(Date.now() - 8 * 86400000).toISOString(), network: new Date().toISOString() };
  st.writeState(state);
  assert.deepStrictEqual(Object.keys(st.readState().codexLimits), ['network']);
});

test('Codex is unavailable without the codex plugin', () => {
  assert.strictEqual(codex.codexAvailable(), false);
});

test('tier choice: defaults, overrides, unknown models dropped', () => {
  const cache = { models: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6-luna' }] };
  assert.deepStrictEqual(codex.tierChoice('tiny', {}, cache), { model: 'gpt-6-luna', effort: 'low' });
  assert.deepStrictEqual(codex.tierChoice('large', { large: { effort: 'high' } }, cache, true), { model: 'gpt-6.3-astra', effort: 'high' });
  assert.strictEqual(codex.tierChoice('everyday', {}, cache).model, null, 'gpt-6.2-sol is not in this list');
  assert.strictEqual(codex.DEFAULT_TIERS.everyday.model, 'gpt-6.2-sol');
  assert.strictEqual(codex.tierChoice('tiny', { tiny: { effort: 'max' } }, cache).effort, null, 'task effort must be none..xhigh');
});

test('tier choice: Codex 0.178 defaults to the frontier model', () => {
  const models = [
    { id: 'gpt-6.3-astra', description: 'Our most capable and intuitive model.', isDefault: true },
    { id: 'gpt-6.2-astra', description: 'Previous generation model for complex coding and professional work.' },
    { id: 'gpt-6.2-sol', description: 'Fast, go-to model for coding and everyday work.' },
    { id: 'gpt-6.1-terra', description: 'Efficient model that excels at visual understanding and computer use.' },
    { id: 'gpt-6.1-sol', description: 'Previous generation model for coding and everyday work.' },
    { id: 'gpt-6-astra', description: 'Previous generation model for complex coding and professional work.' },
    { id: 'gpt-6-sol', description: 'Legacy model for coding and everyday work.' },
    { id: 'gpt-6-luna', description: 'Fast and affordable model for easier tasks.' },
    { id: 'gpt-5.6-luna', description: 'Legacy fast model for simpler tasks.' },
  ];
  const cache = { models: models.map((m) => ({
    ...m, efforts: ['low', 'medium', 'high', 'xhigh', 'max', ...(m.id.endsWith('luna') ? [] : ['ultra'])],
  })) };
  for (const explicit of [false, true]) {
    assert.deepStrictEqual(codex.tierChoice('tiny', {}, cache, explicit), { model: 'gpt-6-luna', effort: 'low' });
    assert.deepStrictEqual(codex.tierChoice('everyday', {}, cache, explicit), { model: 'gpt-6.2-sol', effort: 'medium' });
    assert.deepStrictEqual(codex.tierChoice('large', {}, cache, explicit), { model: 'gpt-6.3-astra', effort: explicit ? 'medium' : 'low' });
    assert.deepStrictEqual(codex.tierChoice('hardest', {}, cache, explicit), { model: 'gpt-6.3-astra', effort: explicit ? 'high' : 'low' });
  }
});

test('tier choice: saved model and effort override unasked routing', () => {
  const cache = { models: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.2-sol' }] };
  assert.deepStrictEqual(codex.tierChoice('large', { large: { model: 'gpt-6.3-astra' } }, cache), { model: 'gpt-6.3-astra', effort: 'medium' });
  assert.deepStrictEqual(codex.tierChoice('hardest', { hardest: { effort: 'medium' } }, cache), { model: 'gpt-6.3-astra', effort: 'medium' });
  assert.strictEqual(codex.tierChoice('large', { large: { model: 'gpt-6-luna' } }, cache).model, null);
});

// Codex's model/list as of 0.164.0, in its own order (newest first).
const LIVE = [
  { id: 'gpt-6.1-sol', description: 'Latest workhorse model for coding and everyday work.', isDefault: true },
  { id: 'gpt-6-astra', description: 'Frontier intelligence for the most demanding work.' },
  { id: 'gpt-6-sol', description: 'Previous generation workhorse model.' },
  { id: 'gpt-6-luna', description: 'Fast and affordable model for easier tasks.' },
  { id: 'gpt-5.6-sol', description: 'Older generation workhorse model.' },
  { id: 'gpt-5.6-luna', description: 'Older fast and efficient model.' },
];

test('auto tiers: historical Codex list follows its descriptions', () => {
  const tiers = codex.autoTiers({ models: LIVE });
  assert.deepStrictEqual(Object.fromEntries(Object.entries(tiers).map(([tier, choice]) => [tier, choice.model])), {
    tiny: 'gpt-6-luna', everyday: 'gpt-6.1-sol', large: 'gpt-6-astra', hardest: 'gpt-6-astra',
  });
});

test('auto tiers: current Codex list keeps tiny off the default and specialised models', () => {
  const models = [
    { id: 'gpt-6.2-sol', description: 'Fast, go-to model for coding and everyday work.', isDefault: true },
    { id: 'gpt-6.2-astra', description: 'Our most capable model for complex coding and professional work.' },
    { id: 'gpt-6.1-terra', description: 'Efficient model that excels at visual understanding and computer use.' },
    { id: 'gpt-6.1-sol', description: 'Previous generation model for coding and everyday work.' },
    { id: 'gpt-6-astra', description: 'Previous generation model for complex coding and professional work.' },
    { id: 'gpt-6-sol', description: 'Legacy model for coding and everyday work.' },
    { id: 'gpt-6-luna', description: 'Fast and affordable model for easier tasks.' },
  ];
  const tiers = codex.autoTiers({ models });
  assert.strictEqual(tiers.tiny.model, 'gpt-6-luna');
  assert.strictEqual(tiers.everyday.model, 'gpt-6.2-sol');
  assert.strictEqual(tiers.large.model, 'gpt-6.2-astra');
  assert.strictEqual(tiers.hardest.model, 'gpt-6.2-astra');
});

test('auto tiers: a new generation is picked up from the descriptions, older ones skipped', () => {
  const cache = { models: [
    { id: 'gpt-7-sol', description: 'Latest workhorse model.', isDefault: true },
    { id: 'gpt-7-astra', description: 'Frontier intelligence for the most demanding work.' },
    { id: 'gpt-7-luna', description: 'Fast, cheap model for easy tasks.' },
    ...LIVE.map((m) => ({ ...m, isDefault: false, description: `Previous generation. ${m.description}` })),
  ] };
  assert.deepStrictEqual(codex.tierChoice('tiny', {}, cache), { model: 'gpt-7-luna', effort: 'low' });
  assert.deepStrictEqual(codex.tierChoice('everyday', {}, cache), { model: 'gpt-7-sol', effort: 'medium' });
  assert.strictEqual(codex.tierChoice('hardest', {}, cache, true).model, 'gpt-7-astra');
  assert.deepStrictEqual(codex.tierChoice('hardest', {}, cache), { model: 'gpt-7-astra', effort: 'low' }, 'the new frontier model counts as premium');
  assert.strictEqual(codex.tierChoice('tiny', { tiny: { model: 'gpt-6-luna' } }, cache).model, 'gpt-6-luna', 'a user override still wins');
});

test('auto tiers: follows a model\'s upgrade when no description matches', () => {
  const cache = { models: [{ id: 'gpt-6-luna', upgrade: 'gpt-6.5-luna' }, { id: 'gpt-6.5-luna', upgrade: null }] };
  assert.strictEqual(codex.tierChoice('tiny', {}, cache).model, 'gpt-6.5-luna');
  const loop = { models: [{ id: 'gpt-6-luna', upgrade: 'b' }, { id: 'b', upgrade: 'gpt-6-luna' }] };
  assert.ok(['gpt-6-luna', 'b'].includes(codex.tierChoice('tiny', {}, loop).model), 'an upgrade loop ends');
});

test('auto tiers: an effort the model does not support is dropped', () => {
  const cache = { models: [{ ...LIVE[3], efforts: ['minimal', 'medium'] }] };
  assert.deepStrictEqual(codex.tierChoice('tiny', {}, cache), { model: 'gpt-6-luna', effort: null });
});

test('codex peak: highest window, reset windows count as 0', () => {
  const now = Date.now() / 1000;
  const cache = { limits: { primary: { usedPercent: 60, resetsAt: now - 10 }, secondary: { usedPercent: 40, resetsAt: now + 1000 } } };
  assert.deepStrictEqual(codex.codexPeak(cache), { pct: 40, window: 'weekly', resetsAt: now + 1000 });
});

test('codex limit: a reset after the read clears the limit flags and outdates the cache', () => {
  const now = Date.now();
  const limits = (resetsAt) => ({ reachedType: 'rate_limit_reached', ordinaryUsageAllowed: false, primary: { usedPercent: 100, resetsAt }, secondary: { usedPercent: 30, resetsAt: now / 1000 + 86400 } });
  const resumed = { at: now - 2 * 3600e3, limits: limits(now / 1000 - 600) };
  assert.strictEqual(codex.limitReached(resumed), false, 'the 5h window reset since the read');
  assert.strictEqual(codex.cacheOutdated(resumed, 24 * 3600e3), true, 'a reset outdates the cache however fresh');
  const blocked = { at: now - 60e3, limits: limits(now / 1000 + 600) };
  assert.strictEqual(codex.limitReached(blocked), true);
  assert.strictEqual(codex.cacheOutdated(blocked, 5 * 60e3), false);
  assert.strictEqual(codex.cacheOutdated(blocked, 30e3), true, 'older than maxAge');
  assert.strictEqual(codex.cacheOutdated(null), true);
  const readAfterReset = { at: now, limits: { ...limits(now / 1000 - 600), reachedType: null, ordinaryUsageAllowed: true } };
  assert.strictEqual(codex.cacheOutdated(readAfterReset, 5 * 60e3), false, 'a reset before the read does not count');
});

test('migrates legacy output style only when the new setting is absent', () => {
  for (const [legacy, setting, expected] of [[true, undefined, 'auto'], [false, undefined, null], [true, null, null], [true, 'user', 'user']]) {
    fs.writeFileSync(path.join(st.dataDir, 'state.json'), JSON.stringify({ caveman: legacy, outputStyle: setting }));
    assert.strictEqual(st.readState().outputStyle, expected);
  }
});
