// FLOP Testnet: multi-turn session experiment (one channel, several turns, growing context) with the SDK's LongSession.
//
// Why: after runtime 1014057 the voucher is aggregateGn x 2e-8, and G_n grows with the context. One long turn often meets a
// silent miner; several moderate turns in ONE channel, with a small escrow, have been the shape that minted the most.
//
// This script only spends when SEND=true. A dry run (SEND not true) verifies the miner, quotes the first purchase and exits.
//
// Input (environment):
//   AGENT_WALLET_SEED   the wallet (Actions secret)
//   ENDPOINT            the miner's https session endpoint   MINER   optional miner SS58 address (read from the miner when empty)
//   MODEL               model slug, e.g. qwen/qwen3-14b
//   SEND                "true" = pay                    TURNS      number of turns (default 11)
//   ESCROW_FLOP         escrow ceiling of ONE channel in FLOP (default 1.2); MIN_ESCROW_FLOP optional miner minimum
//   MAX_TOKENS          completion tokens per turn (default 1024)
//   TABLE_CHARS_MT      size of the table in the first turn (default 8000 characters)
// Output lines: "MULTI OK ..." / "MULTI STOP: ..." and "CHANNEL: 0x..." for every channel seen.
import { ApiPromise, WsProvider } from "@polkadot/api";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady, mnemonicValidate, encodeAddress } from "@polkadot/util-crypto";
import { hexToU8a, u8aToHex } from "@polkadot/util";
import * as sdk from "@flop-labs/sdk";
import { mkdirSync } from "node:fs";

const env = process.env;
const int = (v, d) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : d; };
const SEND = env.SEND === "true";
let MINER = (env.MINER || "").trim(); // optional: taken from the miner's own info proof when empty
const ENDPOINT = (env.ENDPOINT || "").trim().replace(/\/+$/, "");
const MODEL = (env.MODEL || "").trim();
const TURNS = Math.min(40, int(env.TURNS, 11));
const ESCROW_FLOP = Number(env.ESCROW_FLOP || 1.2); // ceiling of one channel; raised to the miner's own minimum when that is higher
const MIN_ESCROW_ENV = Number(env.MIN_ESCROW_FLOP || 0); // optional: the miner's minimum when its offer cannot be read
const MAX_TOKENS = int(env.MAX_TOKENS, 1024);
const TABLE_CHARS = int(env.TABLE_CHARS_MT, 8000);
const WINDOW_SEC = int(env.WINDOW_SEC, 1200);
const LOCK_SEC = int(env.MAX_LOCK_SEC, 1800);
const TURN_TIMEOUT_SEC = int(env.TURN_TIMEOUT_SEC, 150);
const GN_PER_TOKEN = BigInt(int(env.GN_PER_TOKEN, 400)); // upper bound of G_n per token (prompt + completion), only to size the escrow check
const MAX_MULT = Number(env.MAX_FEE_MULTIPLIER || 100);
const INDEXER = (env.INDEXER_URL || "https://flopmesh.com").trim();
const RPC_LIST = String(env.RPC_URLS || "wss://testnet.flop.network,wss://flop-testnet-rpc.publicnode.com").split(",").map((x) => x.trim()).filter(Boolean);
const flopToPlanck = (f) => BigInt(Math.round(f * 1e6)) * 10n ** 12n;
const fmtFlop = (p) => (Number(BigInt(p) / 10n ** 12n) / 1e6).toFixed(6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonSafe = (v) => JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x.toString() : x instanceof Uint8Array ? `0x${Buffer.from(x).toString("hex").slice(0, 16)}…` : x));
const short = (s, n = 300) => String(s).replace(/\s+/g, " ").slice(0, n);
function stop(msg, code = 1) { console.error("MULTI STOP: " + msg); process.exit(code); }

