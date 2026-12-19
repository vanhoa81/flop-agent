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
main().catch((e) => { console.error("PROBE failed:", e && e.message ? e.message : e); process.exit(0); });
