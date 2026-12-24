import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

const BLEED = fileURLToPath(new URL("../bleed", import.meta.url));

type Expect = "json" | "error" | "human" | "no-hang" | "no-trap" | "dashdash";

type Act =
  | {
      op: "writes";
      variant: string;
      expect: Expect;
      expectedAlert?: number;
      humanCheck?: "small" | "huge";
    }
  | {
      op: "scan";
      variant: string;
      expect: Expect;
      expectedTop?: number;
      expectedFiles?: number;
      expectedBytes?: number;
      expectedRoot?: "fixture" | "file";
    }
  | { op: "burst"; variant: "writes-burst" };

interface App {
  tmp: string;
  home: string;
  fixtureDir: string;
  filePath: string;
  fileSize: number;
  missingPath: string;
  burstPath: string;
}

interface JsonSummary {
  parseOk: boolean;
  parseError: string;
  jsonClean: boolean;
  nonFinite: string[];
  alertCount: number;
  alertGroups: number;
  totalBps: number;
  sumGroupBps: number;
  totalSession: number;
  sumGroupSession: number;
  procMismatch: number;
  groupBpsMismatch: number;
  groupsSorted: boolean;
  procsSorted: boolean;
  sampleIntervalMs: number;
  alertGbPerDay: number;
  groupCount: number;
  selfFound: boolean;
  selfSession: number;
}

interface ScanSummaryCheck {
  parseOk: boolean;
  parseError: string;
  jsonClean: boolean;
  nonFinite: string[];
  rootPath: string;
  totalBytes: number;
  totalFiles: number;
  totalDirs: number;
  topCount: number;
  topSorted: boolean;
  categoryBytesSum: number;
  topBytes: number[];
}

interface DbInfo {
  exists: boolean;
  integrityOk: boolean;
  size: number;
  rowCount: number;
  sumBytes: number;
  error: string;
}

interface Reply {
  variant: string;
  op: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  elapsedMs: number;
  stdoutLen: number;
  stdoutPreview: string;
  stderr: string;
  json?: JsonSummary;
  scan?: ScanSummaryCheck;
  thresholdLine?: string;
  alertCountLine?: string;
  db?: DbInfo;
  unexpectedHomeFiles?: string[];
}

interface RawRun extends Reply {
  rawStdout: string;
}

interface Snap {
  dbExists: boolean;
  dbIntegrityOk: boolean;
  dbSize: number;
  unexpectedHomeFiles: string[];
}

function toReply(run: RawRun): Reply {
  const { rawStdout, ...reply } = run;
  return reply;
}

function walkFiles(root: string, out: string[]): void {
  if (!fs.existsSync(root)) return;
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, ent.name);
    if (ent.isDirectory()) walkFiles(p, out);
    else if (ent.isFile()) out.push(p);
  }
}

function inspectDb(dbPath: string): DbInfo {
  const info: DbInfo = {
    exists: false,
    integrityOk: true,
    size: 0,
    rowCount: 0,
    sumBytes: 0,
    error: "",
  };
  if (!fs.existsSync(dbPath)) return info;
  info.exists = true;
  try {
    info.size = fs.statSync(dbPath).size;
    const db = new Database(dbPath, { readonly: true });
    try {
      const integrity = db.query("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
      const first = integrity[0];
      info.integrityOk = !!first && Object.values(first)[0] === "ok";
      const rows = db
        .query("SELECT COUNT(*) AS n, COALESCE(SUM(bytes_written), 0) AS total FROM daily_app_writes")
        .all() as Array<{ n: number; total: number }>;
      if (rows[0]) {
        info.rowCount = Number(rows[0].n);
        info.sumBytes = Number(rows[0].total);
      }
    } finally {
      db.close();
    }
  } catch (e) {
    info.integrityOk = false;
    info.error = String(e);
  }
  return info;
}

function nonFiniteNumbers(value: unknown, pathStr: string, out: string[]): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) out.push(pathStr || "<root>");
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => nonFiniteNumbers(v, `${pathStr}[${i}]`, out));
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      nonFiniteNumbers(v, pathStr ? `${pathStr}.${k}` : k, out);
    }
  }
}

