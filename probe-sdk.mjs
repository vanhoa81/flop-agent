// Probe: reads the INSTALLED @flop-labs/sdk and prints what is needed to write multi-turn sessions
// (exports, class methods, parameter lists, option types, and where "durable" is decided).
// No wallet, no seed, no chain connection, no FLOP: it only reads the package files in node_modules.
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = [];
const log = (s = "") => { out.push(String(s)); console.log(String(s)); };
const root = join(process.cwd(), "node_modules", "@flop-labs", "sdk");

function walk(dir, depth = 0, acc = []) {
  if (depth > 4 || !existsSync(dir)) return acc;
  for (const n of readdirSync(dir)) {
    if (n === "node_modules") continue;
    const p = join(dir, n);
    let st; try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, depth + 1, acc); else acc.push(p);
  }
  return acc;
}
const short = (s, n) => String(s).replace(/\s+/g, " ").slice(0, n);

async function main() {
  if (!existsSync(join(root, "package.json"))) { log("PROBE: @flop-labs/sdk is not installed here"); return; }
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  log(`## SDK ${pkg.name} ${pkg.version}`);
  log(`main: ${pkg.main || "-"}  types: ${pkg.types || "-"}  exports: ${pkg.exports ? Object.keys(pkg.exports).join(", ") : "-"}`);

  const files = walk(root).map((p) => p.slice(root.length + 1));
  const src = files.filter((f) => /\.(m?js|cjs)$/.test(f) && !/\.map$/.test(f));
  const dts = files.filter((f) => /\.d\.ts$/.test(f));
  log(`files: ${files.length} (js ${src.length}, d.ts ${dts.length})`);
  log("compute-channel files: " + files.filter((f) => /compute-channel/.test(f)).join(", "));

  // 1) the exports
  let sdk = null;
  try { sdk = await import("@flop-labs/sdk"); } catch (e) { log("import failed: " + short(e && e.message, 200)); }
  if (sdk) {
    const names = Object.keys(sdk).sort();
    log("");
    log(`## exports (${names.length})`);
    log(names.join(", "));
    const interesting = ["FlopClient", "ChannelSession", "LongSession", "runDirectSession", "listDirectSessionOffers", "openInferenceSession", "prepareInferenceSession", "buyInferenceSession", "computeChannel"];
    for (const n of interesting) {
      const v = sdk[n];
      if (v === undefined) { log(`- ${n}: not exported`); continue; }
      if (typeof v === "function") {
        const isClass = /^class\s/.test(Function.prototype.toString.call(v));
        const statics = Object.getOwnPropertyNames(v).filter((k) => typeof v[k] === "function");
        const protos = v.prototype ? Object.getOwnPropertyNames(v.prototype).filter((k) => k !== "constructor") : [];
        log(`- ${n}: ${isClass ? "class" : "function"}; statics: ${statics.join(", ") || "-"}; methods: ${protos.join(", ") || "-"}`);
        log(`    head: ${short(Function.prototype.toString.call(v), 260)}`);
        for (const k of statics.filter((x) => !["length", "name", "prototype"].includes(x))) log(`    static ${k}: ${short(v[k], 220)}`);
        for (const k of protos.slice(0, 30)) { try { log(`    .${k}: ${short(v.prototype[k], 200)}`); } catch {} }
      } else if (typeof v === "object") {
        log(`- ${n}: object with ${Object.keys(v).slice(0, 40).join(", ")}`);
      } else log(`- ${n}: ${typeof v}`);
    }
    // methods of a FlopClient instance are on its prototype; print the ones about sessions
    if (typeof sdk.FlopClient === "function") {
      const names2 = Object.getOwnPropertyNames(sdk.FlopClient.prototype).filter((k) => /session|channel|turn|offer|inference/i.test(k));
      log("FlopClient methods about sessions: " + names2.join(", "));
    }
  }

  // 2) type declarations: first lines of the interesting declarations
  log("");
  log("## type declarations");
  const targets = ["openInferenceSession", "prepareInferenceSession", "buyInferenceSession", "class ChannelSession", "class LongSession", "DirectSessionOptions", "runDirectSession", "LongSessionBuyOptions", "buy("];
  const dtext = dts.map((f) => [f, readFileSync(join(root, f), "utf8")]);
  let printed = 0;
  for (const t of targets) {
    for (const [f, text] of dtext) {
      const i = text.indexOf(t);
      if (i < 0) continue;
      const lines = text.slice(i).split("\n").slice(0, 28);
      log(`--- ${t} in ${f}`);
      for (const l of lines) log("  " + l.slice(0, 200));
      printed += lines.length;
      break;
    }
    if (printed > 400) break;
  }

  // 3) where "durable" and "maxTurns" are decided in the sources
  log("");
  log("## 'durable' in the sources");
  let shown = 0;
  for (const f of src) {
    const lines = readFileSync(join(root, f), "utf8").split("\n");
    lines.forEach((l, i) => {
      if (shown < 60 && /durable/i.test(l)) {
        log(`--- ${f}:${i + 1}`);
        for (let k = Math.max(0, i - 3); k <= Math.min(lines.length - 1, i + 3); k++) log("  " + lines[k].slice(0, 200));
        shown += 7;
      }
    });
  }
  if (!shown) log("(none)");

  log("");
  log("## 'maxTurns' / 'turn(' in compute-channel sources (first 60 lines)");
  let n2 = 0;
  for (const f of src.filter((x) => /compute-channel/.test(x))) {
    const lines = readFileSync(join(root, f), "utf8").split("\n");
    lines.forEach((l, i) => { if (n2 < 60 && /maxTurns|\.turn\(|async turn|reattestEvery/.test(l)) { log(`${f}:${i + 1}: ${l.trim().slice(0, 180)}`); n2++; } });
  }
  writeFileSync("probe.md", out.join("\n"));
}
// Round 2: the exact multi-turn API (LongSession / ChannelSession / agent driver) and where "durable" is decided.
async function main2() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  log(`## ROUND 2: SDK ${pkg.version}`);
  const sdk = await import("@flop-labs/sdk");
  const cc = sdk.computeChannel || {};
  const names = Object.keys(cc).filter((n) => /Session|Long|Journal|Turn|Envelope|Offer|Driver|Budget|Allowance|Chat|Estimate|Store/i.test(n)).sort();
  log(`computeChannel names (${names.length}): ` + names.join(", "));
  for (const n of ["LongSession", "ChannelSession", "AgentSessionClient"]) {
    const v = cc[n];
    if (typeof v !== "function") { log(`- ${n}: not in computeChannel`); continue; }
    const statics = Object.getOwnPropertyNames(v).filter((k) => typeof v[k] === "function" && !["length", "name", "prototype"].includes(k));
    const protos = Object.getOwnPropertyNames(v.prototype || {}).filter((k) => k !== "constructor");
    log(`- ${n}: statics: ${statics.join(", ") || "-"}; methods: ${protos.join(", ") || "-"}`);
  }
  const show = (rel, maxLines) => {
    const p = join(root, rel);
    if (!existsSync(p)) { log(`--- ${rel}: missing`); return; }
    const lines = readFileSync(p, "utf8").split("\n").filter((l) => !/^\s*\/\/# sourceMappingURL/.test(l));
    log(`--- ${rel} (${lines.length} lines${lines.length > maxLines ? `, first ${maxLines}` : ""})`);
    lines.slice(0, maxLines).forEach((l) => log(l.slice(0, 170)));
  };
  show("dist/compute-channel/long-session.d.ts", 420);
  show("dist/compute-channel/direct-session.d.ts", 260);
  show("dist/compute-channel/session.d.ts", 200);
  show("dist/compute-channel/agent-client.d.ts", 160);
  show("dist/compute-channel/agent-driver.d.ts", 120);
  show("dist/compute-channel/spend-journal.d.ts", 90);
  // the driver loop: a working example of several prompts in one channel
  const drv = join(root, "dist/compute-channel/agent-driver.js");
  if (existsSync(drv)) {
    const lines = readFileSync(drv, "utf8").split("\n");
    log("--- agent-driver.js lines 100-200");
    lines.slice(99, 200).forEach((l, i) => log(`${100 + i}: ${l.slice(0, 170)}`));
  }
  // where durable / onPrepared are decided
  log("--- 'durable' and 'onPrepared' in compute-channel and client sources");
  let shown = 0;
  for (const f of walk(join(root, "dist")).map((p) => p.slice(root.length + 1)).filter((f) => /(compute-channel\/|dist\/client)[^/]*\.js$/.test(f) && !/a2a/.test(f))) {
    const lines = readFileSync(join(root, f), "utf8").split("\n");
    lines.forEach((l, i) => {
      if (shown < 140 && /durable|onPrepared/i.test(l)) {
        log(`${f}:${i + 1}: ${l.trim().slice(0, 200)}`);
        shown++;
      }
    });
  }
  writeFileSync("probe.md", out.join("\n"));
}

// Round 3: how the SDK builds the model identity, and a real LongSession.open example from inside the package.
async function main3() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  log(`## ROUND 3: SDK ${pkg.version}`);
  log(`bin: ${JSON.stringify(pkg.bin || null)}; scripts: ${Object.keys(pkg.scripts || {}).join(", ") || "-"}`);
  const all = walk(root).map((p) => p.slice(root.length + 1));
  log("cli-like files: " + all.filter((f) => /(^|\/)(cli|bin)[\/.-]/i.test(f) && /\.(m?js|cjs|ts)$/.test(f)).slice(0, 40).join(", "));
  const jsFiles = all.filter((f) => /\.(m?js)$/.test(f) && !/a2a|react|browser|ton|\.map$/.test(f));
  const dtsFiles = all.filter((f) => /\.d\.ts$/.test(f));
  const ctx = (files, re, before, after, maxLines, title) => {
    log(`--- ${title}`);
    let n = 0;
    for (const f of files) {
      const lines = readFileSync(join(root, f), "utf8").split("\n");
      for (let i = 0; i < lines.length && n < maxLines; i++) {
        if (!re.test(lines[i])) continue;
        log(`# ${f}:${i + 1}`);
        for (let k = Math.max(0, i - before); k <= Math.min(lines.length - 1, i + after); k++) { log(`${k + 1}: ${lines[k].slice(0, 170)}`); n++; }
        i += after;
      }
      if (n >= maxLines) break;
    }
    if (!n) log("(none)");
  };
  ctx(dtsFiles, /interface VerifiedModelIdentity|type VerifiedModelIdentity/, 2, 30, 60, "VerifiedModelIdentity");
  ctx(dtsFiles.filter((f) => /transport-http|peer-info|session-info/.test(f)), /fetchMinerSessionInfo|fetchProvenSessionInfo|requestSessionInfoProof|verifyProvenSessionInfo|fetchSessionInfoEvidence|interface MinerSessionInfo/, 6, 14, 150, "session info functions and MinerSessionInfo");
  ctx(jsFiles, /LongSession\.open\(/, 40, 30, 200, "LongSession.open usages inside the SDK");
  ctx(jsFiles.filter((f) => /direct-session-chain/.test(f)), /resolveIdentity/, 3, 40, 130, "resolveIdentity (how a direct session builds the identity)");
  ctx(dtsFiles.filter((f) => /long-session-chain/.test(f)), /createLongSessionRuntime/, 6, 14, 40, "createLongSessionRuntime");
  ctx(jsFiles.filter((f) => /direct-session-chain|long-session-chain/.test(f)), /modelIdentity|registeredModel|loadVerifiedModel|readQualification/, 1, 4, 100, "where the identity is read from the chain");
  writeFileSync("probe.md", out.join("\n"));
}

// Round 4: the submitter LongSession needs ("the submitter must wait for finality").
async function main4() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  log(`## ROUND 4: SDK ${pkg.version}`);
  const sdk = await import("@flop-labs/sdk");
  const cc = sdk.computeChannel || {};
  log("names with Submitter/Finality in computeChannel: " + Object.keys(cc).filter((n) => /Submitter|Finality|Spending/i.test(n)).join(", "));
  log("names with Submitter/Finality at top level: " + Object.keys(sdk).filter((n) => /Submitter|Finality|Spending/i.test(n)).join(", "));
  const show = (rel, from, to) => {
    const p = join(root, rel);
    if (!existsSync(p)) { log(`--- ${rel}: missing`); return; }
    const lines = readFileSync(p, "utf8").split("\n");
    log(`--- ${rel} lines ${from}-${Math.min(to, lines.length)} of ${lines.length}`);
    lines.slice(from - 1, to).forEach((l, i) => log(`${from + i}: ${l.slice(0, 170)}`));
  };
  show("dist/compute-channel/flop-submitter.d.ts", 1, 140);
  show("dist/compute-channel/flop-submitter.js", 1, 170);
  show("dist/compute-channel/long-session.js", 190, 215);
  log("--- 'finality' / 'waitFor' in flop-submitter.js and long-session.js");
  for (const rel of ["dist/compute-channel/flop-submitter.js", "dist/compute-channel/long-session.js", "dist/client.js"]) {
    const p = join(root, rel);
    if (!existsSync(p)) continue;
    readFileSync(p, "utf8").split("\n").forEach((l, i) => { if (/waitsFor|waitFor|finality|Finality|finalized/.test(l) && /submitter|Submitter|waits/i.test(l)) log(`${rel}:${i + 1}: ${l.trim().slice(0, 170)}`); });
  }
  writeFileSync("probe.md", out.join("\n"));
}

