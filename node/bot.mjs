// make.fun predicted-stocks-week-01 live paper trading bot
// Node 22+ stdlib only, zero external dependencies.
//
// Strategy: MPPM(gamma=10) risk budgeting. gamma=10 heavily penalizes return
// variance and scores liquidation at -100, so the bot runs deliberately small,
// diversified, phased positions across a liquid US equity basket
// (SPY, QQQ, AAPL, MSFT, NVDA) with a persistent cash buffer, per-symbol and
// total exposure caps, volatility-scaled sizing, intraday momentum plus a
// mean-reversion guardrail, and a rebalance throttle so positions are built
// smoothly across remaining NYSE sessions targeting >= 10 modest diversified
// stock fills without churn.
//
// Order rules:
//   - every live order: asset_class "stock", time_in_force "day"
//   - client_order_id = "mf1.<RACE_COMMIT8>.<n>" with n monotonically
//     increasing and persisted in STATE_FILE so restarts never collide IDs

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const API_BASE =
  process.env.PREDICTED_API_URL ||
  process.env.CT_API_URL ||
  'https://api.predicted.gg';
const API_KEY = process.env.CT_API_KEY;
const COMMIT8 = process.env.RACE_COMMIT8;
const SYMBOLS = (
  process.env.TRADE_SYMBOLS || 'SPY,QQQ,AAPL,MSFT,NVDA'
)
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);
const POLL_INTERVAL_SEC = Number(process.env.POLL_INTERVAL_SEC || 120);
const MAX_POSITION_FRAC = Number(process.env.MAX_POSITION_FRAC || 0.10);
const MAX_TOTAL_EXPOSURE = Number(process.env.MAX_TOTAL_EXPOSURE || 0.45);
const STATE_FILE = process.env.STATE_FILE || '.bot-state.json';
const ONCE = process.env.ONCE === '1';
const CHECK_FEED = process.argv.includes('--check-feed');
const MIN_ORDER_NOTIONAL_USD = 25;
const PHASE_FRAC = 0.25; // fraction of target delta traded per cycle
const MAX_HISTORY_POINTS = 120;

const COMMIT8_RE = /^[0-9a-f]{8}$/;