function groupOrderOk(a: any, b: any): boolean {
  if (a.bytes_per_sec !== b.bytes_per_sec) return a.bytes_per_sec > b.bytes_per_sec;
  if (a.session_written_bytes !== b.session_written_bytes) {
    return a.session_written_bytes > b.session_written_bytes;
  }
  if (a.total_written_bytes !== b.total_written_bytes) {
    return a.total_written_bytes > b.total_written_bytes;
  }
  return String(a.group_name) <= String(b.group_name);
}

function procOrderOk(a: any, b: any): boolean {
  if (a.bytes_per_sec !== b.bytes_per_sec) return a.bytes_per_sec > b.bytes_per_sec;
  if (a.total_written_bytes !== b.total_written_bytes) {
    return a.total_written_bytes > b.total_written_bytes;
  }
  return Number(a.pid) <= Number(b.pid);
}

function summarizeWrites(raw: string): JsonSummary {
  const out: JsonSummary = {
    parseOk: false,
    parseError: "",
    jsonClean: false,
    nonFinite: [],
    alertCount: 0,
    alertGroups: 0,
    totalBps: 0,
    sumGroupBps: 0,
    totalSession: 0,
    sumGroupSession: 0,
    procMismatch: 0,
    groupBpsMismatch: 0,
    groupsSorted: true,
    procsSorted: true,
    sampleIntervalMs: -1,
    alertGbPerDay: NaN,
    groupCount: 0,
    selfFound: false,
    selfSession: 0,
  };
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
    out.parseOk = true;
  } catch (e) {
    out.parseError = String(e);
    return out;
  }
  const trimmed = raw.trim();
  out.jsonClean = out.parseOk && trimmed.startsWith("{") && trimmed.endsWith("}");
  nonFiniteNumbers(parsed, "", out.nonFinite);
  const groups: any[] = Array.isArray(parsed.groups) ? parsed.groups : [];
  out.alertCount = Number(parsed.alert_count);
  out.alertGroups = groups.filter((g) => g && g.exceeds_alert === true).length;
  out.totalBps = Number(parsed.total_bytes_per_sec);
  out.totalSession = Number(parsed.total_session_written_bytes);
  out.sampleIntervalMs = Number(parsed.sample_interval_ms);
  out.alertGbPerDay = Number(parsed.alert_gb_per_day);
  out.groupCount = groups.length;
  for (const g of groups) {
    const procs: any[] = Array.isArray(g.procs) ? g.procs : [];
    out.sumGroupBps += Number(g.bytes_per_sec);
    out.sumGroupSession += Number(g.session_written_bytes);
    if (Number(g.proc_count) !== procs.length) out.procMismatch += 1;
    const procBpsSum = procs.reduce((s, p) => s + Number(p.bytes_per_sec), 0);
    if (procBpsSum !== Number(g.bytes_per_sec)) out.groupBpsMismatch += 1;
    for (let i = 0; i + 1 < procs.length; i++) {
      if (!procOrderOk(procs[i], procs[i + 1])) out.procsSorted = false;
      if (Number(procs[i].pid) === process.pid) {
        out.selfFound = true;
        out.selfSession = Number(procs[i].session_written_bytes);
      }
    }
    if (procs.length === 1 && Number(procs[0].pid) === process.pid) {
      out.selfFound = true;
      out.selfSession = Number(procs[0].session_written_bytes);
    }
  }
  for (let i = 0; i + 1 < groups.length; i++) {
    if (!groupOrderOk(groups[i], groups[i + 1])) out.groupsSorted = false;
  }
  return out;
}

