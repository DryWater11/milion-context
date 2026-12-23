"""Bookkeeping audit for a memory/ spec tree (stdlib only).

Usage: python audit.py [--root ROOT] TREE [TREE ...]
  ROOT  the project root holding CLAUDE.md (default: cwd)
  TREE  a spec tree relative to ROOT, e.g. memory or memory/python_binding

Errors (exit 1): broken relative links, a file in a tree that SPEC.md does not mention,
more than 10 History entries, a summary entry with no matching detail entry, summary and
current detail file in different orders, template placeholders left in, an ADR whose file name
or heading breaks the format (adr/NNNN-slug.md, '# NNNN · title (YYYY-MM-DD...)') or reuses a
number, a GLOSSARY.md term with no definition or defined twice, a catalogue file (a directory
with an INDEX.md) with no row in its INDEX.md, no '**Where.**' head, or the INDEX's sections
missing or out of order, a catalogue INDEX.md that SPEC.md does not link (a directory mention
is not enough), entries carried over from the previous detail file that are not one release
entry at the bottom of the summary.
Warnings: a summary entry found only in an older version's detail file; an ADR over 30 lines.
"""
import argparse
import re
import sys
from pathlib import Path

LINK = re.compile(r"\[[^\]]*\]\(([^)\s]+)\)")
AT_REF = re.compile(r"(?<![\w/@])@([\w./-]+\.md)")
LEAD_DATE_FIRST = re.compile(r"^\*\*(\d{4}-\d{2}-\d{2})\s*·\s*(.+?)\*\*")
LEAD_TITLE_FIRST = re.compile(r"^\*\*(.+?)\*\*\s*\((\d{4}-\d{2}-\d{2})")
# **Release — vX.Y.Z (YYYY-MM-DD)**: the date inside the bold.
LEAD_DATE_INSIDE = re.compile(r"^\*\*(.+?)\s*\((\d{4}-\d{2}-\d{2})\)\*\*")
HEAD_DATE_FIRST = re.compile(r"^## (\d{4}-\d{2}-\d{2})\s*·\s*(.+?)\s*$")
HEAD_TITLE_FIRST = re.compile(r"^## (.+?) \((\d{4}-\d{2}-\d{2})[^)]*\)\s*$")
PLACEHOLDER = "{" * 2
MAX_ENTRIES = 10
ADR_NAME = re.compile(r"^(\d{4})-[a-z0-9][a-z0-9-]*\.md$")
ADR_HEAD = re.compile(r"^# (\d{4}) · .+ \((?:[^)]*?)?\d{4}-\d{2}-\d{2}")
TERM = re.compile(r"^\*\*(.+?)\*\*:\s*$")
ADR_MAX_LINES = 30

errors: list[str] = []
warnings: list[str] = []


def prose_lines(text: str):
    """Yield (lineno, line) outside fenced code, with inline code spans removed."""
    fenced = False
    for n, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith("```"):
            fenced = not fenced
            continue
        if not fenced:
            yield n, re.sub(r"`[^`]*`", "", line)


def norm(title: str) -> str:
    t = title.replace("`", "").lower()
    t = re.sub(r"\s+", " ", t)
    return t.strip(" .:;,")


def check_links(path: Path, root: Path):
    text = path.read_text(encoding="utf-8")
    for n, line in prose_lines(text):
        for target in LINK.findall(line):
            if re.match(r"^[a-z]+:", target) or target.startswith("#"):
                continue
            target = target.split("#", 1)[0]
            if target and not (path.parent / target).exists():
                errors.append(f"{rel(path, root)}:{n}: broken link -> {target}")
        if path.name == "CLAUDE.md":
            for target in AT_REF.findall(line):
                if not (root / target).exists():
                    errors.append(f"{rel(path, root)}:{n}: broken @-include -> {target}")
        if PLACEHOLDER in line:
            errors.append(f"{rel(path, root)}:{n}: template placeholder left in")


def rel(p: Path, root: Path) -> str:
    try:
        return p.relative_to(root).as_posix()
    except ValueError:
        return p.as_posix()


def tree_files(tree: Path):
    """Markdown files of this tree, not descending into nested trees (dirs with a SPEC.md)."""
    out = []
    for p in sorted(tree.rglob("*.md")):
        nested = False
        for parent in p.relative_to(tree).parents:
            if parent != Path(".") and (tree / parent / "SPEC.md").exists():
                nested = True
                break
        if not nested:
            out.append(p)
    return out


