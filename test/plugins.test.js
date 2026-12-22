const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-plugins-'));
process.env.CLAUDE_CONFIG_DIR = tmp;
process.env.CODEX_HOME = path.join(tmp, 'codex');
fs.mkdirSync(path.join(tmp, 'plugins'));
const names = ['older', 'equal', 'ahead', 'missing', 'disabled', 'unmatched', 'off'];
fs.writeFileSync(path.join(tmp, 'plugins', 'installed_plugins.json'), JSON.stringify({
  plugins: Object.fromEntries(names.map((name) => [`${name}@local`, [{ version: '2.0.0' }]])),
}));
fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({
  enabledPlugins: Object.fromEntries(names.filter((name) => name !== 'off').map((name) => [`${name}@local`, true])),
}));
fs.writeFileSync(path.join(tmp, 'plugins', 'known_marketplaces.json'), JSON.stringify({ local: { autoUpdate: true } }));
const exec = require('../plugin/scripts/jev-exec');
const codex = require('../plugin/scripts/jev-codex');
const plugins = require('../plugin/scripts/jev-plugins');
const updates = require('../plugin/scripts/jev-updates');
fs.mkdirSync(require('../plugin/scripts/jev-state').dataDir, { recursive: true });
const listing = [
  'older@remote installed, enabled 1.0.0',
  'equal@remote installed, enabled 2.0.0',
  'ahead@remote installed, enabled 3.0.0',
  'missing@remote not installed',
  'disabled@remote installed, disabled 1.0.0',
  'off@remote installed, enabled 1.0.0',
].join('\n');

function mockCommands(t) {
  t.mock.method(codex, 'codexAvailable', () => true);
  t.mock.method(exec, 'run', async (cmd, args) => {
    if (cmd === 'codex' && args.join(' ') === 'plugin list') return listing;
    if (cmd === 'codex' && args.join(' ') === '--version') return 'codex 1.0.0';
    if (cmd === 'rtk' && args.join(' ') === '--version') throw new Error('not installed');
    assert.fail(`Unexpected command: ${cmd} ${args.join(' ')}`);
  });
}

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('plugin pairs match enabled Claude names to Codex marketplaces without installing', async (t) => {
  mockCommands(t);
  const pairs = await plugins.pluginPairs();
  assert.deepEqual(pairs.map((p) => [p.name, p.codex.status]), [
    ['older', 'active'], ['equal', 'active'], ['ahead', 'active'], ['missing', 'missing'], ['disabled', 'disabled'],
  ]);
  assert.deepEqual(pairs[0], {
    name: 'older', claude: { id: 'older@local', version: '2.0.0' },
    codex: { id: 'older@remote', status: 'active', version: '1.0.0' },
  });
  assert.match(plugins.describePair(pairs[3]), /codex plugin add missing@remote/);
  assert.match(plugins.describePair(pairs[4]), /enable it in Codex/);
});

test('a slow Codex catalog is given up on well before the slash command limit', async (t) => {
  let timeout;
  t.mock.method(codex, 'codexAvailable', () => true);
  t.mock.method(exec, 'run', async (cmd, args, opts) => { timeout = opts.timeout; return listing; });
  await plugins.pluginPairs();
  assert.ok(timeout <= 30000, `${timeout} ms`);
});

test('a command that runs out of time says so', async () => {
  await assert.rejects(exec.run(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { timeout: 300 }), /failed: timed out after 0\.3s$/);
});

test('plugin pairs are empty without Codex and never invoke it', async (t) => {
  t.mock.method(codex, 'codexAvailable', () => false);
  t.mock.method(exec, 'run', () => assert.fail('Codex must not run'));
  assert.deepEqual(await plugins.pluginPairs(), []);
});

test('update checks report inactive counterparts and update only older active copies', async (t) => {
  mockCommands(t);
  t.mock.method(global, 'fetch', async () => ({ ok: true, json: async () => ({ tag_name: 'rust-v1.0.0' }) }));
  const found = await updates.runCheck();
  assert.deepEqual(found.errors, []);
  assert.deepEqual(found.missing, [
    'missing (Codex: missing, codex plugin add missing@remote)',
    'disabled (Codex: disabled, codex plugin add disabled@remote)',
  ]);
  assert.deepEqual(found.updates, [{
    kind: 'plugin', name: 'older@remote (Codex)', current: '1.0.0', latest: '2.0.0',
    apply: ['codex', ['plugin', 'add', 'older@remote']],
  }]);
});

