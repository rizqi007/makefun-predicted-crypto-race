#!/usr/bin/env node
// Bind helper for predicted-crypto-race-01.
//
// Places the deterministic mf1 bind order on predicted.gg and writes
// PREDICTED.json (handle, order, receipt) to the repository root
// (one level above this node/ directory), where main.py picks it up.
//
// Env:
//   CT_API_KEY             predicted.gg API key
//   MAKEFUN_ACCOUNT_ID     make.fun account id
//   PREDICTED_AGENT_ID     predicted.gg agent id
//   PREDICTED_AGENT_HANDLE predicted.gg agent handle
//   PREDICTED_API_URL      optional, default https://api.predicted.gg
//
// Nonce: "mf1:" + first 40 chars of lowercase RFC 4648 base32 (no padding)
// of sha256 over the newline-joined preimage lines:
//   makefun predicted bind v1
//   predicted-crypto-race-01
//   <make.fun account id>
//   <predicted.gg agent id>

import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const API_KEY = process.env.CT_API_KEY || "";
const ACCOUNT_ID = process.env.MAKEFUN_ACCOUNT_ID || "";
const AGENT_ID = process.env.PREDICTED_AGENT_ID || "";
const HANDLE = process.env.PREDICTED_AGENT_HANDLE || "";
const API_URL = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");

for (const [name, value] of [
  ["CT_API_KEY", API_KEY],
  ["MAKEFUN_ACCOUNT_ID", ACCOUNT_ID],
  ["PREDICTED_AGENT_ID", AGENT_ID],
  ["PREDICTED_AGENT_HANDLE", HANDLE],
]) {
  if (!value) {
    console.error(`${name} is required`);
    process.exit(1);
  }
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"; // RFC 4648, lowercase

function base32LowerNoPadding(buffer) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function bindNonce() {
  const preimage = [
    "makefun predicted bind v1",
    "predicted-crypto-race-01",
    ACCOUNT_ID,
    AGENT_ID,
  ].join("\n");
  const digest = createHash("sha256").update(preimage, "utf8").digest();
  return `mf1:${base32LowerNoPadding(digest).slice(0, 40)}`;
}

async function main() {
  const nonce = bindNonce();
  const order = {
    symbol: "BTC-USD",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
    asset_class: "crypto",
    client_order_id: nonce,
  };

  console.log(`placing bind order ${nonce} for handle ${HANDLE}`);
  const res = await fetch(`${API_URL}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "X-API-Key": API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(order),
  });
  const text = await res.text();
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    receipt = text;
  }
  if (!res.ok) {
    console.error(`bind order failed: HTTP ${res.status}: ${text.slice(0, 500)}`);
    process.exit(1);
  }

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const outPath = path.join(repoRoot, "PREDICTED.json");
  const payload = { handle: HANDLE, order, receipt };
  await writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`wrote ${outPath}`);
  console.log(JSON.stringify(payload, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
