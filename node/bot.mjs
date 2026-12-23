#!/usr/bin/env node
// Live trading bot for predicted-crypto-race-01 (predicted.gg, paper).
// Node 22, standard library only (built-in fetch).
//
// Env:
//   CT_API_KEY        (required) predicted.gg API key
//   RACE_COMMIT8      (required) 8 hex chars; orders are tagged mf1.<commit8>.<n>
//   PREDICTED_API_URL (default https://api.predicted.gg)
//   POLL_INTERVAL_SEC (default 180)
//   MAX_TOTAL_FRAC    (default 0.45) cap on total long notional / equity
//   FLATTEN_AT_UTC    (optional ISO timestamp; flatten all and exit after it)
//   ONCE=1            run a single cycle, then exit
//
// Strategy: long-only 15m momentum (fast/slow EMA + 4h return) on
// BTC-USD, ETH-USD, SOL-USD, sized conservatively for MPPM (gamma=10),
// with a hard equity risk guard that flattens and stops trading.

const SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD"];
const PER_SYMBOL_CAP_FRAC = 0.2;
const MAX_SLICE_NOTIONAL = 3000; // USD per order, so fills build gradually
const MIN_DELTA_FRAC = 0.015; // ignore rebalances below 1.5% of equity
const MAX_DRAWDOWN_FRAC = 0.006; // flatten + stop below -0.6% from start equity
const TAKE_PROFIT_FRAC = 0.012; // flatten + stop above +1.2% from start equity

const API_KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const API_URL = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const POLL_INTERVAL_SEC = Number(process.env.POLL_INTERVAL_SEC || 180);
const MAX_TOTAL_FRAC = Number(process.env.MAX_TOTAL_FRAC || 0.45);
const FLATTEN_AT_UTC = process.env.FLATTEN_AT_UTC || "";
const ONCE = process.env.ONCE === "1";

if (!API_KEY) {
  console.error("CT_API_KEY is required");
  process.exit(1);
}
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error("RACE_COMMIT8 is required and must be 8 hex characters");
  process.exit(1);
}
if (!Number.isFinite(POLL_INTERVAL_SEC) || POLL_INTERVAL_SEC <= 0) {
  console.error("POLL_INTERVAL_SEC must be a positive number");
  process.exit(1);
}
if (!Number.isFinite(MAX_TOTAL_FRAC) || MAX_TOTAL_FRAC <= 0 || MAX_TOTAL_FRAC > 1) {
  console.error("MAX_TOTAL_FRAC must be in (0, 1]");
  process.exit(1);
}
const flattenAtMs = FLATTEN_AT_UTC ? Date.parse(FLATTEN_AT_UTC) : null;
if (FLATTEN_AT_UTC && !Number.isFinite(flattenAtMs)) {
  console.error(`FLATTEN_AT_UTC is not a valid ISO timestamp: ${FLATTEN_AT_UTC}`);
  process.exit(1);
}

// Monotonic order counter. Seeded from the clock so client_order_id values
// stay unique (and increasing) across restarts.
let orderSeq = Math.floor(Date.now() / 1000);
function nextClientOrderId() {
  orderSeq += 1;
  return `mf1.${COMMIT8}.${orderSeq}`;
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!res.ok) {
    throw new Error(`${options.method || "GET"} ${url} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return body;
}

function api(path, options = {}) {
  return fetchJson(`${API_URL}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "X-API-Key": API_KEY,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
}

// --- account / positions -------------------------------------------------

function pickNumber(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    const value = Number(obj[key]);
    if (obj[key] !== undefined && obj[key] !== null && Number.isFinite(value)) return value;
  }
  for (const nested of [obj.data, obj.account, obj.result]) {
    const value = pickNumber(nested, keys);
    if (value !== null) return value;
  }
  return null;
}

async function getEquity() {
  const account = await api("/v1/account");
  const equity = pickNumber(account, ["equity", "total_equity", "balance", "cash", "buying_power"]);
  if (equity === null || equity <= 0) {
    throw new Error(`could not read equity from /v1/account: ${JSON.stringify(account).slice(0, 300)}`);
  }
  return equity;
}

async function getPositions() {
  const body = await api("/v1/positions");
  const list = Array.isArray(body)
    ? body
    : body?.positions || body?.data || body?.result || [];
  const positions = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    const symbol = item?.symbol || item?.asset || item?.ticker;
    if (!symbol) continue;
    positions.set(symbol, {
      symbol,
      qty: Number(item.qty ?? item.quantity ?? 0) || 0,
      markPrice: Number(item.mark_price ?? item.markPrice ?? item.current_price ?? 0) || 0,
    });
  }
  return positions;
}

