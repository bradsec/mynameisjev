const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'jev-or-'));
process.env.CLAUDE_CONFIG_DIR = tmp;
process.env.OPENROUTER_API_KEY = 'fake-key';
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const cp = require('child_process');
const spawn = cp.spawn;
let launches = 0;
cp.spawn = () => ({ on() {}, unref() { launches++; } });
const or = require('../plugin/scripts/jev-openrouter');

cp.spawn = spawn;
let usage, limit, credits, rates;
const calls = [];
global.fetch = async (url, opts) => {
  calls.push([url, opts.headers]);
  const body = url.endsWith('/key') ? { data: { usage, limit_remaining: limit } }
    : url.endsWith('/credits') ? credits && { data: credits } : rates && { rates };
  return { ok: !!body, json: async () => body };
};

test('balance uses the lower available amount, even with refused credits or no cap', async () => {
  usage = 10;
  limit = 4;
  credits = { total_credits: 10, total_usage: 3 };
  const read = () => or.readCache('a');
  read();
  for (const [cap, account, expected] of [[4, credits, 4], [9, credits, 7], [null, credits, 7], [4, null, 4], [null, null, null]]) {
    limit = cap;
    credits = account;
    await or.refresh('USD');
    assert.equal(read().balance, expected);
    assert.equal(read().spend, 0);
  }
  assert.ok(calls.every(([url]) => url.startsWith('https://openrouter.ai/')));
});

test('first completed refresh establishes each baseline, failures retain figures and key changes reset them', async () => {
  process.env.OPENROUTER_API_KEY = 'second-fake';
  usage = 12;
  limit = 5;
  const first = or.readCache('first');
  or.refreshInBackgroundIfStale(first, 'USD');
  or.refreshInBackgroundIfStale(first, 'USD');
  assert.equal(launches, 1);
  await or.refresh('USD');
  assert.equal(or.readCache('next').spend, null);
  usage = 15;
  await or.refresh('USD');
  usage = 16;
  await or.refresh('USD');
  assert.equal(or.readCache('first').spend, 4);
  assert.equal(or.readCache('next').spend, 1);
  const before = global.fetch;
  global.fetch = async () => { throw Error('offline'); };
  await or.refresh('USD');
  global.fetch = before;
  const cached = or.readCache('first');
  assert.equal(cached.balance, 5);
  assert.equal(cached.spend, 4);
  or.refreshInBackgroundIfStale(cached, 'USD');
  assert.equal(launches, 1);
  process.env.OPENROUTER_API_KEY = 'third-fake';
  assert.equal(or.readCache('first').balance, null);
  usage = 20;
  await or.refresh('USD');
  assert.equal(or.readCache('first').spend, 0);
});

test('USD fallback, daily rates without credentials and sub-cent session spend', async () => {
  assert.equal(or.money(2, 'AUD', {}), 'US$2.00');
  or.readCache('first');
  rates = { AUD: 1.5, EUR: 0.9 };
  calls.length = 0;
  await or.refresh('AUD');
  await or.refresh('EUR');
  const fx = calls.filter(([url]) => url.includes('frankfurter'));
  assert.equal(fx.length, 1);
  assert.equal(fx[0][1]?.Authorization, undefined);
  const saved = or.readCache('first').rates;
  assert.equal(or.money(2, 'AUD', saved), 'A$3.00');
  assert.equal(or.money(2, 'EUR', saved), '€1.80');
  assert.equal(or.money(0.005, 'AUD', saved, true), '');
  assert.equal(or.money(5, 'JPY', { JPY: 153.4 }), '¥767.00');
  assert.equal(or.money(5, 'JPY', { JPY: 153.4 }, true), '¥767.00');
});

test('rate and usage failures preserve independent samples', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  process.env.OPENROUTER_API_KEY = 'independent';
  or.readCache('sample');
  now += 86400001;
  rates = { AUD: 2 };
  usage = 1;
  limit = 3;
  credits = null;
  await or.refresh('AUD');
  now += 86400001;
  rates = null;
  limit = 2;
  usage = 2;
  await or.refresh('AUD');
  assert.equal(or.readCache('sample').rates.AUD, 2);
  assert.equal(or.readCache('sample').balance, 2);
  now += 3599999;
  rates = { AUD: 3 };
  await or.refresh('AUD');
  assert.equal(or.readCache('sample').rates.AUD, 2);
  now++;
  limit = usage = undefined;
  await or.refresh('AUD');
  const saved = or.readCache('sample');
  assert.equal(saved.rates.AUD, 3);
  assert.equal(saved.spend, 1);
  assert.equal(saved.balance, 2);
});

test('broken caches recover and repeat reads leave the file untouched for a day', async t => {
  const file = path.join(tmp, 'mynameisjev', 'openrouter.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  usage = 5;
  limit = 2;
  credits = null;
  for (const raw of ['', '{', 'null', '[]', '42']) {
    fs.writeFileSync(file, raw);
    assert.equal(or.readCache('a').balance, null);
    await or.refresh('USD');
    assert.equal(or.readCache('a').balance, 2);
  }
  fs.utimesSync(file, 1000, 1000);
  now += 86399999;
  assert.equal(or.readCache('a').spend, 0);
  assert.equal(fs.statSync(file).mtimeMs, 1000000);
  now += 2;
  or.readCache('a');
  assert.notEqual(fs.statSync(file).mtimeMs, 1000000);
  now += 30 * 86400000 + 1;
  assert.equal(or.readCache('a').spend, null);
});