function summarizeScan(raw: string): ScanSummaryCheck {
  const out: ScanSummaryCheck = {
    parseOk: false,
    parseError: "",
    jsonClean: false,
    nonFinite: [],
    rootPath: "",
    totalBytes: -1,
    totalFiles: -1,
    totalDirs: -1,
    topCount: -1,
    topSorted: true,
    categoryBytesSum: 0,
    topBytes: [],
  };
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
    out.parseOk = true;
  } catch (e) {
    out.parseError = String(e);
    return out;
  }
  const trimmed = raw.trim();
  out.jsonClean = out.parseOk && trimmed.startsWith("{") && trimmed.endsWith("}");
  nonFiniteNumbers(parsed, "", out.nonFinite);
  out.rootPath = String(parsed.root_path);
  out.totalBytes = Number(parsed.total_bytes);
  out.totalFiles = Number(parsed.total_files);
  out.totalDirs = Number(parsed.total_dirs);
  const cats: any[] = Array.isArray(parsed.categories) ? parsed.categories : [];
  out.categoryBytesSum = cats.reduce((s, c) => s + Number(c.bytes), 0);
  const top: any[] = Array.isArray(parsed.top_items) ? parsed.top_items : [];
  out.topCount = top.length;
  out.topBytes = top.map((t) => Number(t.bytes));
  for (let i = 0; i + 1 < top.length; i++) {
    const a = top[i];
    const b = top[i + 1];
    if (Number(a.bytes) < Number(b.bytes)) out.topSorted = false;
    if (Number(a.bytes) === Number(b.bytes) && String(a.path) > String(b.path)) out.topSorted = false;
  }
  return out;
}