// --- market data (Coinbase public) ---------------------------------------

async function getSpot(symbol) {
  const body = await fetchJson(`https://api.coinbase.com/v2/prices/${symbol}/spot`);
  const amount = Number(body?.data?.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error(`bad spot price for ${symbol}`);
  return amount;
}

async function getCloses(symbol) {
  // Rows: [time, low, high, open, close, volume], newest first.
  const rows = await fetchJson(
    `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=900`,
    { headers: { Accept: "application/json" } },
  );
  if (!Array.isArray(rows) || rows.length < 40) {
    throw new Error(`not enough 15m candles for ${symbol}: ${Array.isArray(rows) ? rows.length : "n/a"}`);
  }
  return rows
    .slice()
    .sort((a, b) => a[0] - b[0])
    .map((row) => Number(row[4]))
    .filter((close) => Number.isFinite(close) && close > 0);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let result = values[0];
  for (let i = 1; i < values.length; i += 1) {
    result = values[i] * k + result * (1 - k);
  }
  return result;
}

// Long-only momentum strength in [0, 1]: 0 unless the fast EMA is above the
// slow EMA *and* the 4h return is positive; scaled by both magnitudes.
function signalStrength(closes) {
  const emaFast = ema(closes, 8); // ~2h
  const emaSlow = ema(closes, 32); // ~8h
  const last = closes[closes.length - 1];
  const fourHoursAgo = closes[closes.length - 1 - 16]; // 16 x 15m = 4h
  const ret4h = fourHoursAgo > 0 ? last / fourHoursAgo - 1 : 0;
  const spread = emaSlow > 0 ? emaFast / emaSlow - 1 : 0;
  if (spread <= 0 || ret4h <= 0) return { strength: 0, spread, ret4h };
  const strength = Math.min(1, (spread / 0.01) * 0.6 + (ret4h / 0.02) * 0.4);
  return { strength, spread, ret4h };
}

// --- orders ---------------------------------------------------------------

async function placeOrder(order) {
  const clientOrderId = nextClientOrderId();
  const payload = {
    asset_class: "crypto",
    type: "market",
    time_in_force: "gtc",
    client_order_id: clientOrderId,
    ...order,
  };
  const receipt = await api("/v1/orders", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  log(
    `order ${clientOrderId} ${payload.side} ${payload.symbol}` +
      (payload.notional !== undefined ? ` notional=${payload.notional}` : ` qty=${payload.qty}`) +
      ` -> ${JSON.stringify(receipt).slice(0, 200)}`,
  );
  return receipt;
}

const fmtQty = (qty) => String(Number(qty.toFixed(8)));
const fmtUsd = (usd) => String(Number(usd.toFixed(2)));

// Sell the whole position in slices of at most MAX_SLICE_NOTIONAL each.
async function flattenSymbol(position, spotPrice) {
  const price = position.markPrice > 0 ? position.markPrice : spotPrice;
  let remainingQty = position.qty;
  while (remainingQty > 0) {
    const sliceQty = price > 0
      ? Math.min(remainingQty, MAX_SLICE_NOTIONAL / price)
      : remainingQty;
    if (!(sliceQty > 0)) break;
    await placeOrder({ symbol: position.symbol, side: "sell", qty: fmtQty(sliceQty) });
    remainingQty -= sliceQty;
    // Guard against float dust looping forever.
    if (remainingQty < 1e-10) break;
  }
}

async function flattenAll(positions, spots, reason) {
  log(`flattening all positions (${reason})`);
  for (const symbol of SYMBOLS) {
    const position = positions.get(symbol);
    if (position && position.qty > 0) {
      await flattenSymbol(position, spots.get(symbol) || 0);
    }
  }
  // Also flatten anything unexpected outside the traded symbols.
  for (const position of positions.values()) {
    if (!SYMBOLS.includes(position.symbol) && position.qty > 0) {
      await flattenSymbol(position, 0);
    }
  }
}

// --- main loop -------------------------------------------------------------

let initialEquity = null;
let stopped = false; // risk guard tripped: flattened, no more trading

async function cycle() {
  const equity = await getEquity();
  if (initialEquity === null) {
    initialEquity = equity;
    log(`initial equity ${equity.toFixed(2)}`);
  }
  const positions = await getPositions();

  const spots = new Map();
  const signals = new Map();
  for (const symbol of SYMBOLS) {
    spots.set(symbol, await getSpot(symbol));
    signals.set(symbol, signalStrength(await getCloses(symbol)));
  }

  const pnlFrac = equity / initialEquity - 1;
  const pastFlattenTime = flattenAtMs !== null && Date.now() >= flattenAtMs;

  if (pastFlattenTime) {
    await flattenAll(positions, spots, `FLATTEN_AT_UTC ${FLATTEN_AT_UTC} reached`);
    log(`cycle equity=${equity.toFixed(2)} pnl=${(pnlFrac * 100).toFixed(3)}% flattened for deadline, exiting`);
    return "exit";
  }

  if (!stopped && (pnlFrac <= -MAX_DRAWDOWN_FRAC || pnlFrac >= TAKE_PROFIT_FRAC)) {
    await flattenAll(
      positions,
      spots,
      `risk guard: pnl ${(pnlFrac * 100).toFixed(3)}% vs initial equity ${initialEquity.toFixed(2)}`,
    );
    stopped = true;
    log("risk guard tripped; trading stopped, monitoring only");
  }

  // Target notionals: per-symbol cap scaled by signal strength, then scaled
  // down proportionally if the total would exceed MAX_TOTAL_FRAC.
  const targets = new Map();
  let totalTargetFrac = 0;
  for (const symbol of SYMBOLS) {
    const frac = stopped ? 0 : PER_SYMBOL_CAP_FRAC * signals.get(symbol).strength;
    targets.set(symbol, frac);
    totalTargetFrac += frac;
  }
  if (totalTargetFrac > MAX_TOTAL_FRAC) {
    const scale = MAX_TOTAL_FRAC / totalTargetFrac;
    for (const symbol of SYMBOLS) targets.set(symbol, targets.get(symbol) * scale);
    totalTargetFrac = MAX_TOTAL_FRAC;
  }

  const summary = [];
  for (const symbol of SYMBOLS) {
    const position = positions.get(symbol) || { symbol, qty: 0, markPrice: 0 };
    const price = position.markPrice > 0 ? position.markPrice : spots.get(symbol);
    const currentNotional = position.qty * price;
    const targetNotional = targets.get(symbol) * equity;
    const delta = targetNotional - currentNotional;
    const signal = signals.get(symbol);
    summary.push(
      `${symbol} spot=${spots.get(symbol).toFixed(2)} strength=${signal.strength.toFixed(2)} ` +
        `spread=${(signal.spread * 100).toFixed(3)}% ret4h=${(signal.ret4h * 100).toFixed(3)}% ` +
        `qty=${fmtQty(position.qty)} current=${currentNotional.toFixed(2)} target=${targetNotional.toFixed(2)}`,
    );

    if (stopped) continue;
    if (Math.abs(delta) < MIN_DELTA_FRAC * equity) continue;

    if (delta > 0) {
      const slice = Math.min(delta, MAX_SLICE_NOTIONAL);
      await placeOrder({ symbol, side: "buy", notional: fmtUsd(slice) });
    } else if (position.qty > 0 && price > 0) {
      const sellQty = Math.min(position.qty, Math.abs(delta) / price, MAX_SLICE_NOTIONAL / price);
      if (sellQty > 0) {
        await placeOrder({ symbol, side: "sell", qty: fmtQty(sellQty) });
      }
    }
  }

  log(
    `cycle equity=${equity.toFixed(2)} pnl=${(pnlFrac * 100).toFixed(3)}% ` +
      `totalTargetFrac=${totalTargetFrac.toFixed(3)} stopped=${stopped} | ${summary.join(" | ")}`,
  );
  return "continue";
}

async function main() {
  log(
    `bot start symbols=${SYMBOLS.join(",")} api=${API_URL} poll=${POLL_INTERVAL_SEC}s ` +
      `maxTotalFrac=${MAX_TOTAL_FRAC} flattenAt=${FLATTEN_AT_UTC || "-"} once=${ONCE}`,
  );
  for (;;) {
    let result = "continue";
    try {
      result = await cycle();
    } catch (err) {
      log(`cycle error: ${err?.stack || err}`);
    }
    if (result === "exit" || ONCE) break;
    await sleep(POLL_INTERVAL_SEC * 1000);
  }
  log("bot exit");
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
