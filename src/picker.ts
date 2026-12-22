import type { Store, TreeDiff } from "./store.js";
import { type Entry, extraTreeFor, label, tildify, timeline, undo } from "./timeline.js";
import { ago, c, plural, truncate } from "./ui.js";

export type PickerAction = "none" | "quit" | "restored";

function summary(d: TreeDiff): string {
  const parts: string[] = [];
  if (d.added.length) parts.push(c.green(`+${d.added.length}`));
  if (d.modified.length) parts.push(c.yellow(`~${d.modified.length}`));
  if (d.deleted.length) parts.push(c.red(`-${d.deleted.length}`));
  return parts.length ? parts.join(" ") : c.dim("·");
}

/**
 * Interactive timeline browser. Pure state machine: feed it key strings, ask it to render. The
 * terminal plumbing lives in runPicker.
 */
export class Picker {
  index = 0;
  mode: "list" | "confirm" | "done" = "list";
  showDiff = false;
  message = "";
  private diffCache = new Map<string, TreeDiff>();
  private currentTree: string | null = null;

  constructor(
    readonly store: Store,
    readonly entries: Entry[],
  ) {}

  get selected(): Entry | undefined {
    return this.entries[this.index];
  }

  /** What undoing to the selected step would change, compared with the files now. */
  pendingDiff(): TreeDiff | null {
    const e = this.selected;
    if (!e) return null;
    const cached = this.diffCache.get(e.snap.id);
    if (cached) return cached;
    this.currentTree ??= this.store.currentTree();
    const d = this.store.diffTrees(this.currentTree, e.snap.tree);
    this.diffCache.set(e.snap.id, d);
    return d;
  }

  key(k: string): PickerAction {
    if (k === "\x03") return "quit";
    if (this.mode === "done") return "quit";
    if (this.mode === "confirm") {
      if (k === "y" || k === "Y") return this.restore();
      this.mode = "list";
      this.message = "Cancelled. Nothing changed.";
      return "none";
    }
    this.message = "";
    const last = this.entries.length - 1;
    switch (k) {
      case "\x1b[A":
      case "k":
        this.index = Math.max(0, this.index - 1);
        break;
      case "\x1b[B":
      case "j":
        this.index = Math.min(last, this.index + 1);
        break;
      case "\x1b[5~":
        this.index = Math.max(0, this.index - 10);
        break;
      case "\x1b[6~":
        this.index = Math.min(last, this.index + 10);
        break;
      case "g":
      case "\x1b[H":
        this.index = 0;
        break;
      case "G":
      case "\x1b[F":
        this.index = last;
        break;
      case "d":
      case " ":
        this.showDiff = !this.showDiff;
        break;
      case "\r":
      case "\n": {
        const d = this.pendingDiff();
        if (d && d.added.length + d.modified.length + d.deleted.length === 0) {
          this.message = "Your files already match this point.";
          break;
        }
        this.mode = "confirm";
        break;
      }
      case "q":
      case "\x1b":
        return "quit";
      default:
        break;
    }
    return "none";
  }

  private restore(): PickerAction {
    const e = this.selected;
    if (!e) return "quit";
    const o = undo(this.store, e.snap, [], "undo");
    this.mode = "done";
    const parts: string[] = [];
    if (o.written.length) parts.push(`restored ${plural(o.written.length, "file")}`);
    if (o.deleted.length) parts.push(`removed ${plural(o.deleted.length, "file")}`);
    if (o.extraWritten.length)
      parts.push(`brought back ${plural(o.extraWritten.length, "gitignored file")}`);
    this.message = `${c.green("✓")} Back to before ${label(e.snap, this.store.root)}: ${parts.join(", ") || "nothing to change"}. ${c.dim("unwreck redo reverses it.")}`;
    return "restored";
  }