test('update cache omits remote credentials and failed git arguments', async (t) => {
  const pluginsDir = path.join(tmp, 'plugins');
  const marketDir = path.join(pluginsDir, 'marketplaces', 'remote', '.claude-plugin');
  fs.mkdirSync(marketDir, { recursive: true });
  fs.writeFileSync(path.join(pluginsDir, 'installed_plugins.json'), JSON.stringify({ plugins: {
    'bad@remote': [{ version: '1', gitCommitSha: 'abc' }],
    'fail@remote': [{ version: '1', gitCommitSha: 'abc' }],
  } }));
  fs.writeFileSync(path.join(pluginsDir, 'known_marketplaces.json'), JSON.stringify({ remote: { autoUpdate: false } }));
  fs.writeFileSync(path.join(marketDir, 'marketplace.json'), JSON.stringify({ plugins: [
    { name: 'bad', source: { url: 'https://user:pass@example.com/repo.git' } },
    { name: 'fail', source: { url: 'https://example.com/secret-path.git' } },
  ] }));
  t.mock.method(codex, 'codexAvailable', () => false);
  t.mock.method(plugins, 'pluginPairs', async () => []);
  t.mock.method(exec, 'run', async (cmd, args) => {
    if (cmd === 'rtk') throw new Error('not installed');
    if (cmd === 'claude') return '';
    if (cmd === 'git') throw new Error(`git ${args.join(' ')} failed`);
    assert.fail(`Unexpected command: ${cmd}`);
  });
  const found = await updates.runCheck();
  const stored = JSON.stringify(updates.readCache());
  assert.strictEqual(found.errors.length, 2);
  assert.doesNotMatch(stored, /user:pass|secret-path/);
  assert.match(stored, /git ls-remote failed/);
});

test('a marketplace copy without git is compared by its recorded commit', async (t) => {
  const pluginsDir = path.join(tmp, 'plugins');
  const dir = path.join(pluginsDir, 'marketplaces', 'claude-plugins-official');
  fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'same', source: './a' }, { name: 'behind', source: './b' }] }));
  fs.writeFileSync(path.join(dir, '.gcs-sha'), `${'a'.repeat(40)}\n`);
  fs.writeFileSync(path.join(pluginsDir, 'installed_plugins.json'), JSON.stringify({ plugins: {
    'same@claude-plugins-official': [{ version: 'a'.repeat(12), gitCommitSha: 'a'.repeat(40) }],
    'behind@claude-plugins-official': [{ version: 'b'.repeat(12), gitCommitSha: 'b'.repeat(40) }],
  } }));
  t.mock.method(codex, 'codexAvailable', () => false);
  t.mock.method(plugins, 'pluginPairs', async () => []);
  t.mock.method(exec, 'run', async (cmd) => {
    if (cmd === 'claude') return '';
    throw new Error('not a git repository');
  });
  const found = await updates.runCheck({ all: true });
  assert.deepEqual(found.errors, []);
  assert.deepEqual(found.updates.map((u) => u.name), ['behind@claude-plugins-official']);
  fs.rmSync(dir, { recursive: true });
});

test('an explicit update checks afresh and covers auto-updating marketplaces', async (t) => {
  const pluginsDir = path.join(tmp, 'plugins');
  const installed = (version) => fs.writeFileSync(path.join(pluginsDir, 'installed_plugins.json'), JSON.stringify({ plugins: {
    'tool@auto': [{ version }], 'helper@claude-plugins-official': [{ version }],
  } }));
  for (const [market, name] of [['auto', 'tool'], ['claude-plugins-official', 'helper']]) {
    const dir = path.join(pluginsDir, 'marketplaces', market, '.claude-plugin');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'marketplace.json'), JSON.stringify({ plugins: [{ name, version: '2.0.0', source: './p' }] }));
  }
  fs.writeFileSync(path.join(pluginsDir, 'known_marketplaces.json'), JSON.stringify({ auto: { autoUpdate: true } }));
  installed('1.0.0');
  let calls = [];
  let refreshFails = false;
  t.mock.method(codex, 'codexAvailable', () => false);
  t.mock.method(plugins, 'pluginPairs', async () => []);
  t.mock.method(exec, 'run', async (cmd, args) => {
    if (cmd === 'rtk') throw new Error('not installed');
    calls.push(args.join(' '));
    if (refreshFails && args[1] === 'marketplace') throw new Error('offline');
    if (args[1] === 'update') installed('2.0.0');
    return '';
  });

  assert.deepEqual((await updates.runCheck()).updates, [], 'the daily check leaves them to Claude Code');
  assert.deepEqual(calls, []);

  const all = await updates.runCheck({ all: true });
  assert.deepEqual(all.updates.map((u) => u.name), ['tool@auto', 'helper@claude-plugins-official']);
  assert.deepEqual(updates.readCache().updates, [], 'the daily notice does not repeat them');

  // The cache says nothing is behind; the update must not trust it.
  calls = [];
  assert.deepEqual(await updates.applyUpdates(), ['updated tool@auto 1.0.0 -> 2.0.0', 'updated helper@claude-plugins-official 1.0.0 -> 2.0.0']);
  assert.ok(calls.indexOf('plugin marketplace update auto') < calls.indexOf('plugin update tool@auto'));

  assert.deepEqual(await updates.applyUpdates(), ['Everything is up to date.']);
  refreshFails = true;
  const failed = await updates.applyUpdates();
  assert.deepEqual(failed, ['check failed: marketplace auto: offline', 'check failed: marketplace claude-plugins-official: offline', 'No updates found, but some checks failed.']);
});
