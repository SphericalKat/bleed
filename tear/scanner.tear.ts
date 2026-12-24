import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const BLEED = fileURLToPath(new URL("../bleed", import.meta.url));
const PAYLOAD = 'payload "dir" ünï';
const SCAN_TIMEOUT_MS = 5000;

// Small fixed file set: zero-byte, tiny, multi-KB, nested, and gnarly names.
const FILE_SPECS: readonly { rel: string; size: number }[] = [
  { rel: "zero.bin", size: 0 },
  { rel: "one.txt", size: 1 },
  { rel: `${PAYLOAD}/f.bin`, size: 7 },
  { rel: "a/b/big.bin", size: 5000 },
  { rel: "spaced name.txt", size: 3 },
  { rel: 'q"uote\\slash', size: 2 },
  { rel: "ünï-🎉.txt", size: 4 },
  { rel: "-dash", size: 5 },
  { rel: ".git/objects/o", size: 6 },
  { rel: "node_modules/pkg/index.js", size: 8 },
  { rel: "Library/Caches/app/c.db", size: 9 },
  { rel: "Library/Application Support/App/db", size: 10 },
  { rel: ".vm/disk", size: 11 },
  { rel: "new\nline", size: 12 },
];

type SymlinkKind = "file" | "dir" | "loop" | "broken";
type ScanTarget = "root" | "trailing" | "payload" | "file" | "linkdir" | "linkfile" | "missing";

type Act =
  | { op: "mkfile"; rel: string }
  | { op: "mutate"; rel: string }
  | { op: "delete"; rel: string }
  | { op: "mkdir"; rel: string }
  | { op: "symlink"; kind: SymlinkKind }
  | { op: "lock" }
  | { op: "unlock" }
  | { op: "scan"; target: ScanTarget; top: number };

interface NormCategory {
  category: string;
  label: string;
  bytes: number;
  file_count: number;
}

interface NormItem {
  rel: string;
  name: string;
  bytes: number;
  is_dir: boolean;
  category: string;
}

interface NormSummary {
  rootRel: string;
  total_bytes: number;
  total_files: number;
  total_dirs: number;
  skipped_errors: number;
  categories: NormCategory[];
  top_items: NormItem[];
  topN: number;
  target: ScanTarget;
}

interface ScanReply {
  target: ScanTarget;
  topN: number;
  expectSuccess: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError: string | null;
  stdoutEmpty: boolean;
  stderrNonEmpty: boolean;
  readonlyOk: boolean;
  parseError: string | null;
  stdoutPreview: string;
  stderrPreview: string;
  summary: NormSummary | null;
}

interface App {
  dir: string;
  lastScan: ScanReply | null;
}

interface Snap {
  scan: ScanReply | null;
}

function safeLstat(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function isRegularFile(dir: string, rel: string): boolean {
  const st = safeLstat(join(dir, rel));
  return st !== null && st.isFile();
}

function existsEntry(dir: string, rel: string): boolean {
  return safeLstat(join(dir, rel)) !== null;
}

function replaceSymlink(target: string, link: string): void {
  const st = safeLstat(link);
  if (st !== null) unlinkSync(link);
  symlinkSync(target, link);
}

function treeSnapshot(root: string, rel = ""): string {
  const full = rel === "" ? root : join(root, rel);
  const st = safeLstat(full);
  if (st === null) return `M:${rel}`;
  const mode = st.mode & 0o777;
  if (st.isSymbolicLink()) {
    return `L:${rel}:${readlinkSync(full)}`;
  }
  if (st.isFile()) {
    let digest = "unreadable";
    try {
      digest = createHash("sha256").update(readFileSync(full)).digest("hex");
    } catch {
      digest = "ERR";
    }
    return `F:${rel}:${st.size}:${mode}:${digest}`;
  }
  if (st.isDirectory()) {
    let names: string[];
    try {
      names = readdirSync(full).sort();
    } catch {
      return `D:${rel}:${mode}:ERR`;
    }
    const kids = names.map((name) => treeSnapshot(root, rel === "" ? name : `${rel}/${name}`));
    return `D:${rel}:${mode}[${kids.join("|")}]`;
  }
  return `O:${rel}:${mode}`;
}

function normText(text: string, dir: string): string {
  return text.split(dir).join("<root>").slice(0, 400);
}

function toNumber(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : NaN;
}

function normalizeSummary(raw: unknown, dir: string, topN: number, target: ScanTarget): NormSummary | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.categories) || !Array.isArray(obj.top_items)) return null;
  const categories: NormCategory[] = obj.categories.map((c) => {
    const cat = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
    return {
      category: String(cat.category),
      label: String(cat.label),
      bytes: toNumber(cat.bytes),
      file_count: toNumber(cat.file_count),
    };
  });
  const top_items: NormItem[] = obj.top_items.map((it) => {
    const item = (typeof it === "object" && it !== null ? it : {}) as Record<string, unknown>;
    return {
      rel: relative(dir, String(item.path)),
      name: String(item.name),
      bytes: toNumber(item.bytes),
      is_dir: Boolean(item.is_dir),
      category: String(item.category),
    };
  });
  return {
    rootRel: relative(dir, String(obj.root_path)),
    total_bytes: toNumber(obj.total_bytes),
    total_files: toNumber(obj.total_files),
    total_dirs: toNumber(obj.total_dirs),
    skipped_errors: toNumber(obj.skipped_errors),
    categories,
    top_items,
    topN,
    target,
  };
}

