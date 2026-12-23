"""Fixtures for audit.py's History checks. Run: python -I test_audit.py (stdlib only)."""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

AUDIT = Path(__file__).with_name("audit.py")

SPEC = "# Index\n\n[spec_impl.md](spec_impl.md), history/\n"
CUR = "history/spec_impl_details_v1_2.md"


def tree(tmp: Path, history: str, details: dict[str, str]) -> Path:
    t = tmp / "memory"
    (t / "history").mkdir(parents=True)
    (t / "SPEC.md").write_text(SPEC, encoding="utf-8")
    (t / "spec_impl.md").write_text(
        f"# Impl\n\nCurrent: v1.2, [details]({CUR})\n\n## History (summary)\n\n"
        f"**Rules:** /bookkeep\n\n{history}\n", encoding="utf-8")
    for name, body in details.items():
        (t / "history" / name).write_text(body, encoding="utf-8")
    return t


def run(t: Path) -> str:
    r = subprocess.run([sys.executable, "-I", str(AUDIT), "--root", str(t.parent), "memory"],
                       capture_output=True, text=True, encoding="utf-8")
    return r.stdout


class History(unittest.TestCase):
    def check(self, history, details):
        with tempfile.TemporaryDirectory() as d:
            return run(tree(Path(d), history, details))

    def test_clean(self):
        out = self.check("**Step 2 — b** (2026-01-02)\n- x\n\n**Step 1 — a** (2026-01-01)\n- y",
                         {"spec_impl_details_v1_2.md": "## Step 2 — b (2026-01-02)\n\n## Step 1 — a (2026-01-01)\n"})
        self.assertIn("0 error(s), 0 warning(s)", out)

    def test_release_lead_with_date_inside_bold_is_counted(self):
        out = self.check("**Release — v1.2.0 (2026-01-03)**\n- tag",
                         {"spec_impl_details_v1_2.md": "## Release — v1.2.0 (2026-01-03)\n"})
        self.assertIn("0 error(s)", out)

    def test_cap_counts_release_leads(self):
        leads = "\n\n".join(f"**Release — v1.2.{i} (2026-01-{i + 1:02d})**" for i in range(11))
        heads = "".join(f"## Release — v1.2.{i} (2026-01-{i + 1:02d})\n" for i in range(11))
        out = self.check(leads, {"spec_impl_details_v1_2.md": heads})
        self.assertIn("11 History entries", out)

    def test_unknown_bold_lead_is_an_error(self):
        out = self.check("**Step 1 — a, 2026-01-01**\n- x", {"spec_impl_details_v1_2.md": ""})
        self.assertIn("no known form", out)

    def test_title_must_match_exactly(self):
        out = self.check("**Step 1 — a longer title** (2026-01-01)",
                         {"spec_impl_details_v1_2.md": "## Step 1 — a longer (2026-01-01)\n"})
        self.assertIn("no detail entry", out)

    def test_previous_file_is_a_warning_older_is_an_error(self):
        details = {"spec_impl_details_v1_2.md": "",
                   "spec_impl_details_v1_1.md": "## Release — v1.1.0 (2026-01-01)\n",
                   "spec_impl_details_v1_0.md": "## Release — v1.0.0 (2025-12-01)\n",
                   "spec_impl_details_v1_1_dev2.md": ""}
        out = self.check("**Release — v1.1.0 (2026-01-01)**", details)
        self.assertIn("previous file spec_impl_details_v1_1.md", out)
        self.assertIn("0 error(s)", out)
        out = self.check("**Release — v1.0.0 (2025-12-01)**", details)
        self.assertIn("older than the previous version", out)

    def test_out_of_order(self):
        out = self.check("**Step 1 — a** (2026-01-01)\n\n**Step 2 — b** (2026-01-02)",
                         {"spec_impl_details_v1_2.md": "## Step 2 — b (2026-01-02)\n\n## Step 1 — a (2026-01-01)\n"})
        self.assertIn("out of order", out)

    def test_carry_over_must_be_one_release_entry_at_the_bottom(self):
        details = {"spec_impl_details_v1_2.md": "## Step 1 — a (2026-01-02)\n",
                   "spec_impl_details_v1_1.md": "## Release — v1.1.0 (2026-01-01)\n## Step 9 — z (2025-12-31)\n"}
        out = self.check("**Step 1 — a** (2026-01-02)\n\n**Release — v1.1.0 (2026-01-01)**", details)
        self.assertIn("0 error(s)", out)
        out = self.check("**Release — v1.1.0 (2026-01-01)**\n\n**Step 1 — a** (2026-01-02)", details)
        self.assertIn("not at the bottom", out)
        out = self.check("**Step 1 — a** (2026-01-02)\n\n**Step 9 — z** (2025-12-31)", details)
        self.assertIn("is not a release entry", out)
        out = self.check("**Release — v1.1.0 (2026-01-01)**\n\n**Step 9 — z** (2025-12-31)", details)
        self.assertIn("2 entries carried over", out)


INDEX = ("# Catalogue\n\n**Adding one:** a new one gets a file with the same sections\n"
         "(a **Where** head, then Design, Invariants, Tests) and a row here.\n\n| [a](a.md) | x |\n")
GOOD = "# A\n\n**Where.** `src/a.cpp`.\n\n## Design\n\n## Invariants\n\n## Tests\n"


class Catalogue(unittest.TestCase):
    def check(self, files):
        with tempfile.TemporaryDirectory() as d:
            t = tree(Path(d), "", {"spec_impl_details_v1_2.md": ""})
            (t / "SPEC.md").write_text(SPEC + "[arch/INDEX.md](arch/INDEX.md)\n", encoding="utf-8")
            (t / "arch").mkdir()
            for name, body in files.items():
                (t / "arch" / name).write_text(body, encoding="utf-8")
            return run(t)

    def test_clean(self):
        self.assertIn("0 error(s)", self.check({"INDEX.md": INDEX, "a.md": GOOD}))

    def test_spec_must_link_the_index(self):
        with tempfile.TemporaryDirectory() as d:
            t = tree(Path(d), "", {"spec_impl_details_v1_2.md": ""})
            (t / "SPEC.md").write_text(SPEC + "Topics under arch/.\n", encoding="utf-8")
            (t / "arch").mkdir()
            (t / "arch" / "INDEX.md").write_text(INDEX, encoding="utf-8")
            (t / "arch" / "a.md").write_text(GOOD, encoding="utf-8")
            self.assertIn("does not link catalogue arch/INDEX.md", run(t))

    def test_unindexed_file(self):
        self.assertIn("no row for b.md", self.check({"INDEX.md": INDEX, "a.md": GOOD, "b.md": GOOD}))

    def test_no_where_head(self):
        self.assertIn("no '**Where.**' head",
                      self.check({"INDEX.md": INDEX, "a.md": GOOD.replace("**Where.**", "Where:")}))

    def test_missing_and_misordered_sections(self):
        self.assertIn("missing section(s) Invariants",
                      self.check({"INDEX.md": INDEX, "a.md": GOOD.replace("## Invariants\n", "")}))
        swapped = "# A\n\n**Where.** x\n\n## Invariants\n\n## Design\n\n## Tests\n"
        self.assertIn("out of order", self.check({"INDEX.md": INDEX, "a.md": swapped}))


if __name__ == "__main__":
    unittest.main()