// Round 5: how LongSession closes a channel (settlement), when it rolls over, and what the lifetime budget counts.
async function main5() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  log(`## ROUND 5: SDK ${pkg.version}`);
  const p = join(root, "dist/compute-channel/long-session.js");
  const lines = readFileSync(p, "utf8").split("\n");
  const method = (name, max) => {
    const i = lines.findIndex((l) => new RegExp("^    (async )?" + name + "\\(").test(l));
    if (i < 0) { log(`--- ${name}: not found`); return; }
    log(`--- ${name} (long-session.js line ${i + 1})`);
    let n = 0;
    for (let k = i; k < lines.length && n < max; k++, n++) {
      if (k > i && /^    (async )?[A-Za-z_]+\(.*\) \{\s*$/.test(lines[k])) break; // the next method
      log(`${k + 1}: ${lines[k].slice(0, 170)}`);
    }
  };
  for (const [name, max] of [["retire", 120], ["closedAtFinality", 50], ["close", 40], ["servable", 70], ["settleAllowed", 45], ["assertOpeningBudget", 30], ["remainingBudget", 25], ["buy", 60]]) method(name, max);
  log("--- lines mentioning handoff / pauses / budget constants");
  lines.forEach((l, i) => { if (/handoffWaitSeconds|pauses|budgetPlanck|budgetDebit|\.debited/.test(l)) log(`${i + 1}: ${l.trim().slice(0, 170)}`); });
  const chain = join(root, "dist/compute-channel/long-session-chain.js");
  if (existsSync(chain)) {
    const cl = readFileSync(chain, "utf8").split("\n");
    const i = cl.findIndex((l) => /closeCooperative/.test(l));
    log(`--- long-session-chain.js closeCooperative (line ${i + 1})`);
    if (i >= 0) cl.slice(i, i + 40).forEach((l, k) => log(`${i + 1 + k}: ${l.slice(0, 170)}`));
  }
  writeFileSync("probe.md", out.join("\n"));
}

(process.env.ROUND === "5" ? main5() : process.env.ROUND === "4" ? main4() : process.env.ROUND === "3" ? main3() : process.env.ROUND === "2" ? main2() : main()).catch((e) => { console.error("PROBE failed:", e && e.message ? e.message : e); process.exit(0); });