function scanPath(dir: string, target: ScanTarget): { path: string; expectSuccess: boolean } {
  switch (target) {
    case "root":
      return { path: dir, expectSuccess: true };
    case "trailing":
      return { path: dir + "/", expectSuccess: true };
    case "payload":
      return { path: join(dir, PAYLOAD), expectSuccess: true };
    case "file":
      return { path: join(dir, PAYLOAD, "f.bin"), expectSuccess: true };
    case "linkdir":
      return { path: join(dir, "linkdir"), expectSuccess: true };
    case "linkfile":
      return { path: join(dir, "linkfile"), expectSuccess: true };
    case "missing":
      return { path: join(dir, "no-such-path"), expectSuccess: false };
  }
}

const scanner = host<App, Act, ScanReply | null, Snap>({
  open(): App {
    const dir = mkdtempSync(join(tmpdir(), "bleed-tear-"));
    return { dir, lastScan: null };
  },

  act(app, action): ScanReply | null {
    app.lastScan = null;
    const dir = app.dir;

    if (action.op === "mkfile") {
      const spec = FILE_SPECS.find((s) => s.rel === action.rel);
      if (!spec) return null;
      const full = join(dir, spec.rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, Buffer.alloc(spec.size, 0x61));
      return null;
    }
    if (action.op === "mutate") {
      const full = join(dir, action.rel);
      try {
        appendFileSync(full, Buffer.from("xy"));
      } catch {
        // Missing/locked file: leave state unchanged.
      }
      return null;
    }
    if (action.op === "delete") {
      const full = join(dir, action.rel);
      try {
        const st = safeLstat(full);
        if (st !== null && (st.isFile() || st.isSymbolicLink())) unlinkSync(full);
      } catch {
        // Already gone.
      }
      return null;
    }
    if (action.op === "mkdir") {
      mkdirSync(join(dir, action.rel), { recursive: true });
      return null;
    }
    if (action.op === "symlink") {
      if (action.kind === "file") {
        replaceSymlink(`${PAYLOAD}/f.bin`, join(dir, "linkfile"));
      } else if (action.kind === "dir") {
        replaceSymlink(PAYLOAD, join(dir, "linkdir"));
      } else if (action.kind === "broken") {
        replaceSymlink("does-not-exist", join(dir, "broken"));
      } else {
        replaceSymlink(".", join(dir, "loop"));
        replaceSymlink("loopself", join(dir, "loopself"));
        const payload = join(dir, PAYLOAD);
        const pst = safeLstat(payload);
        if (pst !== null && pst.isDirectory()) {
          replaceSymlink("..", join(payload, "up"));
        }
      }
      return null;
    }
    if (action.op === "lock") {
      const locked = join(dir, "locked");
      mkdirSync(locked, { recursive: true });
      try {
        writeFileSync(join(locked, "secret.bin"), Buffer.from("abcd"));
      } catch {
        // Already exists.
      }
      chmodSync(locked, 0o000);
      return null;
    }
    if (action.op === "unlock") {
      try {
        chmodSync(join(dir, "locked"), 0o755);
      } catch {
        // Missing or already writable.
      }
      return null;
    }

    // action.op === "scan"
    const { path, expectSuccess } = scanPath(dir, action.target);
    const before = treeSnapshot(dir);
    const res = spawnSync(BLEED, ["scan", path, "--top", String(action.top), "--json"], {
      encoding: "utf8",
      timeout: SCAN_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    const after = treeSnapshot(dir);

    const stdout = typeof res.stdout === "string" ? res.stdout : "";
    const stderr = typeof res.stderr === "string" ? res.stderr : "";
    const err = res.error as NodeJS.ErrnoException | undefined;
    const timedOut = err?.code === "ETIMEDOUT" || res.signal === "SIGTERM";
    const spawnError = err && err.code !== "ETIMEDOUT" ? String(err.code ?? err.message) : null;

    let parseError: string | null = null;
    let summary: NormSummary | null = null;
    if (res.status === 0) {
      if (stdout.trim() === "") {
        parseError = "empty-stdout";
      } else {
        try {
          const parsed: unknown = JSON.parse(stdout);
          summary = normalizeSummary(parsed, dir, action.top, action.target);
          if (summary === null) parseError = "wrong-json-shape";
        } catch {
          parseError = "invalid-json";
        }
      }
    } else if (stdout.trim() !== "") {
      parseError = "nonzero-exit-with-stdout";
    }

    const reply: ScanReply = {
      target: action.target,
      topN: action.top,
      expectSuccess,
      exitCode: res.status,
      signal: res.signal,
      timedOut,
      spawnError,
      stdoutEmpty: stdout.trim() === "",
      stderrNonEmpty: stderr.trim() !== "",
      readonlyOk: before === after,
      parseError,
      stdoutPreview: parseError === null ? "" : normText(stdout, dir),
      stderrPreview: normText(stderr, dir),
      summary,
    };
    app.lastScan = reply;
    return reply;
  },

  observe(app): Snap {
    return { scan: app.lastScan };
  },

  close(app): void {
    const unlock = (path: string): void => {
      const st = safeLstat(path);
      if (st === null || st.isSymbolicLink()) return;
      if (st.isDirectory()) {
        try {
          chmodSync(path, 0o755);
        } catch {
          // Best effort.
        }
        let names: string[] = [];
        try {
          names = readdirSync(path);
        } catch {
          return;
        }
        for (const name of names) unlock(join(path, name));
      } else {
        try {
          chmodSync(path, 0o644);
        } catch {
          // Best effort.
        }
      }
    };
    unlock(app.dir);
    rmSync(app.dir, { recursive: true, force: true });
  },
});

export default test<Act, undefined, { scanner: typeof scanner }>({
  id: "bleed-scanner",
  description: "Filesystem edge sequences against bleed scan --json",
  maxSteps: 10,
  hosts: { scanner },

  choices(w): Choice<Act>[] {
    const dir = w.apps.scanner.dir;
    const out: Choice<Act>[] = [];

    for (const spec of FILE_SPECS) {
      out.push(choice<Act>({ op: "mkfile", rel: spec.rel }, 1));
      if (isRegularFile(dir, spec.rel)) {
        out.push(choice<Act>({ op: "mutate", rel: spec.rel }, 1));
        out.push(choice<Act>({ op: "delete", rel: spec.rel }, 1));
      }
    }

    out.push(choice<Act>({ op: "mkdir", rel: "empty" }, 1));
    out.push(choice<Act>({ op: "mkdir", rel: PAYLOAD }, 1));

    for (const kind of ["file", "dir", "loop", "broken"] as const) {
      out.push(choice<Act>({ op: "symlink", kind }, 1));
    }

    out.push(choice<Act>({ op: "lock" }, 1));
    out.push(choice<Act>({ op: "unlock" }, 1));

    for (const top of [0, 1, 2, 100]) {
      out.push(choice<Act>({ op: "scan", target: "root", top }, 3));
    }
    out.push(choice<Act>({ op: "scan", target: "trailing", top: 5 }, 3));

    if (existsEntry(dir, PAYLOAD)) {
      out.push(choice<Act>({ op: "scan", target: "payload", top: 100 }, 3));
    }
    if (isRegularFile(dir, `${PAYLOAD}/f.bin`)) {
      out.push(choice<Act>({ op: "scan", target: "file", top: 100 }, 3));
    }
    if (existsEntry(dir, "linkdir")) {
      out.push(choice<Act>({ op: "scan", target: "linkdir", top: 100 }, 3));
    }
    if (existsEntry(dir, "linkfile")) {
      out.push(choice<Act>({ op: "scan", target: "linkfile", top: 100 }, 3));
    }
    out.push(choice<Act>({ op: "scan", target: "missing", top: 5 }, 1));

    return out;
  },

  act(w, action): void {
    w.hosts.scanner.send(action);
  },

  check(w): void {
    const scan = w.snapshots.scanner.scan;
    if (scan === null) return;

    assert(!scan.timedOut, "scan-completes-no-hang", `scan ${scan.target} timed out after ${SCAN_TIMEOUT_MS}ms`);
    assert(scan.spawnError === null, "scan-spawned", `scan ${scan.target} failed to spawn: ${scan.spawnError}`);
    assert(scan.signal === null, "scan-no-crash-signal", `scan ${scan.target} ended with signal ${scan.signal}`);
    assert(scan.readonlyOk, "scan-non-destructive", `scan ${scan.target} modified the scanned directory`);

    if (!scan.expectSuccess) {
      assert(scan.exitCode === 1, "missing-root-exit-1", `missing root exited ${scan.exitCode}`);
      assert(scan.stdoutEmpty, "missing-root-stdout-empty", `missing root wrote stdout: ${scan.stdoutPreview}`);
      assert(scan.stderrNonEmpty, "missing-root-stderr-message", "missing root printed no error message");
      return;
    }

    assert(scan.exitCode === 0, "scan-exit-zero", `scan ${scan.target} exited ${scan.exitCode}; stderr=${scan.stderrPreview}`);
    assert(scan.parseError === null, "scan-json-valid", `scan ${scan.target}: ${scan.parseError}; stdout=${scan.stdoutPreview}`);

    const s = scan.summary;
    assert(s !== null, "scan-json-shape", `scan ${scan.target} returned an unexpected JSON shape`);
    assert(s.categories.length === 6, "categories-six", `expected 6 categories, got ${s.categories.length}`);
    assert(Number.isInteger(s.total_bytes) && s.total_bytes >= 0, "total-bytes-integer", `bad total_bytes ${s.total_bytes}`);
    assert(Number.isInteger(s.total_files) && s.total_files >= 0, "total-files-integer", `bad total_files ${s.total_files}`);
    assert(Number.isInteger(s.total_dirs) && s.total_dirs >= 0, "total-dirs-integer", `bad total_dirs ${s.total_dirs}`);
    assert(Number.isInteger(s.skipped_errors) && s.skipped_errors >= 0, "skipped-integer", `bad skipped_errors ${s.skipped_errors}`);

    let catBytes = 0;
    let catFiles = 0;
    for (const c of s.categories) {
      assert(Number.isInteger(c.bytes) && c.bytes >= 0, "category-bytes-integer", `bad bytes for ${c.category}`);
      assert(Number.isInteger(c.file_count) && c.file_count >= 0, "category-files-integer", `bad file_count for ${c.category}`);
      catBytes += c.bytes;
      catFiles += c.file_count;
    }
    assert(catBytes === s.total_bytes, "category-bytes-sum", `category bytes ${catBytes} != total ${s.total_bytes}`);
    assert(catFiles === s.total_files, "category-files-sum", `category files ${catFiles} != total ${s.total_files}`);

    if (scan.target === "root" || scan.target === "payload" || scan.target === "trailing") {
      assert(s.total_dirs >= 1, "root-dir-counted", `directory scan ${scan.target} reported total_dirs=${s.total_dirs}`);
    }

    assert(s.top_items.length <= s.topN, "top-length-at-most-n", `top_items=${s.top_items.length} > top=${s.topN}`);
    assert(
      s.top_items.length === Math.min(s.topN, s.total_files),
      "top-length-exact",
      `top_items=${s.top_items.length}, top=${s.topN}, total_files=${s.total_files}`,
    );
    if (s.topN === 0) {
      assert(s.top_items.length === 0, "top-zero-empty", `--top 0 returned ${s.top_items.length} items`);
    }

    const seen = new Set<string>();
    for (let i = 0; i < s.top_items.length; i++) {
      const item = s.top_items[i];
      if (i > 0) {
        assert(
          s.top_items[i - 1].bytes >= item.bytes,
          "top-sorted-desc",
          `top item ${i - 1} (${s.top_items[i - 1].bytes}) < item ${i} (${item.bytes})`,
        );
      }
      assert(!seen.has(item.rel), "top-paths-unique", `duplicate top path ${item.rel}`);
      seen.add(item.rel);
      assert(item.bytes <= s.total_bytes, "top-bytes-le-total", `${item.rel}: ${item.bytes} > total ${s.total_bytes}`);
      assert(item.is_dir === false, "top-entries-not-dirs", `top item ${item.rel} is marked as a directory`);
      assert(
        item.rel !== "" && !item.rel.startsWith("..") && !isAbsolute(item.rel),
        "top-entry-inside-root",
        `top item path escapes root: ${item.rel}`,
      );

      const dir = w.apps.scanner.dir;
      const st = safeLstat(join(dir, item.rel));
      assert(st !== null, "top-entries-exist", `top item ${item.rel} does not exist on disk`);
      assert(
        st.isFile(),
        "top-entries-are-regular-files",
        `top item ${item.rel} (reported as ${item.bytes} bytes) is not a regular file`,
      );
      assert(
        st.size === item.bytes,
        "top-entry-size-matches",
        `top item ${item.rel}: reported ${item.bytes} bytes, on disk ${st.size}`,
      );
    }
  },
});