def check_index(tree: Path, root: Path, files):
    spec = tree / "SPEC.md"
    if not spec.exists():
        errors.append(f"{rel(tree, root)}: no SPEC.md")
        return
    index = spec.read_text(encoding="utf-8")
    for p in files:
        if p == spec:
            continue
        r = p.relative_to(tree)
        names = {r.as_posix(), r.name} | {d.as_posix() + "/" for d in r.parents if d != Path(".")}
        if not any(name in index for name in names):
            errors.append(f"{rel(spec, root)}: does not mention {r.as_posix()}")
    links = {t.split("#", 1)[0] for t in LINK.findall(index)}
    for p in files:
        r = p.relative_to(tree).as_posix()
        if p.name == "INDEX.md" and r not in links:
            errors.append(f"{rel(spec, root)}: does not link catalogue {r}")
    for sub in sorted(d for d in tree.iterdir() if d.is_dir() and (d / "SPEC.md").exists()):
        if sub.name + "/" not in index:
            errors.append(f"{rel(spec, root)}: does not mention nested tree {sub.name}/")


def summary_entries(impl: Path):
    entries, in_history = [], False
    for n, line in enumerate(impl.read_text(encoding="utf-8").splitlines(), 1):
        if line.startswith("## "):
            in_history = line.startswith("## History")
            continue
        if not in_history or line.startswith(("**Record rule", "**Rules")):
            continue
        m = LEAD_DATE_FIRST.match(line)
        if m:
            entries.append((n, m.group(1), norm(m.group(2))))
            continue
        m = LEAD_TITLE_FIRST.match(line) or LEAD_DATE_INSIDE.match(line)
        if m:
            entries.append((n, m.group(2), norm(m.group(1))))
        elif line.startswith("**"):
            # A bold line in History that is no known lead would escape the count and the match.
            errors.append(f"{impl.as_posix()}:{n}: History lead in no known form: {line[:60]}")
    return entries


def detail_entries(path: Path):
    out = []
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        m = HEAD_DATE_FIRST.match(line)
        if m:
            out.append((n, m.group(1), norm(m.group(2))))
            continue
        m = HEAD_TITLE_FIRST.match(line)
        if m:
            out.append((n, m.group(2), norm(m.group(1))))
    return out


def same(a, b) -> bool:
    return a[1] == b[1] and a[2] == b[2]


def version_key(path: Path):
    """spec_impl_details_v1_1_dev2.md -> ((1, 1, 0), 0, 2); a release sorts after its dev files."""
    parts = path.stem.split("_v", 1)[-1].split("_")
    nums, rel_, dev = [], 1, 0
    for part in parts:
        if part.isdigit():
            nums.append(int(part))
        elif part.startswith("dev") and part[3:].isdigit():
            rel_, dev = 0, int(part[3:])
    return (tuple(nums + [0] * (3 - len(nums))), rel_, dev)


def check_history(tree: Path, root: Path):
    impl = tree / "spec_impl.md"
    if not impl.exists():
        errors.append(f"{rel(tree, root)}: no spec_impl.md")
        return
    head = "\n".join(impl.read_text(encoding="utf-8").splitlines()[:12])
    m = re.search(r"\((history/[^)\s]+\.md)\)", head)
    if not m:
        errors.append(f"{rel(impl, root)}: header links no history/ detail file")
        return
    current = tree / m.group(1)
    if not current.exists():
        errors.append(f"{rel(impl, root)}: current detail file missing: {m.group(1)}")
        return
    summary = summary_entries(impl)
    if len(summary) > MAX_ENTRIES:
        errors.append(f"{rel(impl, root)}: {len(summary)} History entries (max {MAX_ENTRIES}); "
                      f"drop from line {summary[MAX_ENTRIES][0]} down")
    cur = detail_entries(current)
    older = {p: detail_entries(p) for p in sorted((tree / "history").glob("*.md")) if p != current}
    below = [p for p in older if version_key(p) < version_key(current)]
    previous = max(below, key=version_key) if below else None
    positions, carried = [], []
    for entry in summary:
        idx = next((i for i, d in enumerate(cur) if same(entry, d)), None)
        if idx is not None:
            positions.append((idx, entry))
            continue
        where = next((p for p, ds in older.items() if any(same(entry, d) for d in ds)), None)
        if where and where == previous:
            # Allowed: the previous version's release entry, kept until the cap pushes it out.
            warnings.append(f"{rel(impl, root)}:{entry[0]}: entry lives in previous file {where.name}")
            carried.append(entry)
        elif where:
            errors.append(f"{rel(impl, root)}:{entry[0]}: entry lives in {where.name}, older than the previous version")
        else:
            errors.append(f"{rel(impl, root)}:{entry[0]}: no detail entry for '{entry[2]}' ({entry[1]})")
    # The carry-over is one entry, the previous version's release, at the bottom of the summary.
    for entry in carried:
        if len(carried) > 1:
            errors.append(f"{rel(impl, root)}:{entry[0]}: {len(carried)} entries carried over from "
                          f"{previous.name}; only its release entry may stay")
        elif entry is not summary[-1]:
            errors.append(f"{rel(impl, root)}:{entry[0]}: carried-over entry is not at the bottom of the summary")
        elif not entry[2].startswith("release"):
            errors.append(f"{rel(impl, root)}:{entry[0]}: carried-over entry '{entry[2]}' is not a release entry")
    for (i1, e1), (i2, e2) in zip(positions, positions[1:]):
        if i2 < i1:
            errors.append(f"{rel(impl, root)}:{e2[0]}: '{e2[2]}' is out of order against the detail file")


