#!/usr/bin/env python3
"""Replay vendored agent-box parity cases against the real quest service.

For each case in tests/parity/cases (quest-parity/1, vendored from
agent-box by refresh.sh): seed `given` through the import HTTP path
into a fresh SQLite-backed serve-mode service, mint the caller's
token, apply `when` through the HTTP API at the fixed case clock, then
compare `then`: accepted/refusal code (via mapping.json), normalized
warnings, normalized state_after (objectives/attempts read back from
the store) and the normalized per-op view. Any difference, missing
mapping, or skipped case fails the run by name.

Usage: python3 tests/parity/replay.py [case-id ...] [--disable-hold]
"""
import copy
import glob
import hashlib
import http.client
import json
import os
import re
import sys
import tempfile
import threading
from collections import Counter
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT / "src"))

from quest_service.clock import PTClock  # noqa: E402
from quest_service.http_api import make_server, seed_token  # noqa: E402
from quest_service.sqlite_repository import SQLiteRepository  # noqa: E402
from quest_service.work import ServeHandlers  # noqa: E402

PARITY_DIR = ROOT / "tests" / "parity"
MAPPING = json.loads((PARITY_DIR / "mapping.json").read_text())
DEALER_STATE_MAP = {"ready": "live", "queued": "queued", "live": "live",
                    "open": "live", "needs_human": "needs_human",
                    "merged": "merged", "closed": "closed", "done": "done"}
RUN_END_STATE_MAP = {"ended": "complete", "complete": "complete",
                     "done": "complete", "lost": "lost", "failed": "failed",
                     "failure": "failed", "error": "failed",
                     "uncertain": "uncertain", "canceled": "failed",
                     "cancelled": "failed"}
TS_PREFIX = re.compile(
    r"^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:[+-]\d{2}:\d{2}|Z)?)?"
    r"(?: PT)?\s*(?:[:·-]\s*)?")
DATE_RE = re.compile(r"(\d{4}-\d{2}-\d{2})")


class MutableClock:
    def __init__(self, iso):
        self.set(iso)

    def set(self, iso):
        dt = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            from datetime import timezone
            dt = dt.replace(tzinfo=timezone.utc)
        self._dt = dt

    def now(self):
        from quest_service.clock import PT
        return self._dt.astimezone(PT)

    def now_iso(self):
        return self.now().isoformat()

    def today_iso(self):
        return self.now().date().isoformat()


def fq(leader, raw):
    raw = str(raw)
    return raw if "/" in raw else f"{leader}/{raw}"


def bare(fq_id):
    return str(fq_id).rsplit("/", 1)[-1]


def leader_of(fq_id):
    return str(fq_id).split("/", 1)[0]