// ---- the conversation: a real table, then follow-up questions about it ----
function makeTable(chars) {
  const regions = ["East", "West", "North", "South", "Central"];
  const products = ["widget", "gadget", "sprocket", "cable", "valve", "sensor", "bracket", "gizmo"];
  const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  let csv = "date,region,product,units,unit_price,discount_pct,returns\n";
  let day = 0;
  while (csv.length < chars) {
    const d = new Date(Date.UTC(2026, 0, 1 + (day++ % 330))).toISOString().slice(0, 10);
    csv += `${d},${regions[rnd(0, 4)]},${products[rnd(0, 7)]}-${rnd(1, 9)},${rnd(1, 400)},${(Math.random() * 90 + 5).toFixed(2)},${rnd(0, 25)},${rnd(0, 20)}\n`;
  }
  return csv;
}
const QUESTIONS = [
  "Give an overview: total units and total revenue (units x unit_price x (1 - discount_pct/100)) for each region.",
  "Which product family has the highest revenue and which the lowest? Show the calculation for both.",
  "How do discounts relate to units sold? Compare rows with a discount above and below the median discount.",
  "Which region has the most returns relative to units sold? Rank all regions and explain the gaps.",
  "Find rows whose unit_price looks like an outlier and explain why each one stands out.",
  "Compute revenue by month and describe the trend, naming the best and the worst month.",
  "Which product and region pairs perform best? List the top five with their revenue.",
  "Suggest three pricing changes and estimate the effect of each one using figures from the table.",
  "Write a short risk list for the sales team based on returns and discounts, ordered by severity.",
  "Draft a plan to improve the weakest region, with measurable targets for the next quarter.",
  "Summarise everything we discussed in a table of key figures, then give one final recommendation.",
];
const SYSTEM = "You are a careful data analyst. Answer completely and concretely, using numbers from the table and from your earlier answers.";

async function connectApi() {
  let last = "";
  for (let k = 0; k < 5; k++) {
    const url = RPC_LIST[k % RPC_LIST.length];
    try {
      const provider = new WsProvider(url, 2500, {}, 20000);
      const api = await Promise.race([
        ApiPromise.create({ provider }),
        new Promise((_, rej) => setTimeout(() => rej(new Error("websocket connect timeout")), 60000)),
      ]);
      return api;
    } catch (e) { last = short(e && e.message ? e.message : e, 120); console.log(`connect to ${url} failed: ${last}`); await sleep(5000); }
  }
  stop("the RPC does not answer (" + last + ")");
}

// ---- the model identity LongSession needs as input ----
// The SDK builds it from the chain registry (modelRegistry) for a direct session. Here it is proposed from the miner's own
// info proof (untrusted) and completed from the registry; LongSession re-checks all of it against the chain and the
// miner's signed proof before anything is bought, so a wrong guess fails with nothing paid.
const toBytes = (v) => (v instanceof Uint8Array ? v : typeof v === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(v) ? hexToU8a(v.startsWith("0x") ? v : "0x" + v) : null);

async function identityFromRegistry(api) {
  const registry = api.query.modelRegistry;
  if (!registry) return [];
  const want = MODEL.toLowerCase();
  const tail = want.split("/").pop();
  const out = [];
  for (const [key, raw] of await registry.models.entries()) {
    if (!raw.isSome) continue;
    const e = raw.unwrap();
    const name = String((e.get ? e.get("modelName") : e.modelName) || "");
    if (!(name.toLowerCase() === want || name.split("/").pop().toLowerCase() === tail)) continue;
    if (e.status.toString() !== "Verified") continue;
    const modelHash = key.args[0].toU8a();
    const policies = await registry.allowedDecodePolicies(modelHash);
    if (!policies.isSome) continue;
    const allowed = Array.from(policies.unwrap(), (p) => p.toU8a());
    for (const precision of e.supportedPrecisions) {
      const root = await registry.measuredRoots(modelHash, precision);
      if (!root.isSome) continue;
      for (const decodePolicyHash of allowed) {
        out.push({ requestedSlug: MODEL, registryModel: name, registryVersion: String((e.get ? e.get("version") : e.version) || ""), modelHash, measuredRoot: root.unwrap().toU8a(), decodePolicyHash, precision: Number(precision.index ?? 0), _precisionName: precision.toString() });
      }
    }
  }
  return out;
}