  render(cols: number, rows: number): string {
    const lines: string[] = [];
    const w = Math.max(40, cols);
    lines.push(
      `${c.bold("unwreck")} ${c.dim("·")} ${tildify(this.store.root)} ${c.dim(`· ${plural(this.entries.length, "step")}`)}`,
    );
    lines.push("");
    const diffRows = this.showDiff ? Math.min(12, Math.max(4, Math.floor(rows / 3))) : 0;
    const listRows = Math.max(3, rows - 6 - diffRows);
    const start = Math.min(
      Math.max(0, this.index - Math.floor(listRows / 2)),
      Math.max(0, this.entries.length - listRows),
    );
    const labelWidth = Math.max(20, w - 34);
    for (let i = start; i < Math.min(this.entries.length, start + listRows); i++) {
      const e = this.entries[i] as Entry;
      const pointer = i === this.index ? c.cyan("❯") : " ";
      const num = String(e.n ?? "r").padStart(3);
      const mark = e.snap.meta.risk ? c.red("⚠") : e.snap.meta.extraCount ? c.cyan("◆") : " ";
      const text = truncate(label(e.snap, this.store.root), labelWidth);
      const row = `${pointer} ${num}  ${ago(e.snap.meta.time).padEnd(9)} ${mark} ${text.padEnd(labelWidth)} ${summary(e.after)}`;
      lines.push(i === this.index ? c.bold(row) : row);
    }
    if (this.showDiff) {
      lines.push("");
      const d = this.pendingDiff();
      if (d) {
        lines.push(c.dim("Undo to here would:"));
        const items = [
          ...d.added.map((p) => c.green(`  ↺ restore ${p}`)),
          ...d.modified.map((p) => c.yellow(`  ↺ revert  ${p}`)),
          ...d.deleted.map((p) => c.red(`  ✕ remove  ${p}`)),
        ];
        const sel = this.selected;
        const extra = sel ? extraTreeFor(this.store, sel.snap) : undefined;
        const extraCount = extra ? this.store.extraChanges(extra).length : 0;
        if (extraCount)
          items.push(c.cyan(`  ↺ bring back ${plural(extraCount, "gitignored file")}`));
        if (items.length === 0) lines.push(c.dim("  change nothing (your files match this point)"));
        for (const it of items.slice(0, diffRows - 1)) lines.push(truncate(it, w + 10));
        if (items.length > diffRows - 1)
          lines.push(c.dim(`  … and ${items.length - diffRows + 1} more`));
      }
    }
    lines.push("");
    const sel = this.selected;
    if (this.mode === "confirm" && sel) {
      lines.push(
        c.yellow(
          `Restore your files to before “${truncate(label(sel.snap, this.store.root), 60)}”? (y/n)`,
        ),
      );
    } else if (this.message) {
      lines.push(this.message);
    } else {
      lines.push(c.dim("↑/↓ move · enter undo to here · d preview · q quit"));
    }
    return lines.join("\n");
  }
}

/** Run the picker in the terminal. Resolves when the user quits. */
export async function runPicker(store: Store): Promise<PickerAction> {
  const entries = timeline(store, { limit: 300 });
  if (entries.length === 0) {
    process.stdout.write("No snapshots yet. Run unwreck init, then use your agent as usual.\n");
    return "quit";
  }
  const picker = new Picker(store, entries);
  const stdin = process.stdin;
  const stdout = process.stdout;
  const draw = () => {
    const frame = picker.render(stdout.columns || 100, stdout.rows || 30);
    stdout.write(`\x1b[H\x1b[2J${frame}\n`);
  };
  stdout.write("\x1b[?1049h\x1b[?25l");
  stdin.setRawMode?.(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  draw();
  const result = await new Promise<PickerAction>((resolveAction) => {
    const onData = (data: string) => {
      let action: PickerAction = "none";
      try {
        action = picker.key(data);
      } catch (err) {
        picker.message = c.red(err instanceof Error ? err.message : String(err));
      }
      if (action === "quit" || action === "restored") {
        stdin.off("data", onData);
        resolveAction(picker.mode === "done" ? "restored" : "quit");
        return;
      }
      draw();
    };
    stdin.on("data", onData);
    stdout.on("resize", draw);
  });
  stdin.setRawMode?.(false);
  stdin.pause();
  stdout.write("\x1b[?25h\x1b[?1049l");
  if (picker.message && picker.mode === "done") stdout.write(`${picker.message}\n`);
  return result;
}