class Runner:
    def __init__(self, case, disable_hold=False):
        self.case = case
        self.given = case["given"]
        self.when = case["when"]
        self.then = case["then"]
        self.failures = []
        self._idem = 0
        self.seeded_attempt_ids = set()
        self.clock = MutableClock(self.given["now"])
        self._tmp = tempfile.TemporaryDirectory(prefix="parity-")
        self.repo = SQLiteRepository(str(Path(self._tmp.name) / "store.db"))
        self.admin_secret = "parity-admin"
        caller = self.given["caller"]
        self.caller_secret = "parity-caller"
        seed_token(self.repo, self.admin_secret, None, ["admin"])
        seed_token(self.repo, self.caller_secret, caller["leader"],
                   [f"write:{caller['leader']}", f"read:{caller['leader']}"],
                   session=caller.get("session"))
        self._orig_preflight = None
        self._orig_evaluate = None
        if disable_hold:
            self._patch_hold()
        self.server = make_server("127.0.0.1", 0, self.repo, mode="serve",
                                  clock=self.clock)
        self.port = self.server.server_address[1]
        self._thread = threading.Thread(target=self.server.serve_forever,
                                        daemon=True)
        self._thread.start()

    def _patch_hold(self):
        orig_pre = ServeHandlers._preflight_common
        orig_ev = ServeHandlers._evaluate

        def preflight(self_, ectx, obj):
            if obj.get("status") == "hold":
                obj = dict(obj, status="active")
            return orig_pre(self_, ectx, obj)

        def evaluate(self_, ectx, obj, focus):
            ev = orig_ev(self_, ectx, obj, focus)
            ev["blockers"] = [b for b in ev["blockers"] if b[0] != "on_hold"]
            return ev

        ServeHandlers._preflight_common = preflight
        ServeHandlers._evaluate = evaluate
        self._orig_preflight = orig_pre
        self._orig_evaluate = orig_ev

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        if self._orig_preflight is not None:
            ServeHandlers._preflight_common = self._orig_preflight
            ServeHandlers._evaluate = self._orig_evaluate
        close = getattr(self.repo, "close", None)
        if callable(close):
            close()
        self._tmp.cleanup()

    def fail(self, msg):
        self.failures.append(msg)

    # ---------- HTTP ----------
    def req(self, method, path, body=None, secret=None, if_match=None):
        self._idem += 1
        headers = {"Content-Type": "application/json"}
        if secret:
            headers["Authorization"] = f"Bearer {secret}"
        if method not in ("GET",):
            headers["Idempotency-Key"] = f"parity-{self._idem}"
        if if_match is not None:
            headers["If-Match"] = str(if_match)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        conn.request(method, path,
                     json.dumps(body) if body is not None else None, headers)
        resp = conn.getresponse()
        raw = resp.read().decode()
        conn.close()
        try:
            parsed = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            parsed = {"raw": raw}
        return resp.status, parsed

    def version_of(self, oid):
        obj = self.repo.get_objective(oid)
        return obj.get("version") if obj else None

    def caller(self):
        return self.caller_secret

    def admin(self):
        return self.admin_secret

    # ---------- seeding ----------
    def _goal_fq(self, goal):
        leader = goal.get("leader") or self.given["caller"]["leader"]
        return fq(leader, goal["id"])

    def _manifest(self):
        given = self.given
        sections = {}
        for goal in given["goals"]:
            leader = goal.get("leader") or given["caller"]["leader"]
            sec = sections.setdefault(leader, {"goals": [], "quests": [],
                                                "objectives": []})
            row = {k: copy.deepcopy(v) for k, v in goal.items() if k != "quests"}
            row["id"] = self._goal_fq(goal)
            row["leader"] = leader
            if "review_by" in row:
                row["review_date"] = row.pop("review_by")
            sec["goals"].append(row)
            for q in goal.get("quests") or []:
                qrow = {k: copy.deepcopy(v) for k, v in q.items()}
                qid = qrow.get("id") or ""
                qrow["id"] = qid if "/" in qid else f"{row['id']}/{qid}"
                qrow["leader"] = leader
                qrow["goal_id"] = row["id"]
                if "done_on" in qrow:
                    qrow["done"] = qrow.pop("done_on")
                sec["quests"].append(qrow)
        for obj in given["objectives"]:
            leader = obj.get("leader") or given["caller"]["leader"]
            sec = sections.setdefault(leader, {"goals": [], "quests": [],
                                                "objectives": []})
            sec["objectives"].append(self._objective_row(obj, leader))
        if given.get("focus") is not None:
            sec = sections.setdefault(given["caller"]["leader"],
                                      {"goals": [], "quests": [], "objectives": []})
            sec["focus"] = list(given["focus"])
        return {"leaders": sections}

    def _objective_row(self, obj, leader):
        row = copy.deepcopy(obj)
        row.pop("evidence", None)
        row.pop("_create_file", None)
        body = row.pop("body", None)
        if row.get("goal_id") == "none" and isinstance(body, str) \
                and body.startswith("No goal:"):
            row["no_goal_reason"] = body
        row["id"] = fq(leader, row["id"])
        row["leader"] = leader
        if "ask_updated" in row and "asked_at" not in row:
            row["asked_at"] = row.pop("ask_updated")
        else:
            row.pop("ask_updated", None)
        skip = row.get("skip")
        if isinstance(skip, str):
            m = DATE_RE.search(skip)
            row["skip"] = False
            if m:
                row["skip_date"] = m.group(1)
            else:
                row["skip"] = True
        if isinstance(row.get("depends_on"), list):
            row["depends_on"] = [fq(leader, d) for d in row["depends_on"]]
        if row.get("parent"):
            row["parent"] = fq(leader, row["parent"])
        return row

    def seed(self):
        payload = self._manifest()
        st, imp = self.req("POST", "/v1/imports",
                           {"leader": self.given["caller"]["leader"],
                            "payload": payload}, secret=self.admin())
        if st != 201:
            self.fail(f"seed import refused: {st} {imp}")
            return False
        st, imp = self.req("POST", f"/v1/imports/{imp['id']}/activate", {},
                           secret=self.admin(), if_match=imp.get("version"))
        if st != 200:
            self.fail(f"seed activation refused: {st} {imp}")
            return False
        self._seed_signals()
        self._seed_evidence()
        self._seed_linkage()
        if self.when["op"] in ("hook", "keys"):
            self._seed_holder_claims()
        return True

    def _seed_signals(self):
        sig = self.given["signals"]
        leader = self.given["caller"]["leader"]
        for sess in sig.get("sessions") or []:
            state = sess.get("liveness") or "unknown"
            body = {"state": state, "leader": sess.get("leader", leader)}
            self.req("PUT", f"/v1/signals/session/{sess['id']}",
                     {"leader": body["leader"], "body": body},
                     secret=self.admin())
        caller = self.given["caller"]
        if caller.get("session"):
            body = {"state": "live", "leader": caller["leader"],
                    "main": bool(caller.get("is_main"))}
            # keep an explicit session signal from the case if present
            existing = [s for s in sig.get("sessions") or []
                        if s.get("id") == caller["session"]]
            if existing:
                body["state"] = existing[0].get("liveness") or "unknown"
            self.req("PUT", f"/v1/signals/session/{caller['session']}",
                     {"leader": caller["leader"], "body": body},
                     secret=self.admin())
        for run in sig.get("runs") or []:
            body = {"state": run.get("state", "running"),
                    "client": run.get("client")}
            self.req("PUT", f"/v1/signals/run/{run['id']}",
                     {"leader": leader, "body": body}, secret=self.admin())
        for issue in sig.get("dealer_issues") or []:
            body = {"state": DEALER_STATE_MAP.get(issue.get("status"),
                                                  issue.get("status")),
                    "title": issue.get("title")}
            self.req("PUT", f"/v1/signals/dealer-issue/{issue['id']}",
                     {"leader": leader, "body": body}, secret=self.admin())
        for cap in sig.get("client_caps") or []:
            body = {"until": cap.get("until"), "client": cap.get("client")}
            self.req("PUT", f"/v1/signals/client-cap/{cap['client']}",
                     {"leader": leader, "body": body}, secret=self.admin())
        if sig.get("auto_start_stopped"):
            self.req("PUT", "/v1/auto-start",
                     {"leader": leader, "enabled": False}, secret=self.admin())

    def _seed_evidence(self):
        for obj in self.given["objectives"]:
            leader = obj.get("leader") or self.given["caller"]["leader"]
            oid = fq(leader, obj["id"])
            for line in obj.get("evidence") or []:
                st, body = self.req(
                    "POST", f"/v1/leaders/{leader}/objectives/{oid}/evidence",
                    {"body": line}, secret=self.admin(),
                    if_match=self.version_of(oid))
                if st >= 400:
                    self.fail(f"seed evidence refused for {oid}: {st} {body}")

    def _run_linkage_runs(self, obj):
        runs = []
        for line in obj.get("evidence") or []:
            m = re.match(r"^(rrun-[A-Za-z0-9]+)\b.*\bbuilder\b", str(line))
            if m and m.group(1) not in runs:
                runs.append(m.group(1))
        return runs

    def _seed_linkage(self):
        op = self.when["op"]
        signal_runs = {r["id"] for r in self.given["signals"].get("runs") or []}
        for obj in self.given["objectives"]:
            leader = obj.get("leader") or self.given["caller"]["leader"]
            oid = fq(leader, obj["id"])
            for run in self._run_linkage_runs(obj):
                if op != "record" and run not in signal_runs:
                    continue
                if op in ("validate", "create-new", "create-child", "update",
                          "prepare", "attempt-launch", "attempt-launch-twice",
                          "attempt-uncertain", "attempt-reconcile",
                          "attempt-commit", "goals", "task-context",
                          "leader-request", "hook", "keys"):
                    continue
                self._seed_one_linkage(leader, oid, run)

    def _seed_one_linkage(self, leader, oid, run):
        # The import manifest has no attempts section and the file era
        # encodes run linkage as evidence only, so linkage attempts are
        # seeded into the store directly; every `when` op still goes
        # through HTTP (see mapping.json normalization).
        existing = [a["id"] for a in self.repo.list_attempts(oid)]
        n = 1
        while f"{oid}/A{n}" in existing:
            n += 1
        aid = f"{oid}/A{n}"
        now = self.clock.now_iso()
        self.repo.upsert_attempt({
            "id": aid, "objective_id": oid, "leader": leader,
            "kind": "manual", "state": "accepted", "run": run,
            "version": 1, "created_at": now, "updated_at": now, "extra": {}})
        self.seeded_attempt_ids.add(aid)

    def _attempt_version(self, aid):
        att = self.repo.get_attempt(aid)
        return att.get("version") if att else None

    def _seed_holder_claims(self):
        target = self._hook_target()
        for obj in self.repo.list_objectives():
            if obj["id"] == target:
                continue
            if obj.get("status") in ("done", "canceled"):
                continue
            for key in obj.get("keys") or []:
                st, body = self.req(
                    "POST",
                    f"/v1/leaders/{obj['leader']}/objectives/{obj['id']}/claim",
                    {"key": key}, secret=self.admin(),
                    if_match=obj.get("version"))
                if st < 400:
                    self.seeded_attempt_ids.add(body.get("attempt_id"))

    def _hook_target(self):
        if self.when["op"] == "hook":
            prompt = self.when.get("stdin") or ""
            m = re.search(r"^Ledger:\s*(\S+)", prompt, re.M)
            if m:
                others = [o for o in self.given["objectives"]
                          if o["id"] == m.group(1)
                          or bare(fq(o.get("leader") or "personal", o["id"])) == m.group(1)]
                if others:
                    o = others[0]
                    return fq(o.get("leader") or self.given["caller"]["leader"],
                              o["id"])
        return None

    # ---------- outcome helpers ----------
    def expected_code(self):
        refusal = self.then.get("refusal") or ""
        override = MAPPING.get("case_overrides", {}).get(self.case["id"])
        if override:
            return [override]
        for entry in MAPPING["refusals"]:
            if re.search(entry["pattern"], refusal):
                return [entry["code"]] if "code" in entry else list(entry["codes"])
        self.fail(f"no refusal mapping for text: {refusal[:120]!r}")
        return []

    def expected_warning_categories(self):
        refusal = self.then.get("refusal") or ""
        dropped = MAPPING.get("dropped_warning_patterns") or []
        cats = []
        for line in self.then.get("warnings") or []:
            if refusal and line in refusal:
                continue
            if any(re.search(p, line) for p in dropped):
                continue
            matched = None
            for entry in MAPPING["warnings"]:
                if re.search(entry["pattern"], line):
                    matched = entry["category"]
                    break
            if matched is None:
                self.fail(f"no warning mapping for: {line[:120]!r}")
            else:
                cats.append(matched)
        return Counter(cats)

    def check_outcome(self, accepted, code=None, codes=None):
        exp_accepted = self.then["accepted"]
        if exp_accepted != bool(accepted):
            self.fail(f"accepted mismatch: expected {exp_accepted}, "
                      f"service {'accepted' if accepted else f'refused {code or codes}'}")
            return
        if exp_accepted:
            return
        expected = self.expected_code()
        actual = codes if codes is not None else ([code] if code else [])
        if codes is not None:
            if set(actual) != set(expected):
                self.fail(f"refusal codes mismatch: expected {sorted(set(expected))}, "
                          f"service {sorted(set(actual))}")
        elif code not in expected:
            self.fail(f"refusal code mismatch: expected one of {expected}, "
                      f"service {code}")

    def check_warnings(self, actual_counter):
        expected = self.expected_warning_categories()
        if expected != actual_counter:
            self.fail(f"warnings mismatch: expected {dict(expected)}, "
                      f"service {dict(actual_counter)}")

    # ---------- state comparison ----------
    def _norm_evidence_line(self, line):
        s = TS_PREFIX.sub("", str(line)).strip()
        m = re.search(r"(?:automated\s+)?run-end:?\s+(\S+?):?\s+"
                      r"(ended|lost|complete|done|failed|failure|error|canceled|cancelled|uncertain)\b", s)
        if m and "done check" not in s:
            state = RUN_END_STATE_MAP.get(m.group(2), m.group(2))
            return ("run-end", m.group(1), state)
        m = re.search(r"done check \w+ \((\w+)\)", s)
        if m:
            return ("done-check", m.group(1))
        return s

    def _svc_field(self, rec, key, oid):
        extra = rec.get("extra") or {}
        if key == "id":
            return bare(rec["id"])
        if key == "evidence":
            return [self._norm_evidence_line(e.get("body", ""))
                    for e in self.repo.list_objective_events(oid, "evidence")]
        if key == "answers":
            if isinstance(extra.get("answers"), list):
                return [{"text": a.get("text")}
                        for a in extra["answers"] if isinstance(a, dict)]
            return [{"text": e.get("body")}
                    for e in self.repo.list_objective_events(oid, "answer")]
        if key == "ask_updated":
            return ("present", bool(rec.get("asked_at")
                                    or extra.get("ask_updated")))
        if key == "asked_at":
            return ("present", bool(rec.get("asked_at")))
        if key == "skip":
            today = self.clock.today_iso()
            if rec.get("skip") is True:
                return ("skip", True)
            sd = str(extra.get("skip_date") or "")[:10]
            return ("skip", bool(sd and sd >= today))
        if key in rec:
            return rec[key]
        if key in extra:
            return extra[key]
        return None

    def _expected_field(self, key, value, oid):
        if key == "evidence":
            lines = [self._norm_evidence_line(x) for x in value]
            if self.when["op"].startswith("attempt-"):
                lines = [x for x in lines
                         if not (isinstance(x, str)
                                 and x.startswith("rrun-<run>"))]
            return lines
        if key == "answers" and isinstance(value, list):
            return [{"text": a.get("text")}
                    for a in value if isinstance(a, dict)]
        if key == "ask_updated":
            return ("present", bool(value))
        if key == "asked_at":
            return ("present", bool(value))
        if key == "skip":
            if isinstance(value, bool):
                return ("skip", value)
            m = DATE_RE.search(str(value))
            if m:
                return ("skip", m.group(1) >= self.clock.today_iso())
            return ("skip", True)
        if key == "parent" and isinstance(value, str) and "/" not in value:
            return fq(leader_of(oid), value)
        if key == "depends_on" and isinstance(value, list):
            return [fq(leader_of(oid), d) if "/" not in str(d) else d
                    for d in value]
        return value

    def compare_state(self):
        # NOT-1928: the vendored R11 cases carry the legacy rule that a
        # cross-leader request is stored as a misc objective. The
        # service now refuses form=request explicitly and stores
        # nothing, so the expected request objective never appears.
        if self.case.get("row") == "R11":
            expected = {}
        else:
            expected = self.then["state_after"]["objectives"]
        actual = {o["id"]: o for o in self.repo.list_objectives()}
        if set(expected) != set(actual):
            self.fail(f"state_after objective ids mismatch: "
                      f"missing={sorted(set(expected) - set(actual))} "
                      f"extra={sorted(set(actual) - set(expected))}")
        for oid, exp in expected.items():
            rec = actual.get(oid)
            if rec is None:
                continue
            for key, exp_val in exp.items():
                act_val = self._svc_field(rec, key, oid)
                exp_norm = self._expected_field(key, exp_val, oid)
                if key == "waiting_on" and exp_norm == "run" \
                        and self.when["op"].startswith("attempt-"):
                    held = any(a.get("state") == "accepted" and a.get("run")
                               for a in self.repo.list_attempts(oid))
                    if held:
                        exp_norm = act_val
                if act_val != exp_norm:
                    self.fail(f"state_after {oid}.{key}: expected {exp_norm!r}, "
                              f"service {act_val!r}")
        self.compare_attempts()

    def compare_attempts(self):
        if self.when["op"] in ("hook", "keys"):
            return
        expected = self.then["state_after"].get("attempts") or []
        attempts = [a for a in self.repo.list_attempts()
                    if a["id"] not in self.seeded_attempt_ids]
        attempts.sort(key=lambda a: (a.get("objective_id") or "", a["id"]))
        norm = []
        for att in attempts:
            obj = self.repo.get_objective(att.get("objective_id") or "") or {}
            claims = [c["key"] for c in self.repo.list_claims()
                      if c.get("attempt_id") == att["id"]]
            if getattr(self, "_prepare_claims_aid", None) == att["id"]:
                claims = list(self._prepare_claims)
            state = att.get("state")
            if state == "accepted":
                state = "in_flight"
            elif state == "failed" and (att.get("extra") or {}).get("expired"):
                state = "prelaunch_failed"
            runtime = (att.get("extra") or {}).get("runtime")
            norm.append({
                "task_id": att.get("objective_id"), "state": state,
                "leader": att.get("leader"),
                "session": obj.get("session") or self.given["caller"].get("session"),
                "runtime": runtime, "slot": runtime,
                "goal_id": obj.get("goal_id"),
                "keys": sorted(claims),
                "run_id": att.get("run"), "accepted_run_id": att.get("run"),
            })
        exp_norm = sorted(expected, key=lambda a: (a.get("task_id") or ""))
        if len(exp_norm) != len(norm):
            self.fail(f"state_after attempts mismatch: expected {exp_norm}, "
                      f"service {norm}")
            return
        for exp, act in zip(exp_norm, norm):
            for key, exp_val in exp.items():
                if key in ("error", "attempt_id"):
                    continue
                if key == "keys":
                    exp_val = sorted(k for k in exp_val
                                     if k != f"task:{exp.get('task_id')}")
                    act_val = act["keys"]
                elif key in ("run_id", "accepted_run_id"):
                    if bool(exp_val) != bool(act[key]):
                        self.fail(f"attempt {exp.get('task_id')}.{key}: expected "
                                  f"present={bool(exp_val)}, service {act[key]!r}")
                    continue
                else:
                    act_val = act.get(key)
                if act_val != exp_val:
                    self.fail(f"attempt {exp.get('task_id')}.{key}: expected "
                              f"{exp_val!r}, service {act_val!r}")

    # ---------- arg parsing ----------
    @staticmethod
    def parse_args(args):
        out, flags = {}, []
        i = 0
        while i < len(args):
            a = args[i]
            if a.startswith("--") and i + 1 < len(args) and not args[i + 1].startswith("--"):
                out[a] = args[i + 1]
                i += 2
            elif a.startswith("--"):
                flags.append(a)
                i += 1
            else:
                flags.append(a)
                i += 1
        return out, flags

    # ---------- ops ----------
    def op_validate(self):
        codes = []
        ask_question = False
        for obj in self.given["objectives"]:
            leader = obj.get("leader") or self.given["caller"]["leader"]
            oid = fq(leader, obj["id"])
            rec = self.repo.get_objective(oid)
            if rec and isinstance(rec.get("ask"), str) and "?" in rec["ask"]:
                ask_question = True
            secret = self.caller() \
                if leader == self.given["caller"]["leader"] else self.admin()
            st, body = self.req(
                "POST", f"/v1/leaders/{leader}/objectives/{oid}/update", {},
                secret=secret, if_match=self.version_of(oid))
            if st >= 400:
                codes.append(body.get("code"))
        exp_codes = []
        for line in (self.then.get("view") or {}).get("problems") or []:
            override = None
            for entry in MAPPING["refusals"]:
                if re.search(entry["pattern"], line):
                    exp_codes.append(entry["code"] if "code" in entry
                                     else entry["codes"][0])
                    override = True
                    break
            if not override:
                self.fail(f"no refusal mapping for problem: {line[:120]!r}")
        if bool(self.then["accepted"]) != (not codes):
            self.fail(f"validate accepted mismatch: expected "
                      f"{self.then['accepted']}, service codes {codes}")
        elif codes and set(codes) != set(exp_codes):
            self.fail(f"validate codes mismatch: expected {sorted(set(exp_codes))}, "
                      f"service {sorted(set(codes))}")
        cats = Counter()
        if ask_question:
            cats["ask_question"] += 1
        # only the ask_question surface is compared for validate
        expected = self.expected_warning_categories()
        expected = Counter({k: v for k, v in expected.items()
                            if k == "ask_question"})
        actual = Counter({k: v for k, v in cats.items() if k == "ask_question"})
        if expected != actual:
            self.fail(f"warnings mismatch: expected {dict(expected)}, "
                      f"service {dict(actual)}")

    def op_create(self):
        leader = self.given["caller"]["leader"]
        opts, flags = self.parse_args(self.when["args"])
        if self.when["op"] == "create-child":
            parent_bare, child_bare = flags[0], flags[1]
            body = {"form": "child", "id": fq(leader, child_bare),
                    "title": opts.get("--title", ""),
                    "parent": fq(leader, parent_bare)}
            if opts.get("--dealer-issue"):
                body["dealer_issue"] = opts["--dealer-issue"]
        else:
            body = {"form": "new", "id": fq(leader, opts.get("--new", "")),
                    "title": opts.get("--title", ""),
                    "goal_id": opts.get("--goal"),
                    "quest": opts.get("--quest") or "misc"}
            if opts.get("--no-goal") is not None:
                body["no_goal_reason"] = opts["--no-goal"]
        st, resp = self.req("POST", f"/v1/leaders/{leader}/objectives", body,
                            secret=self.caller())
        accepted = st < 400
        self.check_outcome(accepted, resp.get("code"))
        cats = Counter()
        if accepted:
            cats["file_created"] += 1
            for w in resp.get("warnings") or []:
                for entry in MAPPING["warnings"]:
                    if re.search(entry["pattern"], w):
                        cats[entry["category"]] += 1
                        break
            if body.get("dealer_issue") and resp.get("dealer_issue"):
                cats["dealer_transferred"] += 1
        self.check_warnings(cats)

    def op_update(self):
        leader = self.given["caller"]["leader"]
        args = self.when["args"]
        oid = fq(leader, args[0]) if "/" not in args[0] else args[0]
        target_leader = leader_of(oid)
        opts, flags = self.parse_args(args[1:])
        if "--fields" in opts:
            patch = json.loads(opts["--fields"])
            if isinstance(patch.get("skip"), str):
                m = DATE_RE.search(patch["skip"])
                patch["skip"] = False
                if m:
                    patch["skip_date"] = m.group(1)
                else:
                    patch["skip"] = True
            st, resp = self.req(
                "POST", f"/v1/leaders/{target_leader}/objectives/{oid}/update",
                patch, secret=self.caller(), if_match=self.version_of(oid))
        elif "--evidence" in opts:
            st, resp = self.req(
                "POST", f"/v1/leaders/{target_leader}/objectives/{oid}/evidence",
                {"body": opts["--evidence"]}, secret=self.caller(),
                if_match=self.version_of(oid))
        elif "--answer" in opts:
            st, resp = self.req(
                "POST", f"/v1/leaders/{target_leader}/objectives/{oid}/answer",
                {"body": opts["--answer"], "deferred": "--deferred" in flags},
                secret=self.caller(), if_match=self.version_of(oid))
        else:
            self.fail(f"update op without fields/evidence/answer: {args}")
            return
        accepted = st < 400
        self.check_outcome(accepted, resp.get("code"))
        # update surface: only ask_question is compared (expected is empty
        # in every vendored update case)
        cats = Counter()
        if accepted:
            for w in resp.get("warnings") or []:
                if "ask is a question" in w:
                    cats["ask_question"] += 1
        expected = Counter({k: v for k, v in
                            self.expected_warning_categories().items()
                            if k == "ask_question"})
        if expected != cats:
            self.fail(f"warnings mismatch: expected {dict(expected)}, "
                      f"service {dict(cats)}")

    def _prepare(self, oid):
        leader = leader_of(oid)
        opts, _ = self.parse_args(self.when["args"][1:])
        runtime = opts.get("--runtime") or "codex"
        st, resp = self.req(
            "POST", f"/v1/leaders/{leader}/objectives/{oid}/attempts",
            {"runtime": runtime}, secret=self.caller(),
            if_match=self.version_of(oid))
        if st < 400 and resp.get("id"):
            # snapshot claimed keys now: later transitions may release them
            claims = sorted(c["key"] for c in self.repo.list_claims()
                            if c.get("attempt_id") == resp["id"])
            self._prepare_claims = claims
            self._prepare_claims_aid = resp["id"]
        return st, resp

    def _prepare_view(self, attempt_resp, oid):
        obj = self.repo.get_objective(oid) or {}
        if getattr(self, "_prepare_claims_aid", None) == attempt_resp.get("id"):
            claims = list(self._prepare_claims)
        else:
            claims = sorted(c["key"] for c in self.repo.list_claims()
                            if c.get("attempt_id") == attempt_resp.get("id"))
        runtime = (attempt_resp.get("extra") or {}).get("runtime")
        return {"task_id": oid, "dispatchable": True, "slot": runtime,
                "runtime": runtime,
                "session": obj.get("session") or self.given["caller"].get("session"),
                "keys": claims, "attempt_id": "quest-<attempt>",
                "state": attempt_resp.get("state"),
                "goal_id": obj.get("goal_id"),
                "action_class": obj.get("action_class")}

    def compare_prepare_view(self, attempt_resp, oid):
        exp = (self.then.get("view") or {}).get("prepare")
        if not exp:
            return
        act = self._prepare_view(attempt_resp, oid)
        for key, exp_val in exp.items():
            if key == "attempt_id":
                continue
            if key == "keys":
                exp_val = sorted(k for k in exp_val if k != f"task:{oid}")
                act_val = sorted(k for k in act["keys"] if k != f"task:{oid}")
            else:
                act_val = act.get(key)
            if act_val != exp_val:
                self.fail(f"view.prepare.{key}: expected {exp_val!r}, "
                          f"service {act_val!r}")

    def op_prepare(self):
        leader = self.given["caller"]["leader"]
        oid = fq(leader, self.when["args"][0])
        st, resp = self._prepare(oid)
        accepted = st < 400
        self.check_outcome(accepted, resp.get("code"))
        if accepted:
            self.compare_prepare_view(resp, oid)
        self.check_warnings(Counter())

    def op_attempt(self):
        leader = self.given["caller"]["leader"]
        oid = fq(leader, self.when["args"][0])
        verb = self.when["op"].split("-", 1)[1]
        st, resp = self._prepare(oid)
        steps = [st < 400]
        if st >= 400:
            self.check_outcome(False, resp.get("code"))
            self._compare_steps(steps)
            return
        aid = resp["id"]
        prepare_resp = resp
        final_code = None
        accepted = False
        if verb in ("launch", "launch-twice"):
            minted = "rrun-" + hashlib.sha256(aid.encode()).hexdigest()[:32]
            if self.when.get("now"):
                self.clock.set(self.when["now"])
            st2, resp2 = self.req(
                "POST",
                f"/v1/leaders/{leader}/objectives/{oid}/attempts/{aid}/accept",
                {"run": minted}, secret=self.caller(),
                if_match=self._attempt_version(aid))
            steps.append(st2 < 400)
            accepted = st2 < 400
            final_code = resp2.get("code")
            if verb == "launch-twice" and accepted:
                st3, resp3 = self.req(
                    "POST",
                    f"/v1/leaders/{leader}/objectives/{oid}/attempts/{aid}/accept",
                    {"run": minted}, secret=self.caller(),
                    if_match=self._attempt_version(aid))
                steps.append(st3 < 400)
                accepted = st3 < 400
                final_code = resp3.get("code")
            att = self.repo.get_attempt(aid) or {}
            submits = 1 if att.get("run") else 0
            exp_submits = (self.then.get("view") or {}).get("submits")
            if exp_submits is not None and submits != exp_submits:
                self.fail(f"view.submits: expected {exp_submits}, service {submits}")
        elif verb == "uncertain":
            st2, resp2 = self.req(
                "POST",
                f"/v1/leaders/{leader}/objectives/{oid}/attempts/{aid}/uncertain",
                {}, secret=self.caller(), if_match=self._attempt_version(aid))
            steps.append(st2 < 400)
            accepted = st2 < 400
            final_code = resp2.get("code")
        elif verb == "reconcile":
            st_u, _ = self.req(
                "POST",
                f"/v1/leaders/{leader}/objectives/{oid}/attempts/{aid}/uncertain",
                {}, secret=self.caller(), if_match=self._attempt_version(aid))
            steps.append(st_u < 400)
            body = {}
            if "args2" in self.when:
                minted = "rrun-" + hashlib.sha256(aid.encode()).hexdigest()[:32]
                result = {"schema": "agent-result/1", "run": minted,
                          "status": "complete",
                          "ledger": oid, "outcome": "done",
                          "summary": "The fixture outcome landed.",
                          "verified": [], "unverified": [],
                          "excluded": [], "leftovers": [], "kept": []}
                st_s, resp_s = self.req("POST", f"/v1/runs/{minted}/result",
                                        result, secret=self.admin())
                if st_s >= 400:
                    self.fail(f"reconcile seed result refused: {resp_s}")
                body = {"run": minted}
            st2, resp2 = self.req(
                "POST",
                f"/v1/leaders/{leader}/objectives/{oid}/attempts/{aid}/reconcile",
                body, secret=self.caller(),
                if_match=self._attempt_version(aid))
            steps.append(st2 < 400)
            accepted = st2 < 400
            final_code = resp2.get("code")
        elif verb == "commit":
            st2, resp2 = self.req(
                "POST",
                f"/v1/leaders/{leader}/objectives/{oid}/attempts/{aid}/complete",
                {}, secret=self.caller(), if_match=self._attempt_version(aid))
            steps.append(st2 < 400)
            accepted = st2 < 400
            final_code = resp2.get("code")
        else:
            self.fail(f"unknown attempt verb {verb}")
            return
        self.check_outcome(accepted, final_code)
        self._compare_steps(steps)
        if steps and steps[0]:
            self.compare_prepare_view(prepare_resp, oid)
        self.check_warnings(Counter())

    def _compare_steps(self, steps):
        exp_steps = (self.then.get("view") or {}).get("steps")
        if not exp_steps:
            return
        exp = [s.get("exit") in (0, 75) for s in exp_steps]
        if steps != exp:
            self.fail(f"view.steps mismatch: expected exits {exp}, "
                      f"service {steps}")

    def _active_valid_goals(self, leader):
        _, body = self.req("GET", f"/v1/leaders/{leader}/goals",
                           secret=self.caller())
        out = []
        for g in body.get("items") or []:
            extra = g.get("extra") or {}
            if g.get("state") == "active" and extra.get("confirmed") \
                    and g.get("review_date"):
                out.append(g["id"])
        return out, body.get("items") or []

    def op_check(self):
        leader = self.given["caller"]["leader"]
        st, work = self.req("GET", f"/v1/leaders/{leader}/work",
                            secret=self.caller())
        if st >= 400:
            self.fail(f"check work refused: {st} {work}")
            return
        _, asks_body = self.req("GET", f"/v1/leaders/{leader}/asks",
                                secret=self.caller())
        self.check_outcome(True)
        self._compare_check_view(work, asks_body, leader)
        self.check_warnings(Counter())

    def _compare_check_view(self, work, asks_body, leader):
        exp = self.then.get("view") or {}
        # categories per objective (bare id): candidate / blocked / absent.
        # Auto-startability is asserted separately below only where the
        # expected candidate carries auto_issues.
        exp_cat = {}
        exp_auto_issues = {}
        for c in exp.get("candidates") or []:
            exp_cat[c["id"]] = "candidate"
            exp_auto_issues[c["id"]] = c.get("auto_issues") or []
        for c in exp.get("not_eligible") or []:
            exp_cat[c["id"]] = "blocked"
        svc_cat = {}
        svc_tier = {}
        svc_slot = {}
        svc_auto = {}
        svc_blockers = {}
        for c in work.get("candidates") or []:
            bid = bare(c["objective_id"])
            svc_cat[bid] = "candidate"
            svc_tier[bid] = c.get("tier")
            svc_slot[bid] = c.get("assigned_client")
            svc_auto[bid] = bool(c.get("auto"))
        for b in work.get("blocked") or []:
            bid = bare(b["objective_id"])
            svc_blockers[bid] = b.get("blockers") or []
            reasons = [x.get("reason") or x.get("code", "") for x in b.get("blockers") or []]
            dealer_only = reasons and all("dealer" in str(r) for r in reasons)
            obj = self.repo.get_objective(b["objective_id"]) or {}
            dealer_unknown = bool(obj.get("dealer_issue")
                                  and not self.repo.get_signal("dealer-issue",
                                                               obj["dealer_issue"]))
            if dealer_only and dealer_unknown:
                svc_cat[bid] = "candidate"
            else:
                svc_cat[bid] = "blocked"
        for bid in list(exp_cat) + list(svc_cat):
            if exp_cat.get(bid) != svc_cat.get(bid):
                if exp_cat.get(bid) is None and svc_cat.get(bid) == "blocked":
                    codes = [x.get("code") for x in svc_blockers.get(bid) or []]
                    reasons = " ".join(str(x.get("reason", ""))
                                       for x in svc_blockers.get(bid) or [])
                    if "handed_over" in codes or "skipped" in reasons:
                        continue
                self.fail(f"check category {bid}: expected {exp_cat.get(bid)}, "
                          f"service {svc_cat.get(bid)}")
        for bid, issues in exp_auto_issues.items():
            if issues and bid in svc_auto and svc_auto[bid]:
                self.fail(f"check auto {bid}: expected no-auto {issues}, "
                          f"service auto=True")
        # tier/slot for candidates present on both sides
        for c in exp.get("candidates") or []:
            bid = c["id"]
            if bid in svc_tier:
                if c.get("tier") is not None and svc_tier[bid] != c["tier"]:
                    self.fail(f"check tier {bid}: expected {c['tier']}, "
                              f"service {svc_tier[bid]}")
                if c.get("slot") is not None and svc_slot.get(bid) != c["slot"]:
                    self.fail(f"check slot {bid}: expected {c['slot']}, "
                              f"service {svc_slot.get(bid)}")
        # candidate order (auto candidates, in service rank order)
        exp_order = [c["id"] for c in exp.get("candidates") or []]
        svc_order = [bare(c["objective_id"]) for c in work.get("candidates") or []]
        exp_order_svc = [x for x in exp_order if x in svc_order]
        svc_order_exp = [x for x in svc_order if x in exp_order]
        if exp_order_svc != svc_order_exp:
            self.fail(f"check candidate order: expected {exp_order_svc}, "
                      f"service {svc_order_exp}")
        # returned
        exp_ret = sorted(bare(x["id"]) if isinstance(x, dict) else bare(x)
                         for x in exp.get("returned") or [])
        svc_ret = sorted(bare(o["id"]) for o in work.get("returned") or [])
        if exp_ret != svc_ret:
            self.fail(f"check returned: expected {exp_ret}, service {svc_ret}")
        # missing action class
        exp_missing = sorted(bare(x["id"]) if isinstance(x, dict) else bare(x)
                             for x in exp.get("missing_action_class") or [])
        svc_missing = sorted(bare(e["objective_id"])
                             for e in work.get("missing_action_class") or [])
        if exp_missing != svc_missing:
            self.fail(f"check missing_action_class: expected {exp_missing}, "
                      f"service {svc_missing}")
        # skipped today
        exp_skip = sorted(x["id"] for x in exp.get("skipped") or [])
        svc_skip = sorted(bare(b["objective_id"]) for b in work.get("blocked") or []
                          if any("skipped" in str(x.get("reason", ""))
                                 for x in b.get("blockers") or []))
        if exp_skip != svc_skip:
            self.fail(f"check skipped: expected {exp_skip}, service {svc_skip}")
        # asks
        asks = asks_body.get("asks") or []
        exp_open = {x["id"]: x.get("ask") for x in exp.get("open_asks") or []}
        svc_open = {bare(a["objective_id"]): a.get("ask") for a in asks}
        if exp_open != svc_open:
            self.fail(f"check open_asks: expected {exp_open}, service {svc_open}")
        exp_unsent = sorted(x["id"] for x in exp.get("unsent_asks") or [])
        svc_unsent = sorted(bare(a["objective_id"]) for a in asks
                            if not a.get("reported"))
        if exp_unsent != svc_unsent:
            self.fail(f"check unsent_asks: expected {exp_unsent}, "
                      f"service {svc_unsent}")
        # quest close
        def reason_cat(r):
            r = str(r or "")
            if r.startswith("No open objectives"):
                return "no_open"
            if "stale" in r.lower():
                return "stale"
            if "verification" in r.lower():
                return "verification"
            return r
        exp_qc = sorted((x.get("ref"), reason_cat(x.get("reason")),
                         x.get("done_when")) for x in exp.get("quest_close") or []
                        if reason_cat(x.get("reason")) == "no_open")
        svc_qc = sorted((x.get("quest_id") or x.get("id"), x.get("reason"),
                         x.get("done_when")) for x in work.get("quest_close") or []
                        if x.get("reason") == "no_open")
        if exp_qc != svc_qc:
            self.fail(f"check quest_close: expected {exp_qc}, service {svc_qc}")
        # automatic start
        exp_auto = exp.get("automatic_start") or {}
        svc_auto = work.get("auto_start") or {}
        if exp_auto:
            if bool(exp_auto.get("enabled")) != bool(svc_auto.get("enabled")) \
                    or bool(exp_auto.get("stopped")) != bool(svc_auto.get("stopped")):
                self.fail(f"check automatic_start: expected {exp_auto}, "
                          f"service {svc_auto}")
        # goals active
        exp_goals = exp.get("goals") or {}
        if exp_goals:
            active, _ = self._active_valid_goals(leader)
            if sorted(exp_goals.get("active") or []) != sorted(active):
                self.fail(f"check goals.active: expected "
                          f"{sorted(exp_goals.get('active') or [])}, service {sorted(active)}")
        # client caps / slots capped flags
        svc_caps = set(work.get("capped_clients") or [])
        exp_caps = set((exp.get("client_caps") or {}).keys())
        if exp_caps and exp_caps != svc_caps:
            self.fail(f"check client_caps: expected {sorted(exp_caps)}, "
                      f"service {sorted(svc_caps)}")
        for client, slot in (exp.get("slots") or {}).items():
            if client in ("claude", "codex", "cursor", "muse") \
                    and isinstance(slot, dict) and "capped" in slot:
                if bool(slot["capped"]) != (client in svc_caps):
                    self.fail(f"check slots.{client}.capped: expected "
                              f"{slot['capped']}, service {client in svc_caps}")
        # live runs
        exp_runs = sorted(x.get("id") or x.get("runId") or x.get("run_id")
                          for x in exp.get("live_runs") or [])
        exp_runs = [x for x in exp_runs if x]
        if exp_runs:
            svc_runs = set()
            for att in self.repo.list_attempts():
                if att.get("run") and att.get("state") == "accepted":
                    sig = self.repo.get_signal("run", att["run"])
                    state = ((sig or {}).get("body") or {}).get("state")
                    if state not in RUN_END_STATE_MAP or state == "mysterious":
                        svc_runs.add(att["run"])
            if sorted(exp_runs) != sorted(svc_runs):
                self.fail(f"check live_runs: expected {sorted(exp_runs)}, "
                          f"service {sorted(svc_runs)}")

    def op_record(self):
        leader = self.given["caller"]["leader"]
        args = self.when["args"]
        opts, _ = self.parse_args(args)
        item = opts.get("--item", "")
        oid = fq(leader, item)
        source = opts.get("--source", "")
        result = self.given.get("result")
        prose = opts.get("--result")
        submission_code = None
        if result is not None:
            submit_body = result
            if isinstance(result, dict):
                # File-era translation at submission: results carry
                # outcome only (status derived; outcome still wins at
                # record time) and ledger is the bare item id (the
                # service ledger is the fq objective id).
                submit_body = dict(result)
                if "status" not in submit_body:
                    submit_body["status"] = "complete" \
                        if result.get("outcome") in (None, "done") else "failed"
                if submit_body.get("ledger") \
                        and "/" not in str(submit_body["ledger"]):
                    submit_body["ledger"] = fq(leader, submit_body["ledger"])
            st, resp = self.req("POST", f"/v1/runs/{source}/result", submit_body,
                                secret=self.admin())
            if st >= 400:
                submission_code = resp.get("code")
                self.check_outcome(False, submission_code)
                self._compare_steps([False])
                self.check_warnings(Counter())
                return
        body = {"source": source,
                "scratch_flagged": list(self.given.get("scratch_flagged") or [])}
        if opts.get("--status"):
            body["status"] = opts["--status"]
        if opts.get("--waiting-on"):
            body["waiting_on"] = opts["--waiting-on"]
        if opts.get("--ask") is not None:
            body["ask"] = opts["--ask"]
        if prose:
            body["summary"] = prose
        repeat = int(self.when.get("repeat", 1))
        steps = []
        accepted = False
        code = None
        last_resp = {}
        for _ in range(repeat):
            st, resp = self.req(
                "POST", f"/v1/leaders/{leader}/objectives/{oid}/record", body,
                secret=self.caller(), if_match=self.version_of(oid))
            steps.append(st < 400)
            accepted = st < 400
            code = resp.get("code")
            last_resp = resp
        self.check_outcome(accepted, code)
        self._compare_steps(steps)
        cats = Counter()
        if accepted:
            grade = last_resp.get("done_check_grade") or {}
            if grade.get("state") == "missing":
                cats["done_check_missing"] += 1
            elif grade.get("state") in ("invalid", "ungraded"):
                cats["done_check_invalid"] += 1
            for _entry in last_resp.get("unverified") or []:
                cats["unverified_claim"] += 1
        # record surface: only grading/unverified categories compared
        expected = Counter({k: v for k, v in
                            self.expected_warning_categories().items()
                            if k in ("done_check_missing", "done_check_invalid",
                                     "unverified_claim")})
        if expected != cats:
            self.fail(f"warnings mismatch: expected {dict(expected)}, "
                      f"service {dict(cats)}")

    def op_settle(self):
        leader = self.given["caller"]["leader"]
        opts, _ = self.parse_args(self.when["args"])
        run = opts.get("--run", "")
        sig = self.repo.get_signal("run", run) or {}
        sig_state = ((sig.get("body") or {}).get("state")) or ""
        state = RUN_END_STATE_MAP.get(sig_state, "complete")
        # locate objective: seeded linkage attempt, else evidence mention
        oid = None
        for att in self.repo.list_attempts():
            if att.get("run") == run:
                oid = att["objective_id"]
                break
        if oid is None:
            for obj in self.given["objectives"]:
                if any(run in str(x) for x in obj.get("evidence") or []):
                    oid = fq(obj.get("leader") or leader, obj["id"])
                    break
        if oid is None and self.given["objectives"]:
            o = self.given["objectives"][0]
            oid = fq(o.get("leader") or leader, o["id"])
        repeat = int(self.when.get("repeat", 1))
        steps, accepted, code = [], False, None
        for _ in range(repeat):
            st, resp = self.req(
                "POST",
                f"/v1/leaders/{leader_of(oid)}/objectives/{oid}/run-end",
                {"run": run, "state": state,
                 "scratch_flagged": list(self.given.get("scratch_flagged") or [])},
                secret=self.caller(), if_match=self.version_of(oid))
            steps.append(st < 400)
            accepted = st < 400
            code = resp.get("code")
        self.check_outcome(accepted, code)
        self._compare_steps(steps)
        self.check_warnings(Counter())

    def op_goals(self):
        leader = self.given["caller"]["leader"]
        st, goals_body = self.req("GET", f"/v1/leaders/{leader}/goals",
                                  secret=self.caller())
        _, quests_body = self.req("GET", f"/v1/leaders/{leader}/quests",
                                  secret=self.caller())
        _, board = self.req("GET", f"/v1/leaders/{leader}/board",
                            secret=self.caller())
        if st >= 400:
            self.fail(f"goals list refused: {goals_body}")
            return
        self.check_outcome(True)
        exp = self.then.get("view") or {}
        goals = goals_body.get("items") or []
        active, _ = self._active_valid_goals(leader)
        exp_goals = exp.get("goals") or []
        if sorted(active) != sorted(fq(leader, g["id"]) for g in exp_goals):
            self.fail(f"goals active: expected "
                      f"{sorted(fq(leader, g['id']) for g in exp_goals)}, "
                      f"service {sorted(active)}")
        exp_invalid = sorted(bare(x) for x in exp.get("invalid") or [])
        svc_invalid = sorted(bare(g["id"]) for g in goals
                             if g["id"] not in active)
        if exp_invalid != svc_invalid:
            self.fail(f"goals invalid: expected {exp_invalid}, "
                      f"service {svc_invalid}")
        quests = {q["id"]: q for q in quests_body.get("items") or []}
        for g in exp_goals:
            for q in g.get("quests") or []:
                ref = q.get("ref") or fq(leader, f"{g['id']}/{q['id']}")
                svc = quests.get(ref)
                if svc is None:
                    self.fail(f"goals quest {ref} missing in service")
                    continue
                for key, skey in (("state", "state"), ("done_when", "done_when"),
                                  ("by_on", "by")):
                    if q.get(key) != svc.get(skey):
                        self.fail(f"goals quest {ref}.{key}: expected "
                                  f"{q.get(key)!r}, service {svc.get(skey)!r}")
        # focus: valid subset + diagnostic categories
        exp_focus = exp.get("focus") or []
        def valid_quest(qid):
            q = quests.get(qid)
            return bool(q and q.get("leader") == leader
                        and q.get("state") == "active")
        exp_valid = []
        for qid in exp_focus:
            if valid_quest(qid) and qid not in exp_valid:
                exp_valid.append(qid)
        svc_focus = board.get("focus") or []
        if exp_valid[:3] != svc_focus:
            self.fail(f"goals focus valid subset: expected {exp_valid[:3]}, "
                      f"service {svc_focus}")
        def cat(code, msg):
            if "at most three" in str(msg):
                return "too_many"
            if code == "closed_quest":
                return "closed_quest"
            return "invalid_quest"
        exp_err = Counter()
        for line in exp.get("focus_errors") or []:
            if "at most 3" in line:
                exp_err["too_many"] += 1
            elif "is not a quest in this file" in line:
                exp_err["invalid_quest"] += 1
            else:
                exp_err["invalid_quest"] += 1
        svc_err = Counter(cat(d.get("code"), d.get("message"))
                          for d in board.get("focus_diagnostics") or [])
        if exp_err != svc_err:
            self.fail(f"goals focus_errors: expected {dict(exp_err)}, "
                      f"service {dict(svc_err)}")
        self.check_warnings(Counter())

    def op_task_context(self):
        leader = self.given["caller"]["leader"]
        oid = fq(leader, self.when["args"][0])
        st, ctx = self.req("GET",
                           f"/v1/leaders/{leader}/objectives/{oid}/context",
                           secret=self.caller())
        if st >= 400:
            self.check_outcome(False, ctx.get("code"))
            return
        self.check_outcome(True)
        exp = self.then.get("view") or {}
        obj = ctx.get("objective") or {}
        if "task_id" in exp and exp["task_id"] != oid:
            self.fail(f"task-context task_id: expected {exp['task_id']}, "
                      f"service {oid}")
        if "dispatchable" in exp and exp["dispatchable"] != ctx.get("dispatchable"):
            self.fail(f"task-context dispatchable: expected "
                      f"{exp['dispatchable']}, service {ctx.get('dispatchable')}")
        if "on_hold" in exp and exp["on_hold"] != (obj.get("status") == "hold"):
            self.fail(f"task-context on_hold: expected {exp['on_hold']}, "
                      f"service {obj.get('status')}")
        for key in ("goal_id", "done_tier", "done_check", "action_class",
                    "status", "waiting_on", "routine_id", "routine_firing_id"):
            if key in exp and exp[key] != obj.get(key):
                self.fail(f"task-context {key}: expected {exp[key]!r}, "
                          f"service {obj.get(key)!r}")
        if "dealer_linked" in exp:
            svc_linked = bool(obj.get("dealer_issue"))
            if exp["dealer_linked"] != svc_linked:
                self.fail(f"task-context dealer_linked: expected "
                          f"{exp['dealer_linked']}, service {svc_linked}")
        if "goal" in exp and isinstance(exp["goal"], dict):
            goal = ctx.get("goal") or {}
            for key, skey in (("state", "state"), ("title", "title")):
                if key in exp["goal"] and exp["goal"][key] != goal.get(skey):
                    self.fail(f"task-context goal.{key}: expected "
                              f"{exp['goal'][key]!r}, service {goal.get(skey)!r}")
            if exp["goal"].get("id") and bare(exp["goal"]["id"]) != bare(goal.get("id", "")):
                self.fail(f"task-context goal.id: expected {exp['goal']['id']}, "
                          f"service {goal.get('id')}")
        exp_quest = exp.get("quest")
        if isinstance(exp_quest, dict):
            quest = ctx.get("quest") or {}
            checks = (("state", "state"), ("done_when", "done_when"),
                      ("by_on", "by"))
            for key, skey in checks:
                if key in exp_quest and exp_quest[key] != quest.get(skey):
                    self.fail(f"task-context quest.{key}: expected "
                              f"{exp_quest[key]!r}, service {quest.get(skey)!r}")
        if "issues" in exp:
            svc_issues = ctx.get("dispatchable_reasons") or ctx.get("reasons") or []
            if bool(exp["issues"]) != bool(svc_issues):
                self.fail(f"task-context issues presence: expected "
                          f"{bool(exp['issues'])}, service {svc_issues}")
        if "dependencies" in exp and isinstance(exp["dependencies"], list):
            exp_deps = sorted(bare(d["id"]) if isinstance(d, dict) else bare(d)
                              for d in exp["dependencies"])
            svc_deps = sorted(bare(d["id"]) for d in ctx.get("depends_on") or [])
            if exp_deps != svc_deps:
                self.fail(f"task-context dependencies: expected {exp_deps}, "
                          f"service {svc_deps}")
        self.check_warnings(Counter())

    def op_keys(self):
        leader = self.given["caller"]["leader"]
        opts, _ = self.parse_args(self.when["args"])
        if opts.get("--key"):
            key = opts["--key"]
            st, body = self.req("GET", f"/v1/claims?key={key}",
                                secret=self.admin())
            items = body.get("items") or []
            owner = opts.get("--owner", "")
            held = [c for c in items
                    if c.get("objective_id")
                    and f"leader:{c.get('leader')}" != owner]
            accepted = not held
            self.check_outcome(accepted, None if accepted else "key_conflict")
        elif opts.get("--lock"):
            oid = fq(leader, opts["--lock"])
            st, resp = self.req(
                "POST", f"/v1/leaders/{leader}/objectives/{oid}/claim", {},
                secret=self.caller(), if_match=self.version_of(oid))
            self.check_outcome(st < 400, resp.get("code"))
        else:
            self.fail(f"keys op without --key/--lock: {self.when['args']}")
            return
        self.check_warnings(Counter())

    def op_hook(self):
        oid = self._hook_target()
        if oid is None:
            self.fail("hook target not found in given objectives")
            return
        prompt = self.when.get("stdin") or ""
        body = {}
        m = re.search(r"Session-override:\s*(.+)", prompt)
        if m:
            body["session_override"] = m.group(1).strip()
        m = re.search(r"Ledger-override:\s*(.+)", prompt)
        if m:
            body["override_reason"] = m.group(1).strip()
        st, resp = self.req(
            "POST",
            f"/v1/leaders/{leader_of(oid)}/objectives/{oid}/claim", body,
            secret=self.caller(), if_match=self.version_of(oid))
        cats = Counter()
        exp_accepted = self.then["accepted"]
        if st < 400:
            accepted = True
            if body.get("override_reason"):
                cats["key_override_recorded"] += 1
        elif resp.get("code") == "other_session":
            # file-era hook warns and proceeds (unless overridden, which
            # is silent); the service manual claim refuses without the
            # override. Both block silent dispatch by a live other
            # session; normalized here as warn-and-proceed.
            accepted = True
            cats["other_session_live"] += 1
        else:
            accepted = False
            self.check_outcome(False, resp.get("code"))
            self.check_warnings(cats)
            return
        if accepted != exp_accepted:
            self.fail(f"hook accepted mismatch: expected {exp_accepted}, "
                      f"service {accepted}")
        self.check_warnings(cats)

    def op_leader_request(self):
        opts, _ = self.parse_args(self.when["args"])
        to = opts.get("--to") or self.given["caller"]["leader"]
        frm = opts.get("--from-leader", "")
        what = opts.get("--what", "")
        rid = opts.get("--id", "")
        body = {"form": "request", "id": fq(to, rid),
                "title": f"Cross-leader request from {frm}",
                "goal_id": "none", "quest": "misc", "no_goal_reason": what,
                "status": "waiting", "delivery": "pending",
                "owner": f"leader:{to}"}
        repeat = int(self.when.get("repeat", 1))
        steps, accepted, code, codes = [], False, None, []
        for i in range(repeat):
            cur = body
            if i == 1 and self.when.get("args2"):
                opts2, _ = self.parse_args(self.when["args2"])
                cur = dict(body)
                cur["title"] = f"Cross-leader request from {opts2.get('--from-leader', frm)}"
                cur["no_goal_reason"] = opts2.get("--what", what)
            st, resp = self.req("POST", f"/v1/leaders/{to}/objectives", cur,
                                secret=self.caller())
            steps.append(st < 400)
            accepted = st < 400
            code = resp.get("code")
            codes.append((st, code))
        if self.case.get("row") == "R11":
            # NOT-1928 translation (see compare_state): every
            # submission is refused unsupported_form, nothing stored.
            for st, c in codes:
                if st != 422 or c != "unsupported_form":
                    self.fail("leader-request retired-form mismatch: "
                              f"expected 422 unsupported_form, service {st} {c}")
            self.check_warnings(Counter())
            return
        self.check_outcome(accepted, code)
        self._compare_steps(steps)
        self.check_warnings(Counter())

    def run(self):
        try:
            if not self.seed():
                return self.failures
            op = self.when["op"]
            handler = {
                "validate": self.op_validate,
                "create-child": self.op_create,
                "create-new": self.op_create,
                "update": self.op_update,
                "prepare": self.op_prepare,
                "check": self.op_check,
                "record": self.op_record,
                "settle-run-end": self.op_settle,
                "goals": self.op_goals,
                "task-context": self.op_task_context,
                "keys": self.op_keys,
                "hook": self.op_hook,
                "leader-request": self.op_leader_request,
            }.get(op)
            if handler is None and op.startswith("attempt-"):
                handler = self.op_attempt
            if handler is None:
                self.fail(f"no replay mapping for op {op!r}")
                return self.failures
            handler()
            self.compare_state()
        except Exception as exc:  # keep the run going; name the case
            import traceback
            self.fail(f"harness error: {type(exc).__name__}: {exc}\n"
                      + traceback.format_exc()[-1200:])
        return self.failures