let PROOF_ACCOUNT = null;
async function buildIdentity(api, cc) {
  let mi = {};
  try {
    const req = await cc.requestSessionInfoProof(ENDPOINT);
    const p = (req.proof && req.proof.proof) || req.proof || {};
    console.log("info proof keys: " + Object.keys(p || {}).join(", "));
    if (typeof p.account_id === "string") PROOF_ACCOUNT = p.account_id;
    mi = p.model_identity || p.modelIdentity || {};
    console.log("proof model_identity: " + short(jsonSafe(mi), 600));
  } catch (e) { console.log("info proof request failed: " + short(e && e.message ? e.message : e, 200)); }
  const pick = (...names) => { for (const n of names) if (mi[n] !== undefined && mi[n] !== null) return mi[n]; return undefined; };
  let id = {
    requestedSlug: pick("requested_slug", "requestedSlug") || MODEL,
    registryModel: pick("registry_model", "registryModel"),
    registryVersion: pick("registry_version", "registryVersion"),
    modelHash: toBytes(pick("model_hash", "modelHash")),
    measuredRoot: toBytes(pick("measured_root", "measuredRoot")),
    decodePolicyHash: toBytes(pick("decode_policy_hash", "decodePolicyHash")),
    precision: pick("precision", "precision_code"),
    backendModelName: pick("backend_model_name", "backendModelName", "served_model_name"),
  };
  const missing = ["registryModel", "registryVersion", "modelHash", "measuredRoot", "decodePolicyHash", "precision"].filter((k) => id[k] === undefined || id[k] === null || id[k] === "");
  if (missing.length || typeof id.precision !== "number") {
    console.log("completing the identity from the chain registry (missing in the proof: " + (missing.join(", ") || "numeric precision") + ")");
    const cands = await identityFromRegistry(api);
    const match = cands.filter((c) => !id.modelHash || u8aToHex(c.modelHash) === u8aToHex(id.modelHash));
    console.log(`registry candidates for ${MODEL}: ${cands.length}; matching the miner: ${match.length}`);
    if (match.length !== 1) { for (const c of cands.slice(0, 6)) console.log("  candidate: " + short(jsonSafe({ ...c, modelHash: u8aToHex(c.modelHash), measuredRoot: u8aToHex(c.measuredRoot), decodePolicyHash: u8aToHex(c.decodePolicyHash) }), 300)); return null; }
    const c = match[0];
    id = { ...c, backendModelName: id.backendModelName, requestedSlug: id.requestedSlug };
  }
  if (!id.backendModelName) id.backendModelName = id.registryModel || MODEL;
  delete id._precisionName;
  console.log("identity: " + short(jsonSafe({ ...id, modelHash: u8aToHex(id.modelHash), measuredRoot: u8aToHex(id.measuredRoot), decodePolicyHash: u8aToHex(id.decodePolicyHash) }), 500));
  return id;
}

// The miner's own signed offer (POST /session/offer): its minimum escrow and turn limit. One call; the answer is only read.
function rawOrFlop(v) { const t = String(v).replace(/,/g, "").trim(); return t.includes(".") ? BigInt(Math.round(Number(t) * 1e6)) * 10n ** 12n : BigInt(t); }
async function probeOffer() {
  try {
    const res = await fetch(ENDPOINT + "/session/offer", { method: "POST", headers: { "content-type": "application/json", accept: "application/json", "user-agent": "flop-testnet-agent/1.0" }, body: "{}", signal: AbortSignal.timeout(10000) });
    const text = await res.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    console.log(`offer probe: HTTP ${res.status} ${short(text, 260)}`);
    const o = j && ((j.offer && typeof j.offer === "object" ? j.offer : null) || (Array.isArray(j.data) && j.data[0] && j.data[0].offer) || (j.minEscrow != null ? j : null));
    if (res.status !== 200 || !o || o.minEscrow == null) return null;
    return { minEscrow: rawOrFlop(o.minEscrow), maxTurns: Number(o.maxTurns || 0), maxDuration: Number(o.maxDuration || 0) };
  } catch (e) { console.log("offer probe failed: " + short(e && e.message ? e.message : e, 160)); return null; }
}