def check_adrs(tree: Path, root: Path):
    d = tree / "adr"
    if not d.is_dir():
        return
    seen = {}
    for p in sorted(d.glob("*.md")):
        m = ADR_NAME.match(p.name)
        if not m:
            errors.append(f"{rel(p, root)}: ADR file name is not NNNN-slug.md")
            continue
        num = m.group(1)
        lines = p.read_text(encoding="utf-8").splitlines()
        head = ADR_HEAD.match(lines[0]) if lines else None
        if num != "0000" and (not head or head.group(1) != num):
            errors.append(f"{rel(p, root)}:1: heading is not '# {num} · <title> (YYYY-MM-DD)'")
        if num in seen:
            errors.append(f"{rel(p, root)}: ADR number {num} also used by {seen[num]}")
        seen[num] = p.name
        if num != "0000" and len([l for l in lines if l.strip()]) > ADR_MAX_LINES:
            warnings.append(f"{rel(p, root)}: ADR over {ADR_MAX_LINES} lines (aim for 10-20)")


SHAPE = re.compile(r"a \*\*Where\*\* head, then ([^)]*)\)")


def check_catalogues(tree: Path, root: Path, files):
    """A catalogue is a directory with an INDEX.md: every file in it has a row there, and each
    follows the shape the INDEX's "Adding a ..." line names ('a **Where** head, then A, B, C')."""
    for index in sorted(p for p in files if p.name == "INDEX.md"):
        d = index.parent
        text = index.read_text(encoding="utf-8")
        linked = {m.group(1).split("#")[0] for m in LINK.finditer(text)}
        m = SHAPE.search(" ".join(text.split()))
        sections = [s.strip() for s in re.split(r",|\band\b", m.group(1)) if s.strip()] if m else []
        if not m:
            errors.append(f"{rel(index, root)}: no shape line ('a **Where** head, then ...')")
        for p in sorted(d.glob("*.md")):
            if p == index:
                continue
            if p.name not in linked:
                errors.append(f"{rel(index, root)}: no row for {p.name}")
            lines = p.read_text(encoding="utf-8").splitlines()
            if not any(l.startswith("**Where.**") for l in lines):
                errors.append(f"{rel(p, root)}: no '**Where.**' head")
            heads = [l[3:].strip() for l in lines if l.startswith("## ")]
            missing = [s for s in sections if s not in heads]
            if missing:
                errors.append(f"{rel(p, root)}: missing section(s) {', '.join(missing)}")
            elif [h for h in heads if h in sections] != sections:
                errors.append(f"{rel(p, root)}: sections out of order (want {', '.join(sections)})")


def check_glossary(tree: Path, root: Path):
    p = tree / "GLOSSARY.md"
    if not p.exists():
        return
    lines = p.read_text(encoding="utf-8").splitlines()
    seen = {}
    for i, line in enumerate(lines):
        m = TERM.match(line)
        if not m:
            continue
        term = m.group(1).strip().lower()
        if term in seen:
            errors.append(f"{rel(p, root)}:{i + 1}: term '{m.group(1)}' already defined at line {seen[term]}")
        seen[term] = i + 1
        nxt = lines[i + 1].strip() if i + 1 < len(lines) else ""
        if not nxt or TERM.match(nxt) or nxt.startswith("#"):
            errors.append(f"{rel(p, root)}:{i + 1}: term '{m.group(1)}' has no definition")


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=".")
    ap.add_argument("trees", nargs="+")
    a = ap.parse_args()
    root = Path(a.root).resolve()
    if (root / "CLAUDE.md").exists():
        check_links(root / "CLAUDE.md", root)
    for t in a.trees:
        tree = (root / t).resolve()
        if not tree.is_dir():
            errors.append(f"{t}: not a directory")
            continue
        files = tree_files(tree)
        for p in files:
            check_links(p, root)
        check_index(tree, root, files)
        check_history(tree, root)
        check_adrs(tree, root)
        check_catalogues(tree, root, files)
        check_glossary(tree, root)
    for w in warnings:
        print("warning:", w)
    for e in errors:
        print("error:", e)
    print(f"audit: {len(errors)} error(s), {len(warnings)} warning(s)")
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