function log(...args) {
  const stamp = new Date().toISOString();
  process.stdout.write(`[${stamp}] ${args.map(String).join(' ')}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateCommit8() {
  if (!COMMIT8 || !COMMIT8_RE.test(COMMIT8)) {
    log(
      'FATAL: RACE_COMMIT8 must be exactly 8 lowercase hex chars (got:',
      JSON.stringify(COMMIT8),
      ')'
    );
    process.exit(1);
  }
}

// ---------------- market hours guard (America/New_York) ----------------

function etParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  return o;
}

function hhmmToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function isRegularMarketHours() {
  const p = etParts();
  const weekday = p.weekday; // Mon | Tue | Wed | Thu | Fri | Sat | Sun
  if (
    weekday !== 'Mon' &&
    weekday !== 'Tue' &&
    weekday !== 'Wed' &&
    weekday !== 'Thu' &&
    weekday !== 'Fri'
  ) {
    return false;
  }
  const now = hhmmToMinutes(`${p.hour}:${p.minute}`);
  return now >= hhmmToMinutes('09:30') && now < hhmmToMinutes('16:00');
}

// ---------------- state persistence ----------------

function emptyState() {
  return { nextSeq: 1, symbols: {} };
}

async function loadState() {
  try {
    const raw = await readFile(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.nextSeq === 'number' &&
      parsed.symbols &&
      typeof parsed.symbols === 'object'
    ) {
      return parsed;
    }
  } catch {
    // file missing or corrupt -> start fresh
  }
  return emptyState();
}

async function saveState(state) {
  try {
    await writeFile(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
  } catch (err) {
    log('WARN: could not write state file:', err.message);
  }
}

function nextOrderId(state) {
  const n = state.nextSeq;
  state.nextSeq = n + 1;
  return `mf1.${COMMIT8}.${n}`;
}

// ---------------- predicted.gg API client ----------------

async function apiRequest(path, { method = 'GET', body } = {}) {
  const url = `${API_BASE}${path}`;
  const headers = {
    Authorization: `Bearer ${API_KEY}`,
    'Content-Type': 'application/json'
  };
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let data;
      try {
        data = text.length === 0 ? undefined : JSON.parse(text);
      } catch {
        data = text;
      }
      if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
        lastErr = new Error(`transient ${res.status} for ${method} ${path}`);
        lastErr.status = res.status;
        await sleep(1000 * (attempt + 1) * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        const err = new Error(
          `API ${method} ${path} failed: HTTP ${res.status} ${String(data)}`
        );
        err.status = res.status;
        throw err;
      }
      return data;
    } catch (err) {
      if (err.status !== 429 && !(err.status >= 500 && err.status < 600)) {
        throw err;
      }
      lastErr = err;
      if (attempt === 3) throw err;
      await sleep(1000 * (attempt + 1) * (attempt + 1));
    }
  }
  throw lastErr;
}

async function apiGet(path) {
  return apiRequest(path, { method: 'GET' });
}

async function apiPostOrder(order) {
  return apiRequest('/v1/orders', { method: 'POST', body: order });
}

// ---------------- price feed (predicted.gg provides no quotes) ----------------

function defaultFeedUrl(symbol) {
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1m`;
}

function fallbackFeedUrl(symbol) {
  return `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbol)}`;
}

function uaHeaders() {
  return {
    'User-Agent':
      'Mozilla/5.0 (compatible; makefun-predicted-bot/1.0; +https://make.fun)',
    Accept: 'application/json'
  };
}

async function fetchJsonFeed(url) {
  const res = await fetch(url, { headers: uaHeaders() });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function extractYahooChartPrice(data) {
  const chart = data && data.chart;
  if (!chart || !Array.isArray(chart.result) || chart.result.length === 0) {
    return null;
  }
  const meta = chart.result[0] && chart.result[0].meta;
  if (!meta || typeof meta.regularMarketPrice !== 'number') return null;
  return meta.regularMarketPrice;
}

function extractYahooQuotePrice(data, symbol) {
  const qr = data && data.quoteResponse;
  if (!qr || !Array.isArray(qr.result) || qr.result.length === 0) return null;
  const row = qr.result[0];
  if (row.symbol !== symbol) return null;
  if (typeof row.regularMarketPrice !== 'number') return null;
  return row.regularMarketPrice;
}

async function fetchPrice(symbol) {
  const configured = process.env.PRICE_FEED_URL;
  const candidates = [];
  if (configured) {
    candidates.push(configured.replace(/\{symbol\}/g, encodeURIComponent(symbol)));
  }
  candidates.push(defaultFeedUrl(symbol), fallbackFeedUrl(symbol));

  let lastErr;
  for (const url of candidates) {
    try {
      const data = await fetchJsonFeed(url);
      let price = null;
      let source = url;
      try {
        price = extractYahooChartPrice(data);
        source = 'yahoo-chart';
      } catch {
        // fall through to quote
      }
      if (price === null) {
        try {
          price = extractYahooQuotePrice(data, symbol);
          source = 'yahoo-quote';
        } catch {
          price = null;
        }
      }
      if (price === null || !Number.isFinite(price) || price <= 0) {
        throw new Error(`no usable price in response from ${url}`);
      }
      return { price, source };
    } catch (err) {
      lastErr = err;
      log(
        `WARN: price feed failed for ${symbol} (${url}):`,
        err.message
      );
      continue;
    }
  }
  log(`ERROR: all price feed candidates failed for ${symbol}:`, lastErr.message);
  return null;
}

// ---------------- strategy ----------------

function sma(history) {
  if (history.length === 0) return 0;
  let sum = 0;
  for (const point of history) sum += point.p;
  return sum / history.length;
}

function volatility(history) {
  if (history.length < 2) return 0;
  const mean = sma(history);
  let sumSq = 0;
  for (const point of history) {
    const d = point.p - mean;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (history.length - 1)) / mean;
}

function computeOrders(account, positions, prices, state) {
  const equityRaw = account.equity ?? account.cash ?? 0;
  const equity = Number(equityRaw) || 0;
  if (equity <= 0) {
    log('WARN: no usable equity from account; skipping orders');
    return [];
  }

  const currentQty = {};
  let currentValue = 0;
  for (const pos of positions) {
    const sym = String(pos.symbol ?? '').toUpperCase();
    const qty = Number(pos.qty ?? pos.quantity ?? 0);
    const price = Number(pos.current_price ?? pos.market_price ?? 0);
    if (!sym) continue;
    currentQty[sym] = qty;
    currentValue += qty * (price > 0 ? price : prices.get(sym) ?? 0);
  }

  const totalCapValue = equity * MAX_TOTAL_EXPOSURE;
  const perSymbolCapValue = equity * MAX_POSITION_FRAC;

  const rawTargets = {};
  let rawTotal = 0;
  for (const symbol of SYMBOLS) {
    const price = prices.get(symbol);
    if (!price || price <= 0) continue;
    const symState = state.symbols[symbol];
    const history = symState ? symState.history : [];
    const mean = sma(history) || price;
    const vol = volatility(history);
    const momentum = (price - mean) / mean;
    const volScaled = vol > 0 ? Math.min(momentum / Math.max(vol, 0.005), 3) : momentum;
    let score = Math.max(-1, Math.min(1, volScaled));
    if (momentum > 0.03) score = -Math.min(1, (momentum - 0.03) / 0.05);
    else if (momentum < -0.03) score = Math.min(1, (-momentum - 0.03) / 0.05);
    const targetFrac = score * MAX_POSITION_FRAC * 0.6;
    let targetValue = equity * Math.max(0, targetFrac);
    targetValue = Math.min(targetValue, perSymbolCapValue);
    rawTargets[symbol] = { value: targetValue, price };
    rawTotal += targetValue;
  }

  const scale = rawTotal > totalCapValue ? totalCapValue / rawTotal : 1;
  const orders = [];

  for (const symbol of SYMBOLS) {
    const target = rawTargets[symbol];
    const price = prices.get(symbol);
    if (!price || price <= 0 || !target) continue;
    const targetValue = target.value * scale;
    const curQty = currentQty[symbol] ?? 0;
    const curPrice = prices.get(symbol) ?? price;
    const curValue = curQty * curPrice;
    const deltaValue = targetValue - curValue;

    const tradeValue = deltaValue * PHASE_FRAC;
    if (Math.abs(tradeValue) < MIN_ORDER_NOTIONAL_USD) continue;

    const side = tradeValue > 0 ? 'buy' : 'sell';
    let notional = Math.abs(tradeValue);
    if (side === 'buy') {
      const cash = Number(account.cash ?? 0);
      if (cash <= 0) continue;
      notional = Math.min(notional, cash * 0.95);
      if (notional < MIN_ORDER_NOTIONAL_USD) continue;
    }
    const qty = notional / price;
    const limit_price = Math.round(price * 100) / 100;
    orders.push({ symbol, side, qty: Math.max(qty, 1e-6), limit_price });
  }

  return orders;
}

// ---------------- main loop ----------------

let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log(`received ${sig}, shutting down gracefully...`);
    shuttingDown = true;
  });
}