function runBleed(app: App, args: string[], timeoutMs: number): Promise<RawRun> {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(BLEED, args, {
      cwd: app.tmp,
      env: { ...process.env, HOME: app.home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const finish = (exitCode: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const reply: RawRun = {
        variant: "",
        op: "",
        exitCode,
        signal,
        timedOut,
        elapsedMs: Date.now() - started,
        stdoutLen: stdout.length,
        stdoutPreview: stdout.slice(0, 120),
        stderr: stderr.trim().slice(0, 400),
        rawStdout: stdout,
      };
      resolve(reply);
    };
    child.on("error", (e) => {
      stderr += String(e);
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

function writesArgs(app: App, variant: string): string[] {
  switch (variant) {
    case "writes-default-json":
      return ["writes", "--once", "--json"];
    case "writes-alert-small-json":
      return ["writes", "--once", "--json", "--alert-gb", "0.0001"];
    case "writes-alert-zero":
      return ["writes", "--once", "--json", "--alert-gb", "0"];
    case "writes-alert-neg":
      return ["writes", "--once", "--json", "--alert-gb", "-1"];
    case "writes-alert-nan":
      return ["writes", "--once", "--json", "--alert-gb", "NaN"];
    case "writes-alert-abc":
      return ["writes", "--once", "--json", "--alert-gb", "abc"];
    case "writes-interval-zero":
      return ["writes", "--once", "--json", "--interval", "0"];
    case "writes-interval-neg":
      return ["writes", "--once", "--json", "--interval", "-5"];
    case "writes-interval-hang":
      return ["writes", "--once", "--json", "--interval", "999999"];
    case "writes-interval-i64max":
      return ["writes", "--once", "--json", "--interval", "9223372036854775807"];
    case "writes-interval-u64max":
      return ["writes", "--once", "--json", "--interval", "18446744073709551615"];
    case "writes-duplicate-flags":
      return ["writes", "--once", "--json", "--json", "--once"];
    case "writes-human-small-alert":
      return ["writes", "--once", "--alert-gb", "0.0001"];
    case "writes-human-huge-alert":
      return ["writes", "--once", "--alert-gb", "1e20"];
    default:
      throw new Error(`unknown writes variant ${variant}`);
  }
}

function scanArgs(app: App, variant: string): string[] {
  switch (variant) {
    case "scan-missing-dir":
      return ["scan", app.missingPath];
    case "scan-file-as-dir":
      return ["scan", app.filePath, "--json"];
    case "scan-top-zero":
      return ["scan", app.fixtureDir, "--top", "0", "--json"];
    case "scan-top-neg":
      return ["scan", app.fixtureDir, "--top", "-1"];
    case "scan-top-abc":
      return ["scan", app.fixtureDir, "--top", "abc"];
    case "scan-unknown-flag":
      return ["scan", app.fixtureDir, "--bogus"];
    case "scan-dashdash":
      return ["scan", "--", app.fixtureDir];
    case "scan-dup-flags":
      return ["scan", app.fixtureDir, "--json", "--json", "--top", "1", "--top", "2"];
    case "scan-top-huge":
      return ["scan", app.fixtureDir, "--top", "18446744073709551615", "--json"];
    case "scan-json-basic":
      return ["scan", app.fixtureDir, "--json"];
    default:
      throw new Error(`unknown scan variant ${variant}`);
  }
}

const bleedHost = host<App, Act, Reply, Snap>({
  open(): App {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bleed-tear-"));
    const home = path.join(tmp, "home");
    const fixtureDir = path.join(tmp, "fixture");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "small.txt"), Buffer.alloc(1000, 1));
    fs.writeFileSync(path.join(fixtureDir, "medium.bin"), Buffer.alloc(2000, 2));
    fs.writeFileSync(path.join(fixtureDir, "large.dat"), Buffer.alloc(3000, 3));
    const filePath = path.join(fixtureDir, "small.txt");
    return {
      tmp,
      home,
      fixtureDir,
      filePath,
      fileSize: 1000,
      missingPath: path.join(tmp, "does-not-exist"),
      burstPath: path.join(tmp, "burst.bin"),
    };
  },

  async act(app, action): Promise<Reply> {
    if (action.op === "burst") {
      const pending = runBleed(app, ["writes", "--once", "--json"], 4000);
      const started = Date.now();
      const fd = fs.openSync(app.burstPath, "w");
      const chunk = Buffer.alloc(128 * 1024, 7);
      let written = 0;
      try {
        while (Date.now() - started < 420) {
          fs.writeSync(fd, chunk);
          written += chunk.length;
          if (written % (2 * 1024 * 1024) < chunk.length) fs.fsyncSync(fd);
          await new Promise((r) => setTimeout(r, 10));
        }
      } finally {
        fs.closeSync(fd);
      }
      const run = await pending;
      const reply = toReply(run);
      reply.op = "burst";
      reply.variant = action.variant;
      if (reply.exitCode === 0 && !reply.timedOut) {
        reply.json = summarizeWrites(run.rawStdout);
      }
      reply.db = inspectDb(path.join(app.home, ".local", "share", "bleed", "history.db"));
      return reply;
    }
    const variant = action.variant;
    const args = action.op === "writes" ? writesArgs(app, variant) : scanArgs(app, variant);
    const timeoutMs =
      variant === "writes-interval-hang"
        ? 1000
        : variant === "writes-interval-i64max"
          ? 1500
          : 3000;
    const run = await runBleed(app, args, timeoutMs);
    const reply = toReply(run);
    reply.op = action.op;
    reply.variant = variant;
    if (run.exitCode === 0 && !run.timedOut) {
      if ((action.op === "writes" && action.expect === "json") || variant === "writes-interval-u64max") {
        reply.json = summarizeWrites(run.rawStdout);
      } else if (action.op === "scan" && action.expect === "json") {
        reply.scan = summarizeScan(run.rawStdout);
      } else if (action.op === "writes" && action.expect === "human") {
        const threshold = /^Alert threshold:.*$/m.exec(run.rawStdout);
        reply.thresholdLine = threshold ? threshold[0] : "";
        const alerts = /^Apps above threshold:.*$/m.exec(run.rawStdout);
        reply.alertCountLine = alerts ? alerts[0] : "";
      }
    }
    return reply;
  },
  observe(app): Snap {
    const dbPath = path.join(app.home, ".local", "share", "bleed", "history.db");
    const db = inspectDb(dbPath);
    const files: string[] = [];
    walkFiles(app.home, files);
    const unexpected = files.filter((f) => f !== dbPath).map((f) => path.relative(app.home, f));
    return {
      dbExists: db.exists,
      dbIntegrityOk: db.integrityOk,
      dbSize: db.size,
      unexpectedHomeFiles: unexpected,
    };
  },
  close(app) {
    fs.rmSync(app.tmp, { recursive: true, force: true });
  },
});

export default test<Act, undefined, { bleed: typeof bleedHost }>({
  id: "bleed-writes-cli",
  maxSteps: 4,
  hosts: { bleed: bleedHost },
  act(w, action) {
    w.hosts.bleed.send(action);
  },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "writes", variant: "writes-default-json", expect: "json", expectedAlert: 5 }, 2),
      choice<Act>({ op: "writes", variant: "writes-alert-small-json", expect: "json", expectedAlert: 0.0001 }),
      choice<Act>({ op: "writes", variant: "writes-alert-zero", expect: "error" }),
      choice<Act>({ op: "writes", variant: "writes-alert-neg", expect: "error" }),
      choice<Act>({ op: "writes", variant: "writes-alert-nan", expect: "error" }),
      choice<Act>({ op: "writes", variant: "writes-alert-abc", expect: "error" }),
      choice<Act>({ op: "writes", variant: "writes-interval-zero", expect: "error" }),
      choice<Act>({ op: "writes", variant: "writes-interval-neg", expect: "error" }),
      choice<Act>({ op: "writes", variant: "writes-interval-hang", expect: "no-hang" }),
      choice<Act>({ op: "writes", variant: "writes-interval-i64max", expect: "no-trap" }),
      choice<Act>({ op: "writes", variant: "writes-interval-u64max", expect: "json", expectedAlert: 5 }),
      choice<Act>({ op: "writes", variant: "writes-duplicate-flags", expect: "json", expectedAlert: 5 }),
      choice<Act>({ op: "writes", variant: "writes-human-small-alert", expect: "human", humanCheck: "small" }),
      choice<Act>({ op: "writes", variant: "writes-human-huge-alert", expect: "human", humanCheck: "huge" }),
      choice<Act>({ op: "burst", variant: "writes-burst" }),
      choice<Act>({ op: "scan", variant: "scan-missing-dir", expect: "error" }),
      choice<Act>({
        op: "scan",
        variant: "scan-file-as-dir",
        expect: "json",
        expectedRoot: "file",
        expectedFiles: 1,
        expectedBytes: 1000,
        expectedTop: 1,
      }),
      choice<Act>({
        op: "scan",
        variant: "scan-top-zero",
        expect: "json",
        expectedRoot: "fixture",
        expectedFiles: 3,
        expectedBytes: 6000,
        expectedTop: 0,
      }),
      choice<Act>({ op: "scan", variant: "scan-top-neg", expect: "error" }),
      choice<Act>({ op: "scan", variant: "scan-top-abc", expect: "error" }),
      choice<Act>({ op: "scan", variant: "scan-unknown-flag", expect: "error" }),
      choice<Act>({ op: "scan", variant: "scan-dashdash", expect: "dashdash" }),
      choice<Act>({
        op: "scan",
        variant: "scan-dup-flags",
        expect: "json",
        expectedRoot: "fixture",
        expectedFiles: 3,
        expectedBytes: 6000,
        expectedTop: 2,
      }),
      choice<Act>({
        op: "scan",
        variant: "scan-top-huge",
        expect: "json",
        expectedRoot: "fixture",
        expectedFiles: 3,
        expectedBytes: 6000,
        expectedTop: 3,
      }),
      choice<Act>({
        op: "scan",
        variant: "scan-json-basic",
        expect: "json",
        expectedRoot: "fixture",
        expectedFiles: 3,
        expectedBytes: 6000,
        expectedTop: 3,
      }),
    ];
  },
  reply(w, sent, rawReply) {
    const action = sent.action;
    const reply = rawReply as Reply;
    const tag = `${action.variant}`;
    if (action.op === "writes" && action.expect === "error") {
      assert(reply.exitCode === 1, `${tag}-exit`, `${tag}: expected exit 1, got ${reply.exitCode}, stderr=${reply.stderr}`);
      assert(reply.stdoutLen === 0, `${tag}-stdout-empty`, `${tag}: expected empty stdout, got ${reply.stdoutLen} bytes`);
      assert(reply.stderr.length > 0, `${tag}-stderr`, `${tag}: expected an error message on stderr`);
      assert(!reply.stderr.includes("blood trap"), `${tag}-no-trap`, `${tag}: trapped: ${reply.stderr}`);
      return;
    }
    if (action.op === "writes" && action.expect === "no-hang") {
      assert(!reply.timedOut, "writes-once-interval-terminates", `${tag}: did not exit within ${reply.elapsedMs}ms (timedOut=${reply.timedOut})`);
      assert(reply.exitCode === 0 || reply.exitCode === 1, "writes-once-interval-exit", `${tag}: unexpected exit ${reply.exitCode}, signal=${reply.signal}`);
      assert(!reply.stderr.includes("blood trap"), "writes-once-interval-no-trap", `${tag}: trapped: ${reply.stderr}`);
      return;
    }
    if (action.op === "writes" && action.expect === "no-trap") {
      assert(!reply.timedOut, "writes-interval-i64max-terminates", `${tag}: timed out after ${reply.elapsedMs}ms`);
      assert(reply.exitCode !== 101, "writes-interval-i64max-no-trap", `${tag}: exit=${reply.exitCode}, stderr=${reply.stderr}`);
      assert(!reply.stderr.includes("blood trap"), "writes-interval-i64max-no-blood-trap", `${tag}: trapped: ${reply.stderr}`);
      return;
    }
    if (action.op === "writes" && action.expect === "human") {
      assert(reply.exitCode === 0 && !reply.timedOut, `${tag}-exit`, `${tag}: exit=${reply.exitCode}, timedOut=${reply.timedOut}, stderr=${reply.stderr}`);
      assert(reply.stderr === "", `${tag}-stderr-empty`, `${tag}: stderr=${reply.stderr}`);
      const line = (reply.thresholdLine ?? "").trim();
      const m = /^Alert threshold: ([^ ]+) GB\/day$/.exec(line);
      assert(!!m, `${tag}-threshold-line`, `${tag}: missing alert threshold line, got ${JSON.stringify(line)}`);
      const shown = Number(m?.[1]);
      const wanted = action.humanCheck === "small" ? 0.0001 : 1e20;
      const tol = Math.max(1e-9, wanted * 1e-6);
      assert(
        Number.isFinite(shown) && Math.abs(shown - wanted) <= tol,
        action.humanCheck === "small" ? "writes-human-small-threshold" : "writes-human-huge-threshold",
        `${tag}: displayed ${line}, requested ${wanted}`,
      );
      return;
    }
    if (action.op === "scan" && action.expect === "error") {
      assert(reply.exitCode === 1, `${tag}-exit`, `${tag}: expected exit 1, got ${reply.exitCode}, stderr=${reply.stderr}`);
      assert(reply.stdoutLen === 0, `${tag}-stdout-empty`, `${tag}: expected empty stdout, got ${reply.stdoutLen} bytes`);
      assert(reply.stderr.length > 0, `${tag}-stderr`, `${tag}: expected an error message on stderr`);
      assert(!reply.stderr.includes("blood trap"), `${tag}-no-trap`, `${tag}: trapped: ${reply.stderr}`);
      return;
    }
    if (action.op === "scan" && action.expect === "dashdash") {
      assert(reply.exitCode === 0 && !reply.timedOut, "scan-dashdash-accepted", `${tag}: exit=${reply.exitCode}, stderr=${reply.stderr}`);
      assert(reply.stderr === "", "scan-dashdash-stderr-empty", `${tag}: stderr=${reply.stderr}`);
      return;
    }
    if (action.op === "scan" && action.expect === "json") {
      assert(reply.exitCode === 0 && !reply.timedOut, `${tag}-exit`, `${tag}: exit=${reply.exitCode}, timedOut=${reply.timedOut}, stderr=${reply.stderr}`);
      assert(reply.stderr === "", `${tag}-stderr-empty`, `${tag}: stderr=${reply.stderr}`);
      const s = reply.scan;
      assert(!!s && s.parseOk, "scan-json-valid", `${tag}: parse failed: ${s?.parseError ?? "no summary"}`);
      if (!s) return;
      assert(s.jsonClean, "scan-json-clean", `${tag}: stdout is not one clean JSON object`);
      assert(s.nonFinite.length === 0, "scan-json-finite", `${tag}: non-finite numbers at ${s.nonFinite.join(", ")}`);
      assert(s.categoryBytesSum === s.totalBytes, "scan-json-category-sum", `${tag}: category bytes ${s.categoryBytesSum} != total ${s.totalBytes}`);
      assert(s.topSorted, "scan-json-top-sorted", `${tag}: top items are not sorted descending by bytes then path`);
      const expectedRoot = action.expectedRoot === "file" ? w.apps.bleed.filePath : w.apps.bleed.fixtureDir;
      assert(s.rootPath === expectedRoot, "scan-json-root", `${tag}: root ${s.rootPath} != ${expectedRoot}`);
      assert(s.totalFiles === action.expectedFiles, "scan-json-file-count", `${tag}: files ${s.totalFiles} != ${action.expectedFiles}`);
      assert(s.totalBytes === action.expectedBytes, "scan-json-total-bytes", `${tag}: bytes ${s.totalBytes} != ${action.expectedBytes}`);
      assert(s.topCount === action.expectedTop, "scan-json-top-count", `${tag}: top count ${s.topCount} != ${action.expectedTop}`);
      return;
    }
    // Writes JSON and burst actions.
    if ((action.op === "writes" && action.expect === "json") || action.op === "burst") {
      assert(reply.exitCode === 0 && !reply.timedOut, `${tag}-exit`, `${tag}: exit=${reply.exitCode}, timedOut=${reply.timedOut}, stderr=${reply.stderr}`);
      assert(reply.stderr === "", `${tag}-stderr-empty`, `${tag}: stderr=${reply.stderr}`);
      const j = reply.json;
      assert(!!j && j.parseOk, "writes-json-valid", `${tag}: JSON parse failed: ${j?.parseError ?? "no summary"}`);
      if (!j) return;
      assert(j.jsonClean, "writes-json-clean", `${tag}: stdout is not one clean JSON object (len=${reply.stdoutLen})`);
      assert(j.nonFinite.length === 0, "writes-json-finite", `${tag}: non-finite numbers at ${j.nonFinite.join(", ")}`);
      assert(j.alertCount === j.alertGroups, "writes-json-alert-count", `${tag}: alert_count ${j.alertCount} != groups above alert ${j.alertGroups}`);
      assert(j.totalBps >= 0 && j.totalBps === j.sumGroupBps, "writes-json-total-bps", `${tag}: total_bytes_per_sec ${j.totalBps} != sum groups ${j.sumGroupBps}`);
      assert(j.totalSession === j.sumGroupSession, "writes-json-session-total", `${tag}: total_session ${j.totalSession} != sum groups ${j.sumGroupSession}`);
      assert(j.procMismatch === 0, "writes-json-proc-count", `${tag}: ${j.procMismatch} groups have proc_count != procs.length`);
      assert(j.groupBpsMismatch === 0, "writes-json-group-bps", `${tag}: ${j.groupBpsMismatch} groups have bytes_per_sec != sum procs`);
      assert(j.groupsSorted, "writes-json-groups-sorted", `${tag}: groups not sorted by bytes_per_sec desc, session desc, total desc, name asc`);
      assert(j.procsSorted, "writes-json-procs-sorted", `${tag}: procs not sorted by bytes_per_sec desc, total desc, pid asc`);
      assert(j.sampleIntervalMs >= 100 && j.sampleIntervalMs <= 5000, "writes-once-sample-window", `${tag}: sample_interval_ms ${j.sampleIntervalMs} outside [100,5000]`);
      if (action.op === "writes" && action.expectedAlert !== undefined) {
        assert(
          Number.isFinite(j.alertGbPerDay) && Math.abs(j.alertGbPerDay - action.expectedAlert) <= action.expectedAlert * 1e-9 + 1e-12,
          "writes-json-alert-echo",
          `${tag}: alert_gb_per_day ${j.alertGbPerDay} != ${action.expectedAlert}`,
        );
      }
      if (action.op === "burst") {
        assert(j.selfFound && j.selfSession > 0, "writes-burst-self-sampled", `${tag}: host process writes not sampled (found=${j.selfFound}, session=${j.selfSession})`);
        const db = reply.db;
        assert(!!db && db.exists, "writes-burst-history-db-created", `${tag}: history db not created under isolated HOME`);
        assert(!!db && db.integrityOk, "writes-burst-history-db-integrity", `${tag}: db integrity failed: ${db?.error ?? ""}`);
        assert(!!db && db.rowCount > 0 && db.sumBytes > 0, "writes-burst-history-saved", `${tag}: history rows=${db?.rowCount}, sum=${db?.sumBytes}`);
      }
    }
  },
  check(w) {
    const snap = w.snapshots.bleed;
    assert(snap.dbIntegrityOk, "history-db-integrity", `history.db failed integrity_check`);
    assert(snap.dbSize <= 1024 * 1024, "history-db-size-bounded", `history.db grew to ${snap.dbSize} bytes`);
    assert(snap.unexpectedHomeFiles.length === 0, "history-only-expected-db-file", `unexpected files under isolated HOME: ${snap.unexpectedHomeFiles.join(", ")}`);
  },
});
