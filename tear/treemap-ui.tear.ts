import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Drives the real `app.blood` / `treemap.blood` state machine through a small Blood host binary
// built from the package sources (source kept as app_host_main.blood.txt; binary ./app_host).
// Each action appends a command to the target host's script; the host replays the script from a
// fresh AppState and prints a JSON snapshot, so every trial is deterministic and replayable.
//
// Two hosts share the same real code with different scanned trees:
//   app  - root has a 1e18-byte dir and three small children (layout precision + navigation)
//   drop - root has a 1e18-byte dir and two 1-byte files (f64 total loses the two bytes)

const BIN = fileURLToPath(new URL("./app_host", import.meta.url));

interface SnapCell {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  bytes: string;
  is_dir: boolean;
  child_count: number;
}

interface Snap {
  tab: "storage" | "writes";
  root: number;
  tree_root: number;
  selected: number;
  hovered: number;
  tw: number;
  th: number;
  root_bytes: string;
  cells: SnapCell[];
}

type HostKey = "app" | "drop";

type Act =
  | { target: HostKey; op: "hover"; x: number; y: number; w: number; h: number }
  | { target: HostKey; op: "click"; x: number; y: number; w: number; h: number }
  | { target: HostKey; op: "hoverCenter"; cellId: number; x: number; y: number; w: number; h: number }
  | {
      target: HostKey;
      op: "clickCenter";
      cellId: number;
      x: number;
      y: number;
      w: number;
      h: number;
      isDir: boolean;
      childCount: number;
    }
  | { target: HostKey; op: "leave" }
  | { target: HostKey; op: "up" }
  | { target: HostKey; op: "drill"; id: number }
  | { target: HostKey; op: "tab"; tab: "storage" | "writes" };

interface App {
  variant: string;
  script: string[];
  cached: Snap | null;
}

interface ModelState {
  last: Act | null;
  prev: Snap | null;
}

function encode(a: Act): string {
  switch (a.op) {
    case "hover":
    case "hoverCenter":
      return `hover:${a.x}:${a.y}:${a.w}:${a.h}`;
    case "click":
    case "clickCenter":
      return `click:${a.x}:${a.y}:${a.w}:${a.h}`;
    case "leave":
      return "leave";
    case "up":
      return "up";
    case "drill":
      return `drill:${a.id}`;
    case "tab":
      return `tab:${a.tab}`;
  }
}

function run(app: App): Snap {
  const res = spawnSync(BIN, [app.script.join(";"), app.variant], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`app_host failed (${res.status}): ${res.stderr}`);
  }
  const lines = res.stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!) as Snap;
}

function makeHost(variant: string) {
  return host<App, Act, null, Snap>({
    open: () => ({ variant, script: [], cached: null }),
    act: (app, action) => {
      app.script.push(encode(action));
      app.cached = null;
      return null;
    },
    observe: (app) => {
      if (!app.cached) app.cached = run(app);
      return app.cached;
    },
    close: () => {},
  });
}

const appHost = makeHost("model");
const dropHost = makeHost("drop");

function addChoices(key: HostKey, snap: Snap | undefined, out: Choice<Act>[]) {
  if (snap) {
    for (const c of snap.cells.slice(0, 6)) {
      const x = c.x + c.w * 0.5;
      const y = c.y + c.h * 0.5;
      out.push(choice<Act>({ target: key, op: "hoverCenter", cellId: c.id, x, y, w: snap.tw, h: snap.th }, 1));
      out.push(
        choice<Act>(
          {
            target: key,
            op: "clickCenter",
            cellId: c.id,
            x,
            y,
            w: snap.tw,
            h: snap.th,
            isDir: c.is_dir,
            childCount: c.child_count,
          },
          1,
        ),
      );
    }
  }
  // Events whose bounds the app refuses to adopt (w/h <= 10) while still hit-testing with them.
  out.push(choice<Act>({ target: key, op: "hover", x: 5, y: 400, w: 8, h: 500 }, 2));
  out.push(choice<Act>({ target: key, op: "click", x: 5, y: 400, w: 8, h: 500 }, 2));
  out.push(choice<Act>({ target: key, op: "click", x: 5, y: 5, w: 0, h: 0 }, 1));
  // Large resizes must be adopted and relayout.
  out.push(choice<Act>({ target: key, op: "hover", x: 100, y: 100, w: 500, h: 300 }, 1));
  out.push(choice<Act>({ target: key, op: "click", x: 100, y: 100, w: 500, h: 300 }, 1));
  out.push(choice<Act>({ target: key, op: "leave" }, 1));
  out.push(choice<Act>({ target: key, op: "up" }, 1));
  out.push(choice<Act>({ target: key, op: "drill", id: 2 }, 1));
  out.push(choice<Act>({ target: key, op: "drill", id: 0 }, 1));
  out.push(choice<Act>({ target: key, op: "drill", id: 1 }, 1));
  out.push(choice<Act>({ target: key, op: "drill", id: 4 }, 1));
  out.push(choice<Act>({ target: key, op: "tab", tab: "writes" }, 1));
  out.push(choice<Act>({ target: key, op: "tab", tab: "storage" }, 1));
}

