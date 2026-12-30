// The status line and detached refresher share USD figures and session baselines.
const { createHash } = require('crypto');
const { spawn } = require('child_process');
const st = require('./jev-state');

const currencies = 'USD AUD BRL CAD CHF CNY CZK DKK EUR GBP HKD HUF IDR ILS INR ISK JPY KRW MXN MYR NOK NZD PHP PLN RON SEK SGD THB TRY ZAR'.split(' ');
const hour = 3600000;
const day = 24 * hour;
const stale = (cache) => !cache.attempt || Date.now() - cache.attempt >= 60000;
const fingerprint = () => createHash('sha256').update(process.env.OPENROUTER_API_KEY).digest('hex').slice(0, 16);

function load(file) {
  const raw = st.readFileForUpdate(file);
  try {
    const cache = JSON.parse(raw);
    if (cache?.sessions && typeof cache.sessions === 'object' && !Array.isArray(cache.sessions) &&
        Object.values(cache.sessions).every(entry => Number.isFinite(entry?.seen))) return cache;
  } catch (_) { /* Replace a corrupt cache on the next write. */ }
  return {};
}

// Serialize only local edits. A refresher for a replaced key must not write back.
function update(edit, worker = false) {
  const file = st.dataFile('openrouter.json');
  return st.withLock(file + '.lock', st.SHARED_LOCK_WAIT_MS, () => {
    let cache = load(file);
    const key = fingerprint();
    if (cache.key !== key) {
      if (worker) return;
      cache = { key, sessions: {}, rates: cache.rates, nextRate: cache.nextRate };
    }
    const result = edit(cache);
    if (result !== false) st.writeFileAtomic(file, JSON.stringify(cache));
    return result;
  }).value;
}

function readCache(session) {
  const now = Date.now();
  const id = typeof session === 'string' && session && session.length <= 256 ? 'id:' + session : null;
  const expired = entry => now - entry.seen > 30 * day;
  let cache = load(st.dataFile('openrouter.json'));
  if (cache.key !== fingerprint() || Object.values(cache.sessions).some(expired) ||
      (id && (!cache.sessions[id] || now - cache.sessions[id].seen >= day))) {
    cache = update(current => {
      for (const [name, entry] of Object.entries(current.sessions)) {
        if (expired(entry)) delete current.sessions[name];
      }
      if (id) (current.sessions[id] ??= {}).seen = now;
      return current;
    });
    if (!cache) return;
  }
  const baseline = cache.sessions[id]?.baseline;
  const spend = Number.isFinite(baseline) ? Math.max(0, cache.usage - baseline) : null;
  return { balance: cache.balance ?? null, spend, rates: cache.rates, attempt: cache.attempt };
}

function refreshInBackgroundIfStale(cache, currency) {
  if (!cache || !stale(cache)) return false;
  // Reserve the minute under lock, including when spawn or the request fails.
  if (!update(current => {
    if (!stale(current)) return false;
    current.attempt = Date.now();
    return true;
  }, true)) return false;
  const child = spawn(process.execPath, [__filename, 'refresh', currency], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.on('error', () => {}); // Keep the cached figures until the next interval.
  child.unref();
  return true;
}

async function request(url, headers) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (res.ok) return await res.json();
  } catch (_) { /* Offline or invalid response: keep the last sample. */ }
  return null;
}

async function refresh(currency) {
  const fetchRates = update(cache => {
    if (currency === 'USD' || Date.now() < cache.nextRate) return false;
    cache.nextRate = Date.now() + hour;
    return true;
  }, true);
  if (fetchRates === undefined) return;
  const headers = { Authorization: 'Bearer ' + process.env.OPENROUTER_API_KEY };
  const [key, credits, fx] = await Promise.all([
    request('https://openrouter.ai/api/v1/key', headers),
    request('https://openrouter.ai/api/v1/credits', headers),
    fetchRates && request('https://api.frankfurter.dev/v1/latest?base=USD'),
  ]);
  update(cache => {
    cache.attempt = Date.now();
    for (const code of currencies) {
      const rate = fx?.rates?.[code];
      if (code !== 'USD' && Number.isFinite(rate) && rate > 0) (cache.rates ??= {})[code] = rate;
    }
    if (fetchRates) {
      const rate = fx?.rates?.[currency];
      cache.nextRate = Date.now() + (Number.isFinite(rate) && rate > 0 ? day : hour);
    }
    const { usage, limit_remaining: limit } = key?.data || {};
    const { total_credits, total_usage } = credits?.data || {};
    const balances = [];
    if (Number.isFinite(limit)) balances.push(limit);
    if (Number.isFinite(total_credits) && Number.isFinite(total_usage)) balances.push(total_credits - total_usage);
    if (balances.length || Number.isFinite(usage)) cache.balance = balances.length ? Math.min(...balances) : null;
    if (Number.isFinite(usage)) {
      cache.usage = usage;
      for (const entry of Object.values(cache.sessions)) entry.baseline ??= usage;
    }
  }, true);
}

function money(usd, currency, rates, spend = false) {
  const rate = rates?.[currency];
  if (!Number.isFinite(rate)) currency = 'USD';
  const value = usd * (rate ?? 1);
  if (spend && value < 0.01) return '';
  const amount = new Intl.NumberFormat('en-US', {
    style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).format(value);
  return currency === 'USD' ? amount.replace('$', 'US$') : amount;
}

module.exports = { currencies, readCache, refreshInBackgroundIfStale, refresh, money };

if (require.main === module && process.argv[2] === 'refresh' && process.env.OPENROUTER_API_KEY) {
  refresh(process.argv[3]).catch(() => { process.exitCode = 1; });
}