async function main() {
  if (!ENDPOINT || !ENDPOINT || !MODEL) stop("ENDPOINT and MODEL are required (the host of a miner that settled for you, and its model)");
  if (!/^https:\/\//.test(ENDPOINT)) stop("ENDPOINT must start with https://");
  const phrase = (env.AGENT_WALLET_SEED || "").trim().split(/\s+/).join(" ");
  if (!phrase) stop("AGENT_WALLET_SEED is not set");
  await cryptoWaitReady();
  if (!mnemonicValidate(phrase)) stop("the secret is not a valid seed phrase");
  const pair = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromMnemonic(phrase);
  console.log("Wallet address:", pair.address);
  console.log(`Mode: ${SEND ? "WILL PAY" : "dry run (nothing is bought)"}; miner ${MINER.slice(0, 8)}... model ${MODEL}; ${TURNS} turns; escrow ceiling ${ESCROW_FLOP} FLOP; max tokens ${MAX_TOKENS}`);

  const cc = sdk.computeChannel;
  if (!cc || !cc.LongSession || !cc.FileSpendJournal) stop("this SDK has no computeChannel.LongSession / FileSpendJournal");
  const Submitter = cc.FlopChainSubmitter || sdk.FlopChainSubmitter;
  if (!Submitter) stop("FlopChainSubmitter is not exported by this SDK; exports with Submitter in the name: " + Object.keys({ ...sdk, ...cc }).filter((n) => /Submitter/i.test(n)).join(", "));

  const api = await connectApi();
  const genesis = api.genesisHash.toHex();
  const free = (await api.query.system.account(pair.address)).data.free.toBigInt();
  console.log(`genesis ${genesis.slice(0, 12)}...; free balance ${fmtFlop(free)} FLOP`);

  const modelIdentity = await buildIdentity(api, cc);
  if (!modelIdentity) { await api.disconnect(); stop("could not build the miner's model identity (see the lines above); nothing was bought"); }

  if (PROOF_ACCOUNT) {
    const fromProof = encodeAddress(hexToU8a(PROOF_ACCOUNT.startsWith("0x") ? PROOF_ACCOUNT : "0x" + PROOF_ACCOUNT), 42);
    if (MINER && MINER !== fromProof) { await api.disconnect(); stop(`MINER ${MINER} is not the account this endpoint proves (${fromProof}); nothing was bought`); }
    MINER = fromProof;
  }
  if (!MINER) { await api.disconnect(); stop("the miner address could not be read from the miner; set MINER"); }
  console.log("miner address: " + MINER);

  // the escrow floor: this miner refuses (HTTP 402) a channel below its own minimum, and the channel is then only refunded after its window
  const offer = await probeOffer();
  let floor = offer ? offer.minEscrow : 0n;
  if (MIN_ESCROW_ENV > 0) floor = floor > flopToPlanck(MIN_ESCROW_ENV) ? floor : flopToPlanck(MIN_ESCROW_ENV);
  if (floor === 0n) { floor = flopToPlanck(1.0); console.log("the miner's minimum escrow is unknown: using 1.0 FLOP"); }
  let ceiling = flopToPlanck(ESCROW_FLOP);
  if (floor > ceiling) { ceiling = (floor * 105n) / 100n; console.log(`the miner's minimum ${fmtFlop(floor)} FLOP is above ESCROW_FLOP: ceiling raised to ${fmtFlop(ceiling)} FLOP`); }
  console.log(`escrow floor ${fmtFlop(floor)} FLOP, ceiling ${fmtFlop(ceiling)} FLOP` + (offer ? `; its offer allows ${offer.maxTurns} turns` : ""));
  if (offer && offer.maxTurns > 0 && offer.maxTurns < TURNS) console.log(`warning: the offer allows only ${offer.maxTurns} turns, fewer than ${TURNS}: the session would have to open another channel`);

  const dir = ".flop-journal";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const journal = new cc.FileSpendJournal(dir, genesis, pair.address);
  const submitter = new Submitter(api, pair, true); // third argument: wait for finality, which LongSession requires of a spending submitter
  const ac = new AbortController();

  const cfg = {
    api, submitter, journal,
    miner: MINER, endpoint: ENDPOINT, modelIdentity,
    windowSeconds: WINDOW_SEC, maxLockSeconds: LOCK_SEC,
    maxChannelPlanck: ceiling,
    minChannelPlanck: floor,
    topUpPlanck: "required",
    budgetPlanck: ceiling * 2n, // one channel, and at most one rollover
    maxFeeMultiplierRaw: BigInt(Math.round(MAX_MULT * 1000)) * 10n ** 15n,
    maxTurns: Math.max(TURNS + 1, 2),
    worstCaseTurnGn: (envelope) => {
      const chars = jsonSafe(envelope.messages || []).length;
      const tokens = BigInt(Math.ceil(chars / 3)) + BigInt(envelope.max_tokens || MAX_TOKENS);
      return tokens * GN_PER_TOKEN;
    },
    turnTimeoutSeconds: TURN_TIMEOUT_SEC,
    indexerUrl: INDEXER,
    turnSignal: ac.signal,
    beforeSpend: async (kind) => { console.log(`about to spend (${kind})`); },
  };

  let session;
  try { session = await cc.LongSession.open(cfg); }
  catch (e) { await api.disconnect(); stop("LongSession.open failed (nothing was bought): " + short(e && e.stack ? e.stack : e, 700)); }
  console.log("LongSession opened (the miner and model were verified; nothing is bought until a turn needs it)");

  const seenChannels = new Set();
  const noteChannel = (id) => { if (id && !seenChannels.has(String(id))) { seenChannels.add(String(id)); console.log(`CHANNEL: ${id}`); } };
  const printReport = (label, r) => {
    if (!r) return;
    console.log(`${label}: debited ${fmtFlop(r.debited || 0n)} FLOP; unresolved ${(r.unresolved || []).length}; channels ${(r.channels || []).length}`);
    for (const c of r.channels || []) {
      noteChannel(c.channel || c.channelId || c.id);
      const safe = Object.fromEntries(Object.entries(c).filter(([k]) => !/seed|secret|key|mnemonic/i.test(k))); // private session material is never printed
      console.log("  " + short(jsonSafe(safe), 300));
    }
  };

  // what an earlier run left in the journal
  try { printReport("journal on start", await session.recover()); } catch (e) { console.log("recover on start failed: " + short(e && e.message ? e.message : e, 200)); }

  const table = makeTable(TABLE_CHARS);
  const messages = [{ role: "system", content: SYSTEM }];
  const makeEnvelope = (userText) => ({ version: "flop.chat-turn.v2", model: MODEL, messages: [...messages, { role: "user", content: userText }], max_tokens: MAX_TOKENS });
  const firstUser = `Here is a sales table in CSV form.\n${table}\nQuestion 1: ${QUESTIONS[0]}`;

  if (!SEND) {
    try {
      const env1 = makeEnvelope(firstUser);
      if (typeof cc.validateChatTurnEnvelope === "function") cc.validateChatTurnEnvelope(env1);
      const q = await session.previewTurn(env1);
      console.log("DRY RUN quote for the first turn: " + (q ? `${q.method}, escrow ${fmtFlop(q.amount)} FLOP` : "nothing to buy right now (an open channel can serve it)"));
    } catch (e) { console.log("DRY RUN quote failed: " + short(e && e.message ? e.message : e, 400)); }
    try { await session.close(); } catch {}
    await api.disconnect();
    console.log("MULTI OK dry run finished; nothing was bought");
    return;
  }

  let sumGn = 0n, done = 0;
  const t0 = Date.now();
  const stamp = String(Date.now());
  let streamed = "";
  try {
    for (let i = 0; i < TURNS; i++) {
      const userText = i === 0 ? firstUser : `Question ${i + 1}: ${QUESTIONS[i % QUESTIONS.length]}`;
      const envelope = makeEnvelope(userText);
      streamed = "";
      const res = await Promise.race([
        session.turn(envelope, {
          requestId: `multi-${stamp}-${i}`,
          onText: (t) => { t = String(t); streamed = t.startsWith(streamed) ? t : streamed + t; },
        }),
        new Promise((_, rej) => setTimeout(() => { ac.abort(); rej(new Error(`turn ${i + 1} took longer than ${TURN_TIMEOUT_SEC * 2}s`)); }, TURN_TIMEOUT_SEC * 2000)),
      ]);
      noteChannel(res.channelId);
      const rc = res.receipt || {};
      if (i === 0) console.log("receipt keys: " + Object.keys(rc).join(", "));
      const gnKey = Object.keys(rc).find((k) => /^g_?n$/i.test(k));
      const gn = gnKey && typeof rc[gnKey] === "bigint" ? rc[gnKey] : 0n;
      sumGn += gn;
      done++;
      console.log(`turn ${i + 1}/${TURNS} verified [+${Math.round((Date.now() - t0) / 1000)}s]: G_n ${gn}, total ${sumGn}, reply ${streamed.length} characters, context ${jsonSafe(envelope.messages).length} characters`);
      if (!streamed.trim()) { console.log("no reply text was streamed; the conversation cannot continue (receipt keys above)"); break; }
      messages.push({ role: "user", content: userText }, { role: "assistant", content: streamed });
    }
  } catch (e) {
    console.log("turn failed: " + short(e && e.stack ? e.stack : e, 600));
  }

  let report = null;
  try {
    report = await Promise.race([session.close(), new Promise((_, rej) => setTimeout(() => rej(new Error("close took longer than 300s")), 300000))]);
  } catch (e) { console.log("close failed: " + short(e && e.message ? e.message : e, 300)); }
  printReport("journal after close", report);
  try { await api.disconnect(); } catch {}
  const voucher = Number(sumGn) * 2e-8;
  console.log(`${done > 0 ? "MULTI OK" : "MULTI STOP:"} ${done} of ${TURNS} turns verified; total G_n ${sumGn}; voucher about ${voucher.toFixed(4)}; ${Math.round((Date.now() - t0) / 1000)}s`);
}

main().then(() => process.exit(0)).catch((e) => stop(short(e && e.stack ? e.stack : e, 800)));