export default test<Act, ModelState, { app: typeof appHost; drop: typeof dropHost }>({
  id: "bleed-treemap-ui",
  maxSteps: 10,
  hosts: { app: appHost, drop: dropHost },
  state: () => ({ last: null, prev: null }),

  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    addChoices("app", w.snapshots.app as Snap | undefined, out);
    addChoices("drop", w.snapshots.drop as Snap | undefined, out);
    return out;
  },

  act(w, a) {
    const snap = w.snapshots[a.target] as Snap | undefined;
    w.state.last = a;
    w.state.prev = snap ? (JSON.parse(JSON.stringify(snap)) as Snap) : null;
    w.hosts[a.target].send(a);
  },

  check(w) {
    const last = w.state.last as Act | null;
    const prev = w.state.prev as Snap | null;
    if (!last || !prev) return;
    const snap = w.snapshots[last.target] as Snap;

    if (snap.cells.length > 0) {
      const sum = snap.cells.reduce((acc, c) => acc + BigInt(c.bytes), 0n);
      assert(
        sum === BigInt(snap.root_bytes),
        "layout-bytes-conserved",
        `cells sum ${sum} != folder bytes ${snap.root_bytes} (${snap.cells.length} cells)`,
      );
    }

    for (const c of snap.cells) {
      assert(
        Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.w) && Number.isFinite(c.h),
        "cells-finite",
        `cell ${c.id} has non-finite rect ${c.x},${c.y},${c.w},${c.h}`,
      );
      assert(c.w > 0 && c.h > 0, "cells-positive", `cell ${c.id} has non-positive size ${c.w}x${c.h}`);
      assert(
        c.x >= -0.001 && c.y >= -0.001,
        "cells-origin",
        `cell ${c.id} starts outside origin: ${c.x},${c.y}`,
      );
      assert(
        c.x + c.w <= snap.tw + 0.01 && c.y + c.h <= snap.th + 0.01,
        "cells-in-bounds",
        `cell ${c.id} rect ${c.x},${c.y},${c.w},${c.h} escapes ${snap.tw}x${snap.th}`,
      );
    }

    if (last.op === "hover" || last.op === "click") {
      const adopted = snap.tw === last.w && snap.th === last.h;
      if (last.w > 10 && last.h > 10) {
        assert(adopted, "large-bounds-adopted", `bounds ${last.w}x${last.h} were not adopted (${snap.tw}x${snap.th})`);
      } else if (!adopted) {
        // If the app refuses these bounds, the event must not hit-test against the stale layout.
        assert(
          snap.hovered === prev.hovered,
          "small-bounds-no-hover",
          `hover at ${last.x},${last.y} in ${last.w}x${last.h} changed hovered ${prev.hovered} -> ${snap.hovered}`,
        );
        assert(
          snap.root === prev.root,
          "small-bounds-no-drill",
          `click at ${last.x},${last.y} in ${last.w}x${last.h} changed root ${prev.root} -> ${snap.root}`,
        );
        assert(
          snap.selected === prev.selected,
          "small-bounds-no-select",
          `click at ${last.x},${last.y} in ${last.w}x${last.h} changed selected ${prev.selected} -> ${snap.selected}`,
        );
      }
    }

    if (last.op === "hoverCenter") {
      assert(
        snap.hovered === last.cellId,
        "hover-center-hit",
        `hover at center ${last.x},${last.y} of cell ${last.cellId} produced hovered=${snap.hovered}`,
      );
    }

    if (last.op === "clickCenter") {
      const inside = last.x >= 0 && last.y >= 0 && last.x < last.w && last.y < last.h;
      if (inside) {
        if (last.isDir && last.childCount > 0) {
          assert(
            snap.root === last.cellId,
            "click-center-drills-dir",
            `click at center of dir cell ${last.cellId} gave root=${snap.root}`,
          );
          assert(
            snap.selected === -1,
            "click-center-drill-clears-selected",
            `drill left selected=${snap.selected}`,
          );
        } else {
          assert(
            snap.selected === last.cellId,
            "click-center-selects-node",
            `click at center of cell ${last.cellId} gave selected=${snap.selected}`,
          );
          assert(
            snap.root === prev.root,
            "click-center-keeps-root",
            `file click changed root ${prev.root} -> ${snap.root}`,
          );
        }
      }
    }

    if (last.op === "leave") {
      assert(snap.hovered === -1, "leave-clears-hover", `hovered=${snap.hovered} after leave`);
    }

    if (last.op === "up" && prev.root === snap.tree_root) {
      assert(snap.root === snap.tree_root, "up-root-stays-root", `up at root gave root=${snap.root}`);
      assert(
        snap.cells.map((c) => c.id).join(",") === prev.cells.map((c) => c.id).join(","),
        "up-root-keeps-cells",
        "up at root changed cells",
      );
    }

    if (last.op === "drill") {
      assert(
        snap.root === prev.root || snap.root === last.id,
        "drill-root-target",
        `drill ${last.id} gave root=${snap.root} from ${prev.root}`,
      );
    }

    if (snap.root !== prev.root) {
      assert(snap.selected === -1, "nav-clears-selected", `root change left selected=${snap.selected}`);
      assert(snap.hovered === -1, "nav-clears-hovered", `root change left hovered=${snap.hovered}`);
    }

    if (last.op === "tab") {
      assert(snap.tab === last.tab, "tab-switch", `tab=${snap.tab}, expected ${last.tab}`);
    }
  },
});