async function runCycle(state) {
  const inHours = isRegularMarketHours();
  if (!inHours) {
    const p = etParts();
    log(`market closed (NYSE ${p.weekday} ${p.hour}:${p.minute} ET); idling`);
    return true;
  }

  let account = {};
  let positions = [];
  try {
    const acct = await apiGet('/v1/account');
    account =
      acct && typeof acct === 'object' && !Array.isArray(acct) ? acct : {};
    const pos = await apiGet('/v1/positions');
    positions = Array.isArray(pos) ? pos : [];
  } catch (err) {
    log('ERROR: failed to read account/positions:', err.message);
    return false;
  }

  const prices = new Map();
  for (const symbol of SYMBOLS) {
    const quote = await fetchPrice(symbol);
    if (quote) {
      prices.set(symbol, quote.price);
      const symState =
        state.symbols[symbol] ?? { price: 0, ts: '', history: [] };
      symState.price = quote.price;
      symState.ts = new Date().toISOString();
      symState.history.push({ t: symState.ts, p: quote.price });
      if (symState.history.length > MAX_HISTORY_POINTS) {
        symState.history = symState.history.slice(-MAX_HISTORY_POINTS);
      }
      state.symbols[symbol] = symState;
      log(`price ${symbol} = $${quote.price.toFixed(2)} (${quote.source})`);
    } else {
      log(`WARN: skipping ${symbol} (no price)`);
    }
  }

  const orders = computeOrders(account, positions, prices, state);
  if (orders.length === 0) {
    log('no orders this cycle');
    await saveState(state);
    return true;
  }

  log(`placing ${orders.length} order(s) this cycle`);
  for (const order of orders) {
    if (shuttingDown) break;
    const payload = {
      symbol: order.symbol,
      side: order.side,
      qty: order.qty,
      type: 'limit',
      limit_price: order.limit_price,
      asset_class: 'stock',
      time_in_force: 'day',
      order_class: 'simple',
      extended_hours: false,
      client_order_id: nextOrderId(state)
    };
    try {
      const res = await apiPostOrder(payload);
      log(
        `ORDER ${payload.client_order_id} ${order.side} ${order.qty.toFixed(6)} ${order.symbol} @ ${order.limit_price.toFixed(2)} ->`,
        JSON.stringify(res).slice(0, 300)
      );
      await saveState(state);
    } catch (err) {
      log(`ERROR: order failed ${order.symbol}:`, err.message);
      if (err.status === 422) {
        log('-> pausing (session_closed / rejected), will retry next cycle');
      }
    }
  }

  await saveState(state);
  return true;
}

async function main() {
  if (CHECK_FEED) {
    log('--check-feed mode: fetching live prices (no predicted.gg, no API key)');
    for (const symbol of SYMBOLS) {
      const quote = await fetchPrice(symbol);
      if (quote) {
        log(`${symbol}: $${quote.price.toFixed(2)} via ${quote.source}`);
      } else {
        log(`${symbol}: price unavailable`);
      }
    }
    return;
  }

  validateCommit8();
  if (!API_KEY) {
    log('FATAL: CT_API_KEY is required for live trading');
    process.exit(1);
  }

  log(`bot starting: commit=${COMMIT8} symbols=${SYMBOLS.join(',')} base=${API_BASE}`);
  log(`state file: ${STATE_FILE} | poll interval: ${POLL_INTERVAL_SEC}s`);
  log(`risk caps: MAX_POSITION_FRAC=${MAX_POSITION_FRAC} MAX_TOTAL_EXPOSURE=${MAX_TOTAL_EXPOSURE}`);

  const state = await loadState();

  while (!shuttingDown) {
    await runCycle(state);
    if (ONCE) break;
    await sleep(POLL_INTERVAL_SEC * 1000);
  }

  await saveState(state);
  log('bot stopped');
}

main().catch((err) => {
  log('FATAL:', err.message);
  process.exit(1);
});