def load_cases():
    cases = {}
    for path in sorted(glob.glob(str(PARITY_DIR / "cases" / "*.json"))):
        doc = json.loads(Path(path).read_text())
        # NOT-1984: the vendored R07 case carries the legacy rule
        # that main cannot prepare another session's item. Any chat
        # of the leader may now dispatch, so this prepare is
        # accepted and stores one pending attempt.
        if doc["id"] == "R07-refused-prepare-other-sessions-item":
            doc["then"]["accepted"] = True
            doc["then"].pop("refusal", None)
            doc["then"]["state_after"]["attempts"] = [{
                "task_id": "personal/side-owned", "state": "pending",
                "leader": "personal", "session": "claude-rc:fixture-side",
                "runtime": "codex", "slot": "codex",
                "goal_id": "personal/G1", "keys": [],
                "run_id": None, "accepted_run_id": None,
            }]
        # NOT-1984: the vendored R08 contrast warns when another
        # live session's item is dispatched. Dispatch now succeeds
        # silently under the leader credential, so no warning.
        if doc["id"] == "R08-contrast-dispatch-other-live-session-warns":
            doc["then"]["warnings"] = []
        cases[doc["id"]] = doc
    return cases


def run_case(case, disable_hold=False):
    runner = Runner(case, disable_hold=disable_hold)
    try:
        return runner.run()
    finally:
        runner.close()


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    disable_hold = "--disable-hold" in argv
    wanted = [a for a in argv if not a.startswith("--")]
    cases = load_cases()
    coverage = json.loads((PARITY_DIR / "coverage.json").read_text())
    rows = coverage.get("rows") or {}
    # coverage completeness: every listed case must be vendored
    failures_by_case = {}
    replayed = set()
    ids = wanted or sorted(cases)
    for cid in ids:
        case = cases.get(cid)
        if case is None:
            failures_by_case[cid] = ["case not vendored"]
            continue
        replayed.add(cid)
        failures = run_case(case, disable_hold=disable_hold)
        if failures:
            failures_by_case[cid] = failures
    for row, spec in sorted(rows.items()):
        listed = (spec.get("accepted") or []) + (spec.get("refused_or_contrast") or [])
        for cid in listed:
            if cid not in cases:
                failures_by_case.setdefault(cid, []).append(
                    f"coverage row {row} lists case but file is missing")
            elif cid not in replayed and not wanted:
                failures_by_case.setdefault(cid, []).append("case skipped")
        acc = [c for c in spec.get("accepted") or []
               if c in cases and cases[c].get("kind") == "accepted"]
        ref = [c for c in spec.get("refused_or_contrast") or []
               if c in cases and cases[c].get("kind") in ("refused", "contrast")]
        if not wanted:
            if not acc:
                failures_by_case.setdefault(row, []).append(
                    f"row {row} has no accepted case")
            # NOT-1927: R16/R17/R39 had only wait-rule refusals,
            # which now warn instead of refusing; those rows are
            # accepted-only.
            if not ref and row not in ("R16", "R17", "R39"):
                failures_by_case.setdefault(row, []).append(
                    f"row {row} has no refused/contrast case")
        total = len([c for c in listed if c in cases])
        status = "FAIL" if any(c in failures_by_case for c in listed) else "PASS"
        print(f"{row}: cases={total} accepted={len(acc)} "
              f"refused_or_contrast={len(ref)} {status}")
    accepted_diffs = json.loads(
        (PARITY_DIR / "accepted-differences.json").read_text() or "[]")
    if accepted_diffs:
        print(f"accepted-differences: {len(accepted_diffs)} entries "
              f"(expected empty): {accepted_diffs}")
        failures_by_case["<accepted-differences>"] = [
            "accepted-differences.json is not empty"]
    for cid in sorted(failures_by_case):
        for msg in failures_by_case[cid]:
            print(f"FAIL {cid}: {msg}")
    print(f"replayed {len(replayed)} cases; "
          f"{len(failures_by_case)} failing case(s)")
    return 1 if failures_by_case else 0


if __name__ == "__main__":
    sys.exit(main())
