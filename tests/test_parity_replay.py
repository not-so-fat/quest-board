"""Parity replay test (NOT-1609).

Runs every vendored agent-box parity case (tests/parity/cases) against
the real serve-mode quest service on the SQLite store and asserts the
full replay passes, every coverage row is replayed with accepted and
refused/contrast cases, and accepted-differences.json stays empty.
Also proves the harness detects a seeded regression (hold never
dispatches) by name.
"""
import contextlib
import io
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "tests" / "parity"))

import replay  # noqa: E402


class TestParityReplay(unittest.TestCase):
    def test_every_vendored_case_passes(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = replay.main([])
        text = out.getvalue()
        self.assertEqual(0, rc, text[-4000:])
        # each rule row is listed with its case count
        self.assertIn("cases=", text)
        self.assertIn("0 failing case(s)", text)

    def test_coverage_rows_have_accepted_and_refused(self):
        cases = replay.load_cases()
        coverage = json.loads(
            (replay.PARITY_DIR / "coverage.json").read_text())
        # NOT-1927: R16/R17/R39 had only wait-rule refusals, which now
        # warn instead of refusing (mirrors replay.main and the Node
        # parity replay), so those rows are accepted-only.
        warned_only = ("R16", "R17", "R39")
        for row, spec in (coverage.get("rows") or {}).items():
            with self.subTest(row=row):
                accepted = spec.get("accepted") or []
                refused = spec.get("refused_or_contrast") or []
                self.assertTrue(accepted, row)
                if row not in warned_only:
                    self.assertTrue(refused, row)
                for cid in accepted + refused:
                    self.assertIn(cid, cases)
                    self.assertEqual(row, cases[cid]["row"])

    def test_accepted_differences_empty(self):
        doc = json.loads(
            (replay.PARITY_DIR / "accepted-differences.json").read_text()
            or "[]")
        self.assertEqual([], doc)

    def test_replay_detects_hold_regression(self):
        case = replay.load_cases()["R19-refused-prepare-held-misc"]
        self.assertEqual([], replay.run_case(case))
        failures = replay.run_case(case, disable_hold=True)
        self.assertTrue(failures, "disabled-hold build must fail the case")
        joined = "\n".join(failures)
        # NOT-1622: a held misc row with goal_id "none" is now also
        # ineligible on the missing-goal gate, so disabling hold surfaces
        # as a refusal-code mismatch (invalid_quest) rather than the row
        # wrongly being accepted. Either signal proves detection.
        self.assertTrue(
            "accepted mismatch" in joined
            or "refusal code mismatch" in joined, joined)


if __name__ == "__main__":
    unittest.main()
