// A session resumed after a break: the Codex cache says the limit was reached,
// but the window has reset since. The router must read Codex again before
// routing instead of keeping the prompt on Claude.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const script = path.join(__dirname, '../plugin/scripts/jev-router.js');

test('a cached Codex limit from before a reset is re-read before routing', { skip: process.platform === 'win32' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-codex-resume-'));
  try {
    const claude = path.join(tmp, 'claude');
    const data = path.join(claude, 'mynameisjev');
    const bin = path.join(tmp, 'bin');
    const companion = path.join(claude, 'plugins', 'cache', 'openai-codex', 'codex', '1.0.0', 'scripts');
    for (const d of [data, bin, companion]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(companion, 'codex-companion.mjs'), '');
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'codex@openai-codex': true } }));
    const now = Date.now() / 1000;
    // Fake `codex app-server`: answers each request with fresh, unlimited usage.
    fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const rl = require('readline').createInterface({ input: process.stdin });
const results = {
  initialize: {},
  'model/list': { data: [] },
  'account/rateLimits/read': { ordinaryUsageAllowed: true, rateLimits: { planType: 'plus', rateLimitReachedType: null,
    primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: ${Math.round(now + 18000)} },
    secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: ${Math.round(now + 86400)} } } },
};
rl.on('line', (l) => { const m = JSON.parse(l); if (m.id != null) console.log(JSON.stringify({ id: m.id, result: results[m.method] })); });
`, { mode: 0o755 });
    const cachePath = path.join(data, 'codex-cache.json');
    const before = Date.now() - 2 * 3600e3;
    fs.writeFileSync(cachePath, JSON.stringify({ at: before, models: [], limits: {
      ordinaryUsageAllowed: false, reachedType: 'rate_limit_reached', planType: 'plus',
      primary: { usedPercent: 100, windowMins: 300, resetsAt: now - 600 },
      secondary: { usedPercent: 20, windowMins: 10080, resetsAt: now + 86400 },
    } }));
    fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ enabled: true }));
    const stub = path.join(tmp, 'stub-fetch.js');
    fs.writeFileSync(stub, `global.fetch = async () => ({ ok: true, json: async () => ({ answers: { size: { choice: 'everyday', confidence: 0.9 }, contained: { noul: 0.9 }, heavy: { noul: 0.1 }, coding: { noul: 0.9 }, effort: { score: 0.2 } }, usage: { cost: 0 } }) });`);
    const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: path.join(tmp, 'codex'), CLAUDE_PROJECT_DIR: tmp, HOME: tmp, OPENROUTER_API_KEY: 'sk-test', PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const input = JSON.stringify({ prompt: 'Fix the off-by-one error in the pagination helper in src/page.js.', session_id: 's1', cwd: tmp });
    const out = execFileSync(process.execPath, ['--require', stub, script], { input, env }).toString();

    const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.ok(cache.at > before, 'cache re-read');
    assert.strictEqual(cache.limits.reachedType, null);
    const context = JSON.parse(out).hookSpecificOutput.additionalContext;
    assert.match(context, /codex/i, 'routed to Codex');
    assert.doesNotMatch(context, /limit reached|can't take work/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
