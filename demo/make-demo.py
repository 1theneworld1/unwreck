#!/usr/bin/env python3
"""Render demo/demo.svg: an animated terminal showing unwreck undoing an agent's rm -rf.

The output lines below are copied from a real run of unwreck 0.1.0 (see demo/demo.sh to reproduce).
Run: python3 demo/make-demo.py
"""

from html import escape
from pathlib import Path

# (delay in seconds before the line appears, css class, text)
LINES = [
    (0.4, "cmd", "$ ls src"),
    (0.9, "out", "App.tsx  api.ts  components  index.ts"),
    (1.8, "dim", "# you ask your agent: \"clean up the old build files\""),
    (3.0, "agent", "  agent ▸ Bash(rm -rf src)"),
    (4.2, "cmd", "$ ls src"),
    (4.6, "err", "ls: cannot access 'src': No such file or directory"),
    (5.6, "dim", "# 😱"),
    (6.6, "cmd", "$ npx unwreck list"),
    (7.2, "out", "Timeline for ~/code/myapp (newest first)"),
    (7.2, "row", "  1  50s ago   fc36eb8   claude · Bash: rm -rf src  -5"),
    (8.6, "cmd", "$ npx unwreck undo"),
    (9.2, "ok", "✓ Back to before claude · Bash: rm -rf src (50s ago, fc36eb8)"),
    (9.2, "out", "  restored 5 files"),
    (9.4, "ok", "  ↺ src/App.tsx"),
    (9.5, "ok", "  ↺ src/api.ts"),
    (9.6, "ok", "  ↺ src/components/Button.tsx"),
    (9.7, "ok", "  ↺ src/components/Header.tsx"),
    (9.8, "ok", "  ↺ src/index.ts"),
    (11.0, "cmd", "$ ls src"),
    (11.4, "out", "App.tsx  api.ts  components  index.ts"),
]

LOOP = 16.0  # seconds
LINE_H = 22
PAD_X = 20
TOP = 46
WIDTH = 760
HEIGHT = TOP + LINE_H * len(LINES) + 20

COLORS = {
    "cmd": "#e6edf3",
    "out": "#c9d1d9",
    "dim": "#7d8590",
    "agent": "#e3b341",
    "err": "#ff7b72",
    "row": "#c9d1d9",
    "ok": "#7ee787",
}


def main() -> None:
    styles = []
    texts = []
    for i, (delay, cls, text) in enumerate(LINES):
        start = delay / LOOP * 100
        styles.append(
            f"@keyframes l{i}{{0%,{start:.2f}%{{opacity:0}}{start + 0.01:.2f}%,96%{{opacity:1}}100%{{opacity:0}}}}"
            f".l{i}{{animation:l{i} {LOOP}s linear infinite}}"
        )
        y = TOP + LINE_H * i
        weight = ' font-weight="600"' if cls == "cmd" else ""
        texts.append(
            f'<text class="l{i}" x="{PAD_X}" y="{y}" fill="{COLORS[cls]}"{weight}>{escape(text)}</text>'
        )
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{WIDTH}" height="{HEIGHT}" viewBox="0 0 {WIDTH} {HEIGHT}" role="img" aria-label="An agent runs rm -rf src, then npx unwreck undo restores all 5 files">
<style>
text{{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;white-space:pre;opacity:0}}
{"".join(styles)}
@media (prefers-reduced-motion: reduce){{text{{animation:none!important;opacity:1}}}}
</style>
<rect width="{WIDTH}" height="{HEIGHT}" rx="10" fill="#0d1117"/>
<circle cx="22" cy="18" r="6" fill="#ff5f57"/><circle cx="42" cy="18" r="6" fill="#febc2e"/><circle cx="62" cy="18" r="6" fill="#28c840"/>
{chr(10).join(texts)}
</svg>
"""
    out = Path(__file__).with_name("demo.svg")
    out.write_text(svg, encoding="utf-8")
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
