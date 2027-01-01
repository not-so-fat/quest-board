"""Work view, claims and automatic admission (NOT-1601).

Serve-mode rules written against the ``Repository`` interface only.
Amended rules (2026-12-28) win over the original ticket text:

* claims carry no token and there is no release endpoint / 900 s timeout:
  ``claim`` opens a manual attempt, ``attempts`` an automatic one; a key
  claim belongs to its attempt, then to the run that attempt's ``accept``
  records, and ends when the attempt fails or expires unaccepted after
  3600 s, when its run ends (``/run-end``), or when the item closes;
* the acting session comes from the caller's token, ``GET /work`` takes
  no ``session``/``main`` parameter, and verified-main comes from the
  session signal;
* there is no quarantine and no legacy fields (``quest_hold``, ``next``,
  ``heavy``, ``weight`` are ignored if present in ``extra``);
* ``GET /work`` carries an empty ``quest_close`` list (NOT-1602 fills it);
* ``returned`` lists only visible review rows whose current attempt has
  a stored result; other review rows stay visible in candidates/groups
  but are not returns (NOT-1624).

Signal bodies are facts pushed via ``PUT /v1/signals/{kind}/{key}``:
run ``{state}``, session ``{state, main}``, dealer-issue ``{state}``,
client-cap ``{until, ...}``.  A missing signal is ``unknown`` and is
marked as such in the work view; a stale (past ``until``) client-cap is
known-but-expired and ignored.
"""
import copy
import re
import threading
from datetime import datetime, timedelta, timezone

from .errors import ApiError
from .settle import write_warnings

ATTEMPT_TTL_SECONDS = 3600
FALLBACK_CLIENTS = ["codex", "cursor", "muse", "claude"]
ANY_CLIENT_ORDER = ["codex", "claude"]
TERMINAL_RUN_STATES = {"complete", "completed", "done", "failed", "failure",
                       "canceled", "cancelled", "ended", "error"}
LIVE_RUN_STATES = {"running", "live", "pending", "accepted", "uncertain",
                   "active", "in-flight", "inflight", "queued", "open"}
GONE_STATES = {"gone", "dead", "confirmed_gone", "confirmed-gone", "ended",
               "canceled", "cancelled"}
DATE_RE = re.compile(r"(\d{4}-\d{2}-\d{2})")


# ---------- small helpers ----------

def _clean(record):
    return {k: v for k, v in copy.deepcopy(record or {}).items()
            if not k.startswith("_")}


def _parse_dt(value):
    if value is None:
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return datetime.fromtimestamp(value, tz=timezone.utc)
    if isinstance(value, datetime):
        return value
    text = str(value).strip()
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        m = DATE_RE.search(text)
        if not m:
            return None
        try:
            dt = datetime.strptime(m.group(1), "%Y-%m-%d")
        except ValueError:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _parse_date(value):
    if not value:
        return None
    m = DATE_RE.search(str(value))
    if not m:
        return None
    try:
        return datetime.strptime(m.group(1), "%Y-%m-%d").date()
    except ValueError:
        return None


def _id_date(oid):
    m = DATE_RE.search(oid or "")
    return m.group(1) if m else None


def _next_aid(existing_ids, oid):
    n = 1
    nums = set()
    prefix = oid + "/A"
    for raw in existing_ids:
        m = re.match(r"^" + re.escape(prefix) + r"(\d+)$", raw or "")
        if m:
            nums.add(int(m.group(1)))
    while n in nums:
        n += 1
    return f"{prefix}{n}"


def _tokens(title):
    return set(re.findall(r"[a-z0-9]+", (title or "").lower()))


def _title_overlap(a, b):
    ta, tb = _tokens(a), _tokens(b)
    if not ta or not tb:
        return 0.0
    inter = len(ta & tb)
    jaccard = inter / len(ta | tb)
    overlap = inter / min(len(ta), len(tb))
    return max(jaccard, overlap)


def _signal_body(signal):
    body = (signal or {}).get("body") or {}
    return body if isinstance(body, dict) else {}


def _signal_state(signal):
    body = _signal_body(signal)
    state = body.get("state") or body.get("status") or body.get("phase")
    return str(state).lower() if state else None


def _exhausted_by_numbers(body):
    used = body.get("used", body.get("usage_used", body.get("used_units")))
    limit = body.get("limit", body.get("usage_limit", body.get("limit_units")))
    if used is None or limit is None:
        return False
    try:
        used = float(used)
        limit = float(limit)
    except (TypeError, ValueError):
        return False
    return limit > 0 and used >= limit


# ---------- NOT-1913 finished_open helpers ----------
# Mirrors runtime/src/work.mjs: instants compare as datetimes and
# render as whole-second ISO-8601 UTC; signal freshness does not
# apply to this list (a day-old terminal signal is exactly a missed
# completion), and settlement's own evidence lines never clear a row.

_FINISHED_TERMINAL_RUN_STATES = TERMINAL_RUN_STATES | {"lost"}
_TIME_PART_RE = re.compile(r"[T ]\d{1,2}:\d{2}")


def _fmt_utc(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_settlement_evidence(ev):
    # Settlement marks its own evidence lines with a recorded origin
    # at write time; the leader evidence endpoint accepts arbitrary
    # text, so wording never decides this (a leader line reading
    # "run-end review pending" still clears its row).
    if not isinstance(ev, dict):
        return False
    extra = ev.get("extra") if isinstance(ev.get("extra"), dict) else {}
    return (ev.get("origin") == "settlement"
            or ev.get("_origin") == "settlement"
            or extra.get("origin") == "settlement")


def _event_dt(ev):
    extra = ev.get("extra") if isinstance(ev.get("extra"), dict) else {}
    return _parse_dt(ev.get("at") or ev.get("created_at")
                     or extra.get("date") or ev.get("date"))


def _result_dt(rec):
    if not isinstance(rec, dict):
        return None
    result = rec.get("result") if isinstance(rec.get("result"), dict) else {}
    extra = rec.get("extra") if isinstance(rec.get("extra"), dict) else {}
    return _parse_dt(rec.get("received_at") or rec.get("stored_at")
                     or rec.get("created_at") or rec.get("at")
                     or result.get("received_at")
                     or result.get("completed_at") or result.get("at")
                     or extra.get("received_at") or extra.get("date"))


def _is_newer_than_raw(asked_raw, other_raw):
    asked_dt, other_dt = _parse_dt(asked_raw), _parse_dt(other_raw)
    both_timed = (
        isinstance(asked_raw, str) and isinstance(other_raw, str)
        and _TIME_PART_RE.search(asked_raw)
        and _TIME_PART_RE.search(other_raw))
    if asked_dt is not None and other_dt is not None and both_timed:
        return other_dt > asked_dt
    asked_date, other_date = _parse_date(asked_raw), _parse_date(other_raw)
    return bool(asked_date and other_date and other_date > asked_date)


def _answer_raw(ans):
    if isinstance(ans, str):
        return ans
    if not isinstance(ans, dict):
        return None
    extra = ans.get("extra") if isinstance(ans.get("extra"), dict) else {}
    return ans.get("at") or ans.get("created_at") or extra.get("date") \
        or ans.get("date")


def has_recorded_owner_yes(quest):
    # NOT-1932: a quest carries a recorded owner yes when
    # `owner_yes` holds an answer (object, bare string, or legacy
    # true). The yes is a notice only — never a gate.
    if not isinstance(quest, dict):
        return False
    yes = quest.get("owner_yes")
    if isinstance(yes, str):
        return bool(yes.strip())
    if yes is True:
        return True
    if isinstance(yes, dict):
        answer = yes.get("answer", yes.get("owner_quote"))
        return isinstance(answer, str) and bool(answer.strip())
    return False


# ---------- evaluation context (one consistent read) ----------

class _Ctx:
    def __init__(self, repo, clock):
        self.repo = repo
        self.clock = clock
        self.today = clock.today_iso()
        self.now_dt = _parse_dt(clock.now_iso())
        self.objectives = repo.list_objectives()
        self.by_id = {o["id"]: o for o in self.objectives}
        self.goals = {g["id"]: g for g in repo.list_goals()}
        self.quests = {q["id"]: q for q in repo.list_quests()}
        self.attempts = repo.list_attempts()
        self.attempts_by_id = {a["id"]: a for a in self.attempts}
        self.attempts_by_obj = {}
        for a in self.attempts:
            self.attempts_by_obj.setdefault(a.get("objective_id"), []).append(a)
        self.claims = repo.list_claims()
        # Authoritative stored results, keyed by run (for `returned`).
        # Repositories without a list_results implementation fall back
        # to get_result(run) in _result_for_run.
        self.results_by_run = {}
        self._results_listed = False
        try:
            listed = repo.list_results()
        except Exception:
            listed = None
        if listed is not None:
            self._results_listed = True
            for rec in listed:
                if isinstance(rec, dict) and rec.get("run") is not None:
                    self.results_by_run[rec["run"]] = rec
        signals = repo.list_signals()
        self.signals_by_kind = {}
        for s in signals:
            self.signals_by_kind.setdefault(s.get("kind"), []).append(s)
        self.run_signals = {s["key"]: s for s in self.signals_by_kind.get("run", [])}
        self.session_signals = {s["key"]: s for s in self.signals_by_kind.get("session", [])}
        focus_rec = None
        self.capped_clients = self._capped_clients()
        self.evidence_ids = set()
        # NOT-1913: capture every objective event once (evidence,
        # answers) plus per-objective read errors, mirroring the
        # Node snapshot: an objective whose events cannot be read is
        # named in diagnostics instead of silently reading clean.
        self.objective_events = []
        self.events_by_obj = {}
        self.event_errors = []
        for o in self.objectives:
            try:
                events = repo.list_objective_events(o["id"]) or []
            except Exception as exc:
                self.event_errors.append(
                    {"objective_id": o["id"], "message": str(exc)})
                events = []
            self.objective_events.extend(events)
            self.events_by_obj.setdefault(o["id"], []).extend(events)
            if any(isinstance(ev, dict) and ev.get("kind") == "evidence"
                   for ev in events):
                self.evidence_ids.add(o["id"])
            if (o.get("extra") or {}).get("evidence"):
                self.evidence_ids.add(o["id"])
        try:
            self.journal_events = repo.list_events() or []
            self.journal_error = None
        except Exception as exc:
            # A failed journal read makes finished_open partial
            # (leader touches may be missing); get_work names the
            # cause in diagnostics instead of silently losing them.
            self.journal_events = []
            self.journal_error = str(exc)

    def _capped_clients(self):
        capped = set()
        for s in self.signals_by_kind.get("client-cap", []):
            body = _signal_body(s)
            client = s.get("key") or body.get("client")
            if not client:
                continue
            until_raw = (body.get("until") or body.get("capped_until")
                         or body.get("until_at") or body.get("blocked_until"))
            if until_raw is not None:
                until_dt = _parse_dt(until_raw)
                if until_dt is not None and self.now_dt is not None and until_dt > self.now_dt:
                    capped.add(client)
                # a date-only until today-or-future also caps for today
                elif until_dt is not None and _parse_date(until_raw) is not None \
                        and str(until_raw)[:10] >= self.today and len(str(until_raw)) <= 10:
                    capped.add(client)
                continue
            # no until: an explicit cap fact caps until replaced;
            # used >= limit exhausts the plan window the same way
            # (mirrors work.mjs exhaustedByNumbers)
            if body.get("cap") is not None or body.get("capped") or body.get("disabled") \
                    or body.get("slots") == 0 or _signal_state(s) in ("capped", "full", "blocked", "exhausted") \
                    or _exhausted_by_numbers(body):
                capped.add(client)
        return capped

    # -- signals
    def session_signal(self, session_id):
        if not session_id:
            return None
        direct = self.session_signals.get(session_id)
        if direct:
            return direct
        for s in self.signals_by_kind.get("session", []):
            body = _signal_body(s)
            if session_id in (body.get("session"), body.get("id"), body.get("key")):
                return s
        return None

    def session_is_main(self, session_id):
        sig = self.session_signal(session_id)
        if not sig:
            return False
        body = _signal_body(sig)
        return bool(body.get("main") or body.get("is_main")
                    or body.get("verified_main") or body.get("is_verified_main")
                    or body.get("role") == "main")

    def session_confirmed_gone(self, session_id):
        sig = self.session_signal(session_id)
        if not sig:
            return False
        body = _signal_body(sig)
        if body.get("confirmed_gone") or body.get("gone_confirmed"):
            return True
        if body.get("gone") is True:
            return True
        return _signal_state(sig) in GONE_STATES

    def session_is_live(self, session_id):
        sig = self.session_signal(session_id)
        if not sig:
            return False
        if self.session_confirmed_gone(session_id):
            return False
        state = _signal_state(sig)
        if state in LIVE_RUN_STATES or state == "live":
            return True
        body = _signal_body(sig)
        return bool(body.get("alive") or body.get("live"))

    def focus_for(self, leader):
        rec = self.repo.get_focus(leader)
        return list(rec.get("focus") or []) if rec else []

    def auto_start_rec(self, leader):
        rec = self.repo.get_setting("auto_start", leader)
        if rec is None:
            return {"leader": leader, "enabled": True, "version": 1}
        return rec

    # -- attempts / claims / runs
    def attempt_expired(self, attempt):
        if not attempt or attempt.get("state") not in ("pending", "uncertain"):
            return False
        created = _parse_dt(attempt.get("created_at") or attempt.get("updated_at"))
        if created is None or self.now_dt is None:
            return False
        return (self.now_dt - created).total_seconds() > ATTEMPT_TTL_SECONDS

    def unresolved_attempts(self, objective_id):
        out = []
        for a in self.attempts_by_obj.get(objective_id, []):
            if a.get("state") in ("pending", "uncertain") and not self.attempt_expired(a):
                out.append(a)
            elif a.get("state") == "accepted":
                out.append(a)
        return out

    def run_ended(self, run, objective=None):
        if not run:
            return False
        if objective:
            last = (objective.get("extra") or {}).get("last_run_end") or {}
            if isinstance(last, dict) and last.get("run") == run:
                return True
        sig = self.run_signals.get(run)
        if sig:
            return _signal_state(sig) in TERMINAL_RUN_STATES
        return False

    def linked_runs(self, obj):
        runs = []
        for a in self.attempts_by_obj.get(obj["id"], []):
            if a.get("run") and a.get("run") not in runs:
                runs.append(a["run"])
        for c in self.claims:
            if c.get("objective_id") == obj["id"] and c.get("run") and c["run"] not in runs:
                runs.append(c["run"])
        extra = obj.get("extra") or {}
        for field in ("run", "last_run", "current_run"):
            if extra.get(field) and extra[field] not in runs:
                runs.append(extra[field])
        return runs

    def run_inflight(self, obj):
        """(inflight_runs, unknown_runs)"""
        inflight, unknown = [], []
        for run in self.linked_runs(obj):
            if self.run_ended(run, obj):
                continue
            sig = self.run_signals.get(run)
            if sig is None:
                unknown.append(run)
                inflight.append(run)
            else:
                inflight.append(run)
        return inflight, unknown

    def _result_for_run(self, run):
        if run is None:
            return None
        rec = self.results_by_run.get(run)
        if rec is not None or self._results_listed:
            return rec
        try:
            return self.repo.get_result(run)
        except Exception:
            return None

    @staticmethod
    def _result_matches_attempt(rec, attempt_id):
        """A stored result submitted for this attempt before its accept
        stamped the run on it (mirrors reconcileAttempt's matching)."""
        if not attempt_id:
            return False
        if rec.get("run") == attempt_id:
            return True
        extra = rec.get("extra") or {}
        result = rec.get("result") or {}
        if not isinstance(result, dict):
            result = {}
        return attempt_id in (
            extra.get("idempotency_key"), extra.get("attempt_id"),
            result.get("idempotency_key"), result.get("attempt_id"))

    def has_current_result(self, obj):
        """True when the objective's current attempt has a stored result.

        The current attempt is the latest attempt for the objective (the
        same ordering settle uses for its latest run, NOT-1602); a result
        belonging to any earlier attempt is obsolete and does not count.
        With no attempts, only a stored result that itself names this
        objective (or its last run-end / claim run) links the two.
        """
        attempts = self.attempts_by_obj.get(obj["id"], [])
        if attempts:
            latest = attempts[-1]
            for rec in self.results_by_run.values():
                if self._result_matches_attempt(rec, latest.get("id")):
                    return True
            if self._result_for_run(latest.get("run")) is not None:
                return True
            for claim in self.claims:
                if claim.get("objective_id") != obj["id"]:
                    continue
                if claim.get("attempt_id") != latest.get("id"):
                    continue
                if self._result_for_run(claim.get("run")) is not None:
                    return True
            return False
        for rec in self.results_by_run.values():
            result = rec.get("result") or {}
            if not isinstance(result, dict):
                continue
            extra = rec.get("extra") or {}
            if obj["id"] in (result.get("ledger"), result.get("objective_id"),
                             extra.get("objective_id")):
                return True
        last_end = (obj.get("extra") or {}).get("last_run_end") or {}
        if isinstance(last_end, dict) \
                and self._result_for_run(last_end.get("run")) is not None:
            return True
        for claim in self.claims:
            if claim.get("objective_id") == obj["id"] \
                    and self._result_for_run(claim.get("run")) is not None:
                return True
        return False

    def claim_active(self, claim):
        obj = self.by_id.get(claim.get("objective_id"))
        if obj is not None and obj.get("status") in ("done", "canceled"):
            return False
        attempt = self.attempts_by_id.get(claim.get("attempt_id") or "")
        if attempt:
            if attempt.get("state") in ("failed", "complete"):
                return False
            if attempt.get("state") in ("pending", "uncertain") and self.attempt_expired(attempt):
                return False
            run = claim.get("run") or attempt.get("run")
            if run and self.run_ended(run, obj):
                return False
            return True
        run = claim.get("run")
        if run and self.run_ended(run, obj):
            return False
        return True

    def active_claims(self):
        return [c for c in self.claims if self.claim_active(c)]

    # -- dealer
    def dealer_info(self, obj):
        field = obj.get("dealer_issue")
        matched = []
        for s in self.signals_by_kind.get("dealer-issue", []):
            body = _signal_body(s)
            if s.get("key") in (field, obj["id"]) or field and s.get("key") == field \
                    or body.get("objective_id") == obj["id"] \
                    or (field and body.get("dealer_issue") == field) \
                    or (field and body.get("issue") == field):
                matched.append(s)
        states = [_signal_state(s) for s in matched]
        dealer_terminal = TERMINAL_RUN_STATES | {"merged", "closed", "done",
                                                 "gone", "confirmed_gone",
                                                 "confirmed-gone"}
        terminal = bool(matched) and all(s in dealer_terminal for s in states)
        # live dealer states block a fresh start; a matched non-terminal
        # state outside the live set (e.g. needs_human: the dealer handed
        # the work back) keeps the item listed but never auto-starts it
        live = any(s is None or s in LIVE_RUN_STATES for s in states)
        linked = bool(field or matched)
        # a terminal dealer signal clears the link; a bare field with no
        # signal is an unknown-but-linked fact and blocks (fail closed)
        blocks = linked and (live or not matched)
        unknown = bool(field and not matched)
        return {"linked": linked, "blocks_fresh": bool(blocks and not terminal),
                "live": live, "unknown": unknown, "terminal": terminal,
                "signals": matched}

    # -- dependencies
    def dep_reasons(self, obj):
        reasons = []
        # cycle detection over the dependency graph reachable from obj
        visiting, seen = [], set()

        def visit(node_id):
            if node_id in visiting:
                reasons.append(f"depends_on cycle detected at {node_id}")
                return
            if node_id in seen:
                return
            seen.add(node_id)
            visiting.append(node_id)
            node = self.by_id.get(node_id)
            if node:
                for dep in node.get("depends_on") or []:
                    visit(dep)
            visiting.pop()

        for dep in obj.get("depends_on") or []:
            visit(dep)
        for dep_id in obj.get("depends_on") or []:
            dep = self.by_id.get(dep_id)
            if dep is None:
                reasons.append(f"depends_on {dep_id} missing")
            elif dep.get("status") == "canceled":
                reasons.append(f"depends_on {dep_id} invalid (canceled)")
            elif dep.get("status") != "done":
                reasons.append(f"depends_on {dep_id} not done")
            elif dep_id not in self.evidence_ids:
                reasons.append(f"depends_on {dep_id} done without evidence")
        # dedupe, preserve order
        out = []
        for r in reasons:
            if r not in out:
                out.append(r)
        return out

    # -- NOT-1913 finished-but-open (mirrors work.mjs) --
    def linked_results(self, obj):
        runs = set(self.linked_runs(obj))
        attempt_ids = {a.get("id")
                       for a in self.attempts_by_obj.get(obj["id"], [])}
        out = []
        for rec in self.results_by_run.values():
            if not isinstance(rec, dict):
                continue
            result = rec.get("result") if isinstance(
                rec.get("result"), dict) else {}
            extra = rec.get("extra") if isinstance(
                rec.get("extra"), dict) else {}
            keys = (extra.get("idempotency_key"), extra.get("attempt_id"),
                    result.get("idempotency_key"), result.get("attempt_id"))
            if rec.get("run") in runs or rec.get("run") in attempt_ids \
                    or any(k in runs or k in attempt_ids for k in keys) \
                    or result.get("run") in runs \
                    or result.get("run") in attempt_ids \
                    or obj["id"] in (rec.get("objective_id"),
                                     extra.get("objective_id"),
                                     result.get("objective_id")):
                out.append(rec)
        return out

    def finished_run_end_dt(self, obj):
        cands = []
        last = (obj.get("extra") or {}).get("last_run_end")
        if isinstance(last, dict):
            dt = _parse_dt(last.get("at"))
            if dt is not None:
                cands.append(dt)
        for run in self.linked_runs(obj):
            sig = self.run_signals.get(run)
            if sig is not None \
                    and _signal_state(sig) in _FINISHED_TERMINAL_RUN_STATES:
                dt = _parse_dt(sig.get("observed_at"))
                if dt is not None:
                    cands.append(dt)
            rec = self._result_for_run(run)
            if rec is not None:
                dt = _result_dt(rec)
                if dt is not None:
                    cands.append(dt)
        for rec in self.linked_results(obj):
            dt = _result_dt(rec)
            if dt is not None:
                cands.append(dt)
        return max(cands) if cands else None

    def run_ended_finished(self, run, obj):
        if not run:
            return False
        last = (obj.get("extra") or {}).get("last_run_end")
        if isinstance(last, dict) and last.get("run") == run:
            return True
        sig = self.run_signals.get(run)
        if sig is not None \
                and _signal_state(sig) in _FINISHED_TERMINAL_RUN_STATES:
            return True
        return self._result_for_run(run) is not None

    def live_attempt_finished(self, obj):
        for a in self.attempts_by_obj.get(obj["id"], []):
            if a.get("state") in ("pending", "uncertain") \
                    and not self.attempt_expired(a):
                return True
            if a.get("state") == "accepted":
                if not a.get("run") \
                        or not self.run_ended_finished(a.get("run"), obj):
                    return True
        return False

    def dealer_done_dt(self, obj):
        # dealer_done is only the signal for the objective's own
        # dealer_issue: a signal keyed by (or naming) the objective
        # id that dealer_info also matches for dispatch counts here
        # only when it actually names that dealer_issue.
        field = obj.get("dealer_issue")
        if not field:
            return None
        cands = []
        for s in self.signals_by_kind.get("dealer-issue", []):
            body = _signal_body(s)
            if not (s.get("key") == field
                    or body.get("dealer_issue") == field
                    or body.get("issue") == field):
                continue
            if _signal_state(s) not in ("done", "merged"):
                continue
            body = _signal_body(s)
            for v in (s.get("observed_at"), body.get("done_at"),
                      body.get("merged_at"), body.get("completed_at"),
                      body.get("at")):
                dt = _parse_dt(v)
                if dt is not None:
                    cands.append(dt)
                    break
        return max(cands) if cands else None

    def owner_answer_dt(self, obj):
        if any(e.get("objective_id") == obj["id"] for e in self.event_errors):
            return None
        # No concrete-ask gate: the normal answer write clears the
        # stored ask when it records the answer (service.py
        # answerObjective), so requiring one here would drop
        # exactly the rows this reason exists for. The ask time
        # survives as asked_at (falling back to the ask_updated
        # stamp the answer write leaves), and a row still needs an
        # answer newer than that ask time — an objective that was
        # never asked has no ask time and no row.
        asked = obj.get("asked_at") \
            or (obj.get("extra") or {}).get("ask_updated")
        if asked is None:
            return None
        raws = []
        for ev in self.events_by_obj.get(obj["id"], []):
            if isinstance(ev, dict) and ev.get("kind") == "answer":
                raws.append(_answer_raw(ev))
        for source in ((obj.get("extra") or {}).get("answers"),
                       obj.get("answers")):
            for ans in source or []:
                raws.append(_answer_raw(ans))
        cands = []
        for raw in raws:
            if raw is not None and _is_newer_than_raw(asked, raw):
                dt = _parse_dt(raw)
                if dt is not None:
                    cands.append(dt)
        return max(cands) if cands else None

    def leader_touch_dt(self, obj, include_answers=True):
        cands = []
        for ev in self.events_by_obj.get(obj["id"], []):
            if not isinstance(ev, dict):
                continue
            if ev.get("kind") == "evidence" \
                    and not _is_settlement_evidence(ev):
                dt = _event_dt(ev)
                if dt is not None:
                    cands.append(dt)
            elif ev.get("kind") == "answer" and include_answers:
                dt = _event_dt(ev)
                if dt is not None:
                    cands.append(dt)
        for je in self.journal_events:
            if not isinstance(je, dict) or je.get("entity_id") != obj["id"]:
                continue
            if je.get("type") in ("objective.updated", "objective.recorded") \
                    or (include_answers and je.get("type") == "objective.answer"):
                dt = _parse_dt(je.get("at"))
                if dt is not None:
                    cands.append(dt)
        for v in (obj.get("updated_at"), (obj.get("extra") or {}).get("updated_at")):
            dt = _parse_dt(v)
            if dt is not None:
                cands.append(dt)
        return max(cands) if cands else None

    def touched_at_or_after(self, obj, since_dt, include_answers=True):
        touch = self.leader_touch_dt(obj, include_answers)
        return touch is not None and touch >= since_dt

    def quest_closed_dt(self, quest):
        # NOT-1932: when a quest closed (done or dropped), for the
        # quest_closed finished-but-open row. Journal close events
        # are the primary fact; stored close dates cover older rows.
        # The quest's own update stamp is never a close fact: an
        # unrelated edit to a closed quest must not move `since` or
        # restore a row a leader touch already dismissed. Newest wins.
        cands = []

        def push(v):
            dt = _parse_dt(v)
            if dt is not None:
                cands.append(dt)

        def push_date(v):
            d = _parse_date(v)
            if d is not None:
                cands.append(datetime(d.year, d.month, d.day,
                                      tzinfo=timezone.utc))
            else:
                push(v)

        for je in self.journal_events:
            if not isinstance(je, dict) or je.get("entity_id") != quest.get("id"):
                continue
            if je.get("type") in ("quest.closed", "quest.dropped"):
                push(je.get("at"))
        extra = quest.get("extra") or {}
        push_date(quest.get("done"))
        push_date(extra.get("closed_date"))
        push_date(extra.get("done_date"))
        return max(cands) if cands else None

    def finished_objective_rows(self, obj):
        if obj.get("status") in ("done", "canceled"):
            return []
        obj_quest = None
        if obj.get("quest") and obj.get("quest") != "misc":
            obj_quest = self.quests.get(obj.get("quest"))
        # NOT-1932: a paused quest stays off the finished-but-open
        # list entirely — neither as a quest nor through its
        # objectives. Resume restores rows from stored facts.
        if obj_quest is not None and obj_quest.get("state") == "paused":
            return []
        rows = []

        def add(reason, dt, detail):
            rows.append({"kind": "objective", "id": obj["id"],
                         "reason": reason, "_dt": dt, "detail": detail})

        run_dt = self.finished_run_end_dt(obj)
        if run_dt is not None and not self.touched_at_or_after(obj, run_dt):
            add("run_ended", run_dt,
                f"a run ended for {obj['id']} and it is still open")
        dealer_dt = self.dealer_done_dt(obj)
        if dealer_dt is not None \
                and not self.touched_at_or_after(obj, dealer_dt):
            add("dealer_done", dealer_dt,
                f"dealer signal says done or merged for {obj['id']} "
                "and it is still open")
        answer_dt = self.owner_answer_dt(obj)
        if answer_dt is not None and not self.touched_at_or_after(
                obj, answer_dt, include_answers=False):
            add("owner_answered", answer_dt,
                f"owner answered {obj['id']} and it is still open")
        check_date = _parse_date(obj.get("check_by"))
        today = _parse_date(self.today)
        if check_date is not None and today is not None \
                and check_date <= today:
            since_dt = datetime(check_date.year, check_date.month,
                                check_date.day, tzinfo=timezone.utc)
            if not self.touched_at_or_after(obj, since_dt):
                add("wait_date_passed", since_dt,
                    f"check_by passed for {obj['id']} and it is still open")
        # NOT-1932: an open objective on a closed quest (done or
        # dropped) is finished-but-open for leader action.
        if obj_quest is not None \
                and obj_quest.get("state") in ("done", "dropped"):
            closed_dt = self.quest_closed_dt(obj_quest)
            if closed_dt is not None \
                    and not self.touched_at_or_after(obj, closed_dt):
                add("quest_closed", closed_dt,
                    f"{obj['id']} is open on closed quest {obj_quest['id']}")
        return rows

    def quest_close_dt(self, obj):
        cands = []
        extra = obj.get("extra") or {}
        for v in (extra.get("done_date"), extra.get("done_at"),
                  extra.get("closed_at"), extra.get("canceled_at"),
                  extra.get("cancelled_at"), obj.get("updated_at"),
                  extra.get("updated_at")):
            dt = _parse_dt(v)
            if dt is not None:
                cands.append(dt)
        for je in self.journal_events:
            if not isinstance(je, dict) or je.get("entity_id") != obj["id"]:
                continue
            body = je.get("body") if isinstance(
                je.get("body"), dict) else {}
            if je.get("type") == "objective.recorded" \
                    and body.get("status") in ("done", "canceled"):
                dt = _parse_dt(je.get("at"))
                if dt is not None:
                    cands.append(dt)
            elif je.get("type") == "objective.interrupted_grade" \
                    and body.get("outcome") == "done":
                dt = _parse_dt(je.get("at"))
                if dt is not None:
                    cands.append(dt)
        return max(cands) if cands else None

    def quest_creation_dt(self, quest):
        extra = quest.get("extra") or {}
        preferred = []
        for v in (quest.get("created_at"), extra.get("created_at"),
                  extra.get("date")):
            dt = _parse_dt(v)
            if dt is not None:
                preferred.append(dt)
        for je in self.journal_events:
            if isinstance(je, dict) and je.get("entity_id") == quest.get("id") \
                    and je.get("type") == "quest.created":
                dt = _parse_dt(je.get("at"))
                if dt is not None:
                    preferred.append(dt)
        for h in extra.get("history") or []:
            dt = _parse_dt(h.get("at")) if isinstance(h, dict) else None
            if dt is not None:
                preferred.append(dt)
        if preferred:
            return min(preferred)
        rest = []
        for v in (quest.get("updated_at"), extra.get("updated_at")):
            dt = _parse_dt(v)
            if dt is not None:
                rest.append(dt)
        return min(rest) if rest else None

    def quest_touch_dt(self, quest):
        cands = []
        for je in self.journal_events:
            if not isinstance(je, dict) \
                    or je.get("entity_id") != quest.get("id") \
                    or je.get("type") != "quest.updated":
                continue
            # NOT-1932: a pause/resume/reopen transition write (its
            # fields carry `state`) is the leader changing
            # eligibility, not dismissing the row — resume restores
            # finished-but-open eligibility from the stored facts.
            body = je.get("body") if isinstance(je.get("body"), dict) else {}
            if "state" in (body.get("fields") or []):
                continue
            dt = _parse_dt(je.get("at"))
            if dt is not None:
                cands.append(dt)
        return max(cands) if cands else None

    def finished_quest_rows(self, quest):
        state = quest.get("state") or "active"
        if state != "active":
            return []
        rows = []
        in_quest = [o for o in self.objectives
                    if o.get("leader") == quest.get("leader")
                    and o.get("quest") == quest.get("id")]
        open_objs = [o for o in in_quest
                     if o.get("status") not in ("done", "canceled")]

        def named_wait(o):
            waiting = o.get("waiting_on")
            waiting = str(waiting).strip().lower() \
                if waiting is not None else None
            return (waiting not in (None, "", "none")
                    or bool(str(o.get("check_by") or "").strip()))

        idle = not open_objs or all(
            not self.live_attempt_finished(o) and not named_wait(o)
            for o in open_objs)
        if idle:
            cands = []
            for o in in_quest:
                if o.get("status") in ("done", "canceled"):
                    dt = self.quest_close_dt(o)
                    if dt is not None:
                        cands.append(dt)
                dt = self.finished_run_end_dt(o)
                if dt is not None:
                    cands.append(dt)
            since_dt = max(cands) if cands \
                else self.quest_creation_dt(quest)
            if since_dt is None:
                acts = []
                for o in in_quest:
                    for v in (o.get("updated_at"),
                              (o.get("extra") or {}).get("updated_at")):
                        dt = _parse_dt(v)
                        if dt is not None:
                            acts.append(dt)
                    for a in self.attempts_by_obj.get(o["id"], []):
                        for v in (a.get("created_at"), a.get("updated_at")):
                            dt = _parse_dt(v)
                            if dt is not None:
                                acts.append(dt)
                since_dt = min(acts) if acts else self.now_dt
            if since_dt is not None:
                touch = self.quest_touch_dt(quest)
                if touch is None or touch < since_dt:
                    rows.append({
                        "kind": "quest", "id": quest["id"],
                        "reason": "quest_idle", "_dt": since_dt,
                        "detail": f"quest {quest['id']} is idle and still open"})
        by_date = _parse_date(quest.get("by"))
        today = _parse_date(self.today)
        if by_date is not None and today is not None and by_date < today:
            since_dt = datetime(by_date.year, by_date.month, by_date.day,
                                tzinfo=timezone.utc) \
                + timedelta(days=1)
            touch = self.quest_touch_dt(quest)
            if touch is None or touch < since_dt:
                rows.append({
                    "kind": "quest", "id": quest["id"],
                    "reason": "quest_past_date", "_dt": since_dt,
                    "detail": f"quest {quest['id']} is past its by date "
                              "and still open"})
        return rows

    def finished_open(self, visible, leader):
        rows = []
        for o in visible:
            rows.extend(self.finished_objective_rows(o))
        for q in self.quests.values():
            if q.get("leader") == leader:
                rows.extend(self.finished_quest_rows(q))
        rows.sort(key=lambda r: (r["_dt"], r["id"], r["reason"]))
        return [{"kind": r["kind"], "id": r["id"], "reason": r["reason"],
                 "since": _fmt_utc(r["_dt"]), "detail": r["detail"]}
                for r in rows]

    def other_open_key_holders(self, obj):
        holders = []
        my_keys = set(obj.get("keys") or [])
        if not my_keys:
            return holders
        for other in self.objectives:
            if other["id"] == obj["id"]:
                continue
            if other.get("status") in ("done", "canceled"):
                continue
            shared = my_keys & set(other.get("keys") or [])
            for k in sorted(shared):
                holders.append((k, other))
        return holders


# ---------- serve handlers ----------

class ServeHandlers:
    def __init__(self, repo, clock):
        self.repo = repo
        self.clock = clock
        self.lock = threading.RLock()

    # ----- shared evaluation
    def _ctx(self):
        return _Ctx(self.repo, self.clock)

    def _caller(self, ctx, token):
        session = token.get("session")
        is_admin = "admin" in (token.get("scopes") or [])
        return {
            "session": session,
            "is_main": ctx.session_is_main(session) if session else False,
            "admin_no_session": bool(session is None and is_admin),
            "is_admin": is_admin,
        }

    def _visible(self, ectx, obj, caller):
        if caller["admin_no_session"]:
            return True
        session = caller["session"]
        if session is None:
            # no acting session (and not the admin exemption above):
            # no session-scoped row is shown
            return False
        target = obj.get("session")
        if target and target == session:
            return True
        if not target:
            return caller["is_main"]
        # named another session: released to verified main only when the
        # named session's signal says confirmed gone; unknown never releases
        return bool(caller["is_main"] and ectx.session_confirmed_gone(target))

    def _scope_ok(self, ctx, obj, caller):
        if caller["admin_no_session"]:
            return True
        session = caller["session"]
        if session is None:
            return False
        target = obj.get("session")
        if target and target == session:
            return True
        if not target:
            return caller["is_main"]
        return bool(caller["is_main"] and ctx.session_confirmed_gone(target))

    def _is_uptime(self, obj):
        for k in obj.get("keys") or []:
            if str(k).startswith("box:") or str(k).startswith("uptime:") \
                    or str(k) in ("uptime", "box"):
                return True
        extra = obj.get("extra") or {}
        if extra.get("kind") == "uptime" or obj.get("form") == "uptime":
            return True
        text = f"{obj.get('title') or ''} {obj.get('label') or ''}".lower()
        return any(w in text for w in ("uptime", "outage", "incident"))

    def _tier(self, ctx, obj, focus):
        if obj.get("status") == "review":
            return 0
        check_by = obj.get("check_by")
        waiting_on = obj.get("waiting_on")
        waiting = str(waiting_on).strip().lower() if waiting_on is not None else None
        # NOT-1623: a merely overdue ordinary active item (waiting_on
        # none) keeps its normal ranking tier below (uptime/focused/
        # rest); a past check alone does not promote it to tier 0.  It
        # remains visible in due_checks, which is computed separately.
        # Only a due *waiting* item becomes a tier-0 handle row (files
        # R18/R31: due other-wait with no live run), as does a return.
        if check_by and str(check_by)[:10] <= ctx.today \
                and waiting not in (None, "", "none"):
            return 0
        if self._is_uptime(obj):
            return 1
        if obj.get("quest") in focus:
            return 2
        return 3

    def _assigned_client(self, ctx, obj, tier):
        if tier == 0 and obj.get("status") == "review":
            return None
        preferred = obj.get("client")
        capped = ctx.capped_clients
        if preferred and preferred != "any":
            if preferred not in capped:
                return preferred
            # preferred-client fallback chains (agent-box documented):
            # codex -> cursor -> muse; claude -> cursor first
            chains = {
                "codex": ["cursor", "muse", "claude"],
                "claude": ["cursor", "muse", "codex"],
                "cursor": ["codex", "muse", "claude"],
                "muse": ["codex", "cursor", "claude"],
            }
            order = chains.get(preferred, FALLBACK_CLIENTS)
        elif preferred == "any":
            order = ANY_CLIENT_ORDER + [c for c in FALLBACK_CLIENTS
                                        if c not in ANY_CLIENT_ORDER]
        else:
            order = FALLBACK_CLIENTS
        for c in order:
            if c not in capped and c != preferred:
                return c
        # last resort: preferred itself if somehow uncapped (handled above)
        return None

    def _goal_for(self, ctx, obj):
        quest = ctx.quests.get(obj.get("quest") or "")
        goal_id = obj.get("goal_id") or (quest.get("goal_id") if quest else None)
        return (ctx.goals.get(goal_id) if goal_id else None), goal_id, quest

    def _evaluate(self, ctx, obj, focus):
        """Intrinsic (session-independent) evaluation of one objective."""
        blockers = []  # list of (code, message)
        unknowns = []

        def block(code, msg):
            if (code, msg) not in blockers:
                blockers.append((code, msg))

        status = obj.get("status")
        goal, goal_id, quest = self._goal_for(ctx, obj)

        if status == "hold":
            block("on_hold", f"{obj['id']} is on hold")
        if status in ("done", "canceled"):
            block("validation_failed", f"{obj['id']} is {status}")

        if obj.get("handed_over") and not (obj.get("extra") or {}).get("accepted_at"):
            block("handed_over", f"{obj['id']} is handed over")

        # goal / quest state (R02)
        if quest is not None and quest.get("state") in ("done", "dropped"):
            block("closed_quest", f"quest {quest['id']} is closed")
        elif quest is not None and quest.get("state") == "paused":
            # NOT-1932: a paused quest is kept and nobody works on
            # it; its objectives leave the candidates until resume.
            block("paused_quest", f"quest {quest['id']} is paused")
        elif obj.get("quest") and obj.get("quest") != "misc" and quest is None:
            block("invalid_quest", f"quest {obj.get('quest')} is missing")
        if goal_id:
            # A no-goal reason makes a misc row import-valid; it does not
            # establish membership of an active goal, so it never bypasses
            # missing-goal eligibility (NOT-1622). The row stays visible
            # (e.g. miscellaneous) with its reason preserved.
            if goal is None:
                block("invalid_quest", f"goal {goal_id} is missing")
            elif goal.get("state") != "active":
                block("invalid_quest", f"goal {goal_id} is not active")

        tier = self._tier(ctx, obj, focus)
        due = bool(obj.get("check_by") and str(obj.get("check_by"))[:10] <= ctx.today)
        is_review = status == "review"
        waiting_on = obj.get("waiting_on")
        is_waiting = waiting_on not in (None, "none")
        # A due active other-wait is a tier-0 follow-up to handle (parity
        # R18/R31), not fresh work: it may stay a ranked handle row, but
        # below it takes no client, never auto-starts, and getWork keeps
        # it out of the planned left-to-do group.  Due-ness never turns a
        # non-active (e.g. status "waiting") objective into a candidate:
        # the status gate applies to due items exactly as to future ones,
        # even when waiting_on is explicitly "none".  Only review keeps
        # the return-to-handle bypass of both gates.
        due_handle = bool(due and status == "active" and is_waiting)
        handle = bool(is_review or due_handle)

        if not is_review:
            if status != "active":
                if status not in ("hold", "done", "canceled"):
                    block("not_auto_startable",
                          f"status {status} is not a fresh start")
            if is_waiting and not due_handle:
                block("not_auto_startable", f"waiting_on: {waiting_on}")

        # skip for today's PT date: bool skip, or dated skip facts in extra
        extra = obj.get("extra") or {}
        skip_today = bool(obj.get("skip"))
        for f in ("skip_date", "skip_until", "skip_on"):
            if extra.get(f) and str(extra[f])[:10] >= ctx.today:
                skip_today = True
        if skip_today:
            block("not_auto_startable", "skipped for today (PT date)")

        for reason in ctx.dep_reasons(obj):
            block("blocked_dependency", reason)

        dealer = ctx.dealer_info(obj)
        if dealer["blocks_fresh"]:
            block("not_auto_startable", "dealer-linked: no fresh start")
        if dealer["unknown"]:
            unknowns.append("dealer-issue")

        inflight_runs, unknown_runs = ctx.run_inflight(obj)
        for run in inflight_runs:
            if run in unknown_runs:
                block("not_auto_startable",
                      f"run {run} in flight (run signal unknown)")
                if "run" not in unknowns:
                    unknowns.append("run")
            else:
                block("not_auto_startable", f"run {run} in flight")

        unresolved = ctx.unresolved_attempts(obj["id"])
        for a in unresolved:
            block("attempt_unresolved", f"unresolved attempt {a['id']}")

        for key, holder in ctx.other_open_key_holders(obj):
            block("key_conflict", f"key {key} held by {holder['id']}")

        my_keys = set(obj.get("keys") or [])
        for claim in ctx.active_claims():
            if claim.get("key") in my_keys and claim.get("objective_id") != obj["id"]:
                block("key_conflict",
                      f"key {claim.get('key')} claimed by {claim.get('objective_id')}")

        # auto gate (R24/R25)
        auto_reasons = []
        if obj.get("action_class") != "internal":
            if obj.get("action_class") is None:
                auto_reasons.append("missing action_class")
            else:
                auto_reasons.append(
                    f"action_class {obj.get('action_class')} is not internal")
        if dealer["linked"] and not dealer["terminal"]:
            # dealer-linked work stays ranked but never auto-starts,
            # even when its dealer state is only known-but-not-terminal
            if "dealer-linked" not in auto_reasons:
                auto_reasons.append("dealer-linked")
        dep_rs = ctx.dep_reasons(obj)
        for r in dep_rs:
            if r not in auto_reasons:
                auto_reasons.append(r)
        rec = ctx.auto_start_rec(obj.get("leader"))
        if not rec.get("enabled", True):
            auto_reasons.append("auto-start stopped")
        if is_review:
            auto_reasons.append("status review is returned to handle")
        if due_handle:
            auto_reasons.append(f"waiting_on: {waiting_on} (due check to handle)")
        assigned = self._assigned_client(ctx, obj, tier)
        if handle:
            assigned = None
        if assigned is None and not handle:
            auto_reasons.append("no client available")

        if tier == 0 and is_review:
            reason = "return to handle"
        elif tier == 0:
            reason = "due check"
        elif tier == 1:
            reason = "box uptime"
        elif tier == 2:
            reason = "focused quest"
        else:
            reason = "eligible"

        return {
            "blockers": blockers,
            "tier": tier,
            "reason": reason,
            "action": "handle" if handle else "start",
            "handle": handle,
            "assigned_client": assigned,
            "auto": not auto_reasons,
            "auto_reasons": auto_reasons,
            "unknowns": unknowns,
            "dealer": dealer,
            "goal": goal, "quest": quest, "goal_id": goal_id,
            "unresolved": unresolved,
            "inflight_runs": inflight_runs,
        }

    def _sort_key(self, ctx, obj, ev, focus):
        tier = ev["tier"]
        focus_idx = focus.index(obj.get("quest")) if tier == 2 and obj.get("quest") in focus else 0
        eff = obj.get("check_by")
        if not eff and ev.get("goal"):
            eff = ev["goal"].get("review_date")
        eff = str(eff)[:10] if eff else "9999-12-31"
        id_date = _id_date(obj["id"]) or "9999-12-31"
        prio = ev["goal"].get("priority") if ev.get("goal") else None
        if not isinstance(prio, int) or isinstance(prio, bool):
            prio = 9999
        return (tier, focus_idx, eff, id_date, prio, obj["id"])

    def _is_stale(self, ctx, obj):
        refs = []
        for raw in (obj.get("check_by"), obj.get("asked_at"), _id_date(obj["id"])):
            d = _parse_date(raw)
            if d:
                refs.append(d)
        if not refs:
            return False
        today_d = _parse_date(ctx.today)
        return bool(today_d and (today_d - min(refs)).days > 7)

    def _purge_claims(self, ctx):
        """Mutating cleanup used only on admission paths (never on reads):
        expire unaccepted attempts older than 3600 s and drop claims that
        have ended (attempt failed/complete, run ended, item closed)."""
        now_iso = self.clock.now_iso()
        for claim in list(self.repo.list_claims()):
            obj = ctx.by_id.get(claim.get("objective_id"))
            attempt = ctx.attempts_by_id.get(claim.get("attempt_id") or "")
            drop = False
            if attempt and ctx.attempt_expired(attempt):
                rec = copy.deepcopy(attempt)
                rec["state"] = "failed"
                rec["updated_at"] = now_iso
                extra = dict(rec.get("extra") or {})
                extra["expired"] = True
                rec["extra"] = extra
                self.repo.upsert_attempt(rec)
                drop = True
            elif not ctx.claim_active(claim):
                drop = True
            if drop:
                delete = getattr(self.repo, "delete_claim", None)
                if callable(delete):
                    delete(claim["key"])
                else:  # pragma: no cover - repositories without delete
                    rec = copy.deepcopy(claim)
                    rec["extra"] = {**(rec.get("extra") or {}), "released": True}
                    self.repo.upsert_claim(rec)

    def _expire_attempt_if_needed(self, attempt):
        ctx = self._ctx()
        if ctx.attempt_expired(attempt):
            rec = copy.deepcopy(attempt)
            rec["state"] = "failed"
            rec["updated_at"] = self.clock.now_iso()
            extra = dict(rec.get("extra") or {})
            extra["expired"] = True
            rec["extra"] = extra
            saved = self.repo.upsert_attempt(rec)
            for claim in self.repo.list_claims():
                if claim.get("attempt_id") == attempt["id"]:
                    delete = getattr(self.repo, "delete_claim", None)
                    if callable(delete):
                        delete(claim["key"])
            return saved
        return None

    def _other_session_overlap(self, ctx, obj, caller_session):
        my_title = obj.get("title") or ""
        for other in ctx.objectives:
            if other["id"] == obj["id"]:
                continue
            if other.get("status") in ("done", "canceled"):
                continue
            other_session = other.get("session")
            if not other_session or other_session == caller_session:
                continue
            # only a live other session counts; unknown-liveness sessions
            # are handled by session scope, not by title overlap
            if not ctx.session_is_live(other_session):
                continue
            if _title_overlap(my_title, other.get("title") or "") >= 0.6:
                return other
        return None

    # ----- GET /work
    def getWork(self, ctx):
        leader = ctx["params"]["l"]
        token = ctx["token"]
        ectx = self._ctx()
        caller = self._caller(ectx, token)
        focus = ectx.focus_for(leader)
        objs = [o for o in ectx.objectives if o.get("leader") == leader]
        visible = [o for o in objs if self._visible(ectx, o, caller)]
        visible_ids = {o["id"] for o in visible}

        evals = {}
        candidates, blocked = [], []
        for o in visible:
            if o.get("status") in ("done", "canceled"):
                continue
            ev = self._evaluate(ectx, o, focus)
            evals[o["id"]] = ev
            unknowns = list(ev["unknowns"])
            if caller["session"] and not ectx.session_signal(caller["session"]):
                if "session" not in unknowns:
                    unknowns.append("session")
            entry_unknowns = unknowns
            if ev["blockers"]:
                blocked.append({
                    "id": o["id"], "objective_id": o["id"],
                    "objective": _clean(o),
                    "reason": ev["blockers"][0][1],
                    "reasons": [m for _, m in ev["blockers"]],
                    "blockers": [{"code": c, "reason": m} for c, m in ev["blockers"]],
                    "unknowns": entry_unknowns,
                })
            else:
                candidates.append((self._sort_key(ectx, o, ev, focus), {
                    "id": o["id"], "objective_id": o["id"],
                    "objective": _clean(o),
                    "tier": ev["tier"], "reason": ev["reason"],
                    "action": ev.get("action", "start"),
                    "reasons": [ev["reason"]],
                    "assigned_client": ev["assigned_client"],
                    "client": ev["assigned_client"],
                    "auto": ev["auto"],
                    "auto_reasons": list(ev["auto_reasons"]),
                    "unknowns": entry_unknowns,
                    "check_by": o.get("check_by"),
                    "session": o.get("session"),
                }))
        candidates.sort(key=lambda t: t[0])
        candidate_entries = [c for _, c in candidates]
        blocked.sort(key=lambda b: b["objective_id"])

        def by_rank(objs_list):
            def key(o):
                ev = evals.get(o["id"]) or self._evaluate(ectx, o, focus)
                return self._sort_key(ectx, o, ev, focus)
            return sorted(objs_list, key=key)

        open_visible = [o for o in visible if o.get("status") not in ("done", "canceled")]
        # `returned` is narrower than review status: a run has returned
        # only when its current attempt has a stored result (the result
        # reader requires one).  Review rows without a current result
        # stay visible via candidates / groups needs-verification.
        returned = [_clean(o) for o in by_rank(
            [o for o in open_visible if o.get("status") == "review"
             and ectx.has_current_result(o)])]
        due_checks = [_clean(o) for o in by_rank(
            [o for o in open_visible if o.get("check_by")
             and str(o.get("check_by"))[:10] <= ectx.today])]
        missing = []
        for o in sorted(open_visible, key=lambda x: x["id"]):
            if o.get("action_class") is None:
                missing.append({"id": o["id"], "objective_id": o["id"],
                                "objective": _clean(o)})
        handovers = [_clean(o) for o in sorted(open_visible, key=lambda x: x["id"])
                     if o.get("handed_over")
                     and not (o.get("extra") or {}).get("accepted_at")]
        misc = [_clean(o) for o in sorted(open_visible, key=lambda x: x["id"])
                if o.get("quest") == "misc"]

        def group_entry(o):
            return {"id": o["id"], "objective_id": o["id"],
                    "objective": _clean(o),
                    "stale": self._is_stale(ectx, o)}

        def group(objs_list):
            return [group_entry(o) for o in sorted(objs_list, key=lambda x: x["id"])]

        needs_me = [o for o in open_visible
                    if o.get("status") == "review" or o.get("waiting_on") == "owner"
                    or o.get("ask") or (o.get("handed_over")
                                        and not (o.get("extra") or {}).get("accepted_at"))]
        in_flight = []
        for o in open_visible:
            ev = evals.get(o["id"]) or self._evaluate(ectx, o, focus)
            if ev["unresolved"] or ev["inflight_runs"] or o.get("waiting_on") == "run":
                in_flight.append(o)
        groups = {
            "needs-me": group(needs_me),
            "in-flight": group(in_flight),
            # left-to-do is the planned/fresh-work mark: tier-0 handle
            # rows (review returns and due waiting follow-ups) keep their
            # returned/due_checks/needs-me marks instead of being
            # presented as planned fresh work.
            "left-to-do": group([ectx.by_id[c["objective_id"]]
                                 for c in candidate_entries
                                 if c.get("action") != "handle"]),
            "needs-verification": group(
                [o for o in open_visible if o.get("status") == "review"]),
        }

        # signal status / unknowns at view level
        run_unknown = any(
            run not in ectx.run_signals and not ectx.run_ended(run, o)
            for o in open_visible for run in ectx.linked_runs(o))
        dealer_unknown = any(
            (o.get("dealer_issue") and not ectx.dealer_info(o)["signals"])
            for o in open_visible)
        session_unknown = bool(caller["session"]
                               and not ectx.session_signal(caller["session"]))
        clientcap_unknown = not ectx.signals_by_kind.get("client-cap")
        signal_status = {
            "session": "unknown" if session_unknown else "known",
            "run": "unknown" if run_unknown else "known",
            "dealer-issue": "unknown" if dealer_unknown else "known",
            "client-cap": "unknown" if clientcap_unknown else "known",
        }
        unknown_inputs = [k for k, v in signal_status.items() if v == "unknown"]

        auto_rec = ectx.auto_start_rec(leader)
        auto_enabled = bool(auto_rec.get("enabled", True))
        active_claims = [c for c in ectx.active_claims() if c.get("leader") == leader]
        # NOT-1932: quests with no recorded owner yes, as a notice
        # only. Active and paused quests carry it; closed quests do
        # not; `misc` is not a quest and never rows here.
        missing_owner_yes = [
            {"id": q["id"], "quest_id": q["id"], "quest": q["id"],
             "leader": leader, "reason": "owner_yes_missing",
             "detail": f"quest {q['id']} has no recorded owner yes"}
            for q in sorted(ectx.quests.values(), key=lambda q: q.get("id") or "")
            if q.get("leader") == leader and q.get("id") != "misc"
            and (q.get("state") or "active") not in ("done", "dropped")
            and not has_recorded_owner_yes(q)
        ]
        body = {
            "leader": leader,
            "revision": self.repo.revision,
            "session": caller["session"],
            "main": bool(caller["is_main"]),
            "is_main": bool(caller["is_main"]),
            "objectives": [_clean(o) for o in sorted(objs, key=lambda x: x["id"])],
            "claims": [_clean(c) for c in sorted(active_claims, key=lambda x: x["key"])],
            "attempts": [_clean(a) for a in sorted(
                [a for a in ectx.attempts if a.get("leader") == leader],
                key=lambda x: x["id"])],
            "returned": returned,
            "due_checks": due_checks,
            "finished_open": ectx.finished_open(visible, leader),
            "missing_owner_yes": missing_owner_yes,
            "candidates": candidate_entries,
            "blocked": blocked,
            "missing_action_class": missing,
            "handovers_to_accept": handovers,
            "miscellaneous": misc,
            "quest_close": [],
            "quest_closes": [],
            "groups": groups,
            "auto_start": {"leader": leader, "enabled": auto_enabled,
                           "stopped": not auto_enabled,
                           "version": auto_rec.get("version", 1)},
            "signal_status": signal_status,
            "signals_unknown": unknown_inputs,
            "unknown_inputs": unknown_inputs,
            "unknown_signals": list(unknown_inputs),
            "capped_clients": sorted(ectx.capped_clients),
        }
        event_diags = []
        for e in ectx.event_errors:
            rec = ectx.by_id.get(e.get("objective_id")) or {}
            if rec.get("leader") != leader:
                continue
            event_diags.append({
                "id": e.get("objective_id"),
                "objective_id": e.get("objective_id"),
                "kind": "objective",
                "code": "objective_events_unreadable",
                "path": "/",
                "message": f"objective events could not be read: {e.get('message')}",
                "errors": [{"path": "/", "message": e.get("message")}],
            })
        if getattr(ectx, "journal_error", None):
            event_diags.append({
                "id": None,
                "kind": "journal",
                "code": "journal_events_unreadable",
                "path": "/",
                "message": f"journal events could not be read: "
                           f"{ectx.journal_error}",
                "errors": [{"path": "/", "message": ectx.journal_error}],
            })
        if event_diags:
            body["diagnostics"] = event_diags
        # NOT-1927: named write warnings recomputed from the stored
        # rows, in write-rule codes (details in settle.write_warnings).
        # The stale side is judged from the events captured in this
        # read's snapshot (ectx.events_by_obj): a second, filtered
        # answer-event read that fails must never silently drop a
        # stale_ask the snapshot proved. The stale side stays silent
        # only when the snapshot read itself failed for that
        # objective (named in diagnostics instead). Absent when
        # clean so healthy work responses keep their shape.
        event_error_ids = {e.get("objective_id")
                           for e in getattr(ectx, "event_errors", []) or []}
        warning_rows = []
        for o in sorted(visible, key=lambda x: x["id"]):
            stale = o["id"] not in event_error_ids \
                and self._answered_after_ask(
                    o, ectx.events_by_obj.get(o["id"]) or [])
            for w in write_warnings(o, stale=stale):
                warning_rows.append({
                    "code": w["code"], "group": str(o["id"]),
                    "objective_id": o["id"],
                    "objective_ids": [str(o["id"])],
                    "message": w["message"],
                })
        if warning_rows:
            body["warnings"] = warning_rows
        return 200, body, {}

    # ----- GET asks
    def _answered_after_ask(self, obj, events=None):
        """True when an answer is dated after the stored ask (the same
        date-level staleness check objective validation uses).  The ask
        text itself is left untouched: it stays on the record and in
        objective context as history, it just no longer prompts.

        `events` is the answer-event source: callers in a read
        snapshot pass the events captured for this objective
        (ectx.events_by_obj, filtered to answers here) so a failed
        second read cannot silently turn "stale" into "clean".
        Without captured events the legacy fresh filtered read is
        used, with its failure read as no answer events (the
        snapshot callers above are the work-view paths; a failed
        snapshot read is named in diagnostics instead)."""
        asked = _parse_date(obj.get("asked_at")
                            or (obj.get("extra") or {}).get("ask_updated"))
        if asked is None:
            return False
        answer_dates = []
        if events is None:
            try:
                events = self.repo.list_objective_events(obj["id"], "answer")
            except Exception:
                events = []
        else:
            events = [ev for ev in events
                      if isinstance(ev, dict) and ev.get("kind") == "answer"]
        for ev in events or []:
            extra = ev.get("extra") or {}
            d = _parse_date(extra.get("date") or ev.get("at")
                            or ev.get("created_at"))
            if d is not None:
                answer_dates.append(d)
        for source in ((obj.get("extra") or {}).get("answers"),
                       obj.get("answers")):
            for ans in source or []:
                if isinstance(ans, dict):
                    d = _parse_date(ans.get("date") or ans.get("at"))
                    if d is not None:
                        answer_dates.append(d)
        return any(d > asked for d in answer_dates)

    def getAsks(self, ctx):
        leader = ctx["params"]["l"]
        ectx = self._ctx()
        caller = self._caller(ectx, ctx["token"])
        asks = []
        for o in ectx.objectives:
            if o.get("leader") != leader:
                continue
            if o.get("status") in ("done", "canceled"):
                continue
            # an open ask is an outstanding owner wait with a concrete,
            # still-unanswered question; stored ask text on none/other
            # waits (or under a newer answer) is history, not a prompt
            if o.get("waiting_on") != "owner":
                continue
            if not (isinstance(o.get("ask"), str) and o.get("ask").strip()):
                continue
            if self._answered_after_ask(
                    o, ectx.events_by_obj.get(o["id"]) or []):
                continue
            if not self._visible(ectx, o, caller):
                continue
            reported = bool(o.get("reported"))
            asks.append({
                "id": o["id"], "objective_id": o["id"],
                "label": o.get("label"),
                "ask": o.get("ask"),
                "asked_at": o.get("asked_at"),
                "check_by": o.get("check_by"),
                "reported": reported,
                "not_yet_reported": not reported,
                "unreported": not reported,
                "objective": _clean(o),
            })
        asks.sort(key=lambda a: (a.get("asked_at") or "", a["objective_id"]))
        return 200, {"leader": leader, "revision": self.repo.revision,
                     "asks": asks}, {}

    # ----- GET objective context
    def getObjectiveContext(self, ctx):
        obj = ctx["params"]["id"]
        record = self.repo.get_objective(obj)
        if record is None:
            raise ApiError(404, "not_found", f"objective {obj} not found", "id")
        ectx = self._ctx()
        focus = ectx.focus_for(record.get("leader"))
        ev = self._evaluate(ectx, record, focus)
        reasons = [m for _, m in ev["blockers"]]
        dispatchable = not reasons
        parent = None
        if record.get("parent") and record["parent"] in ectx.by_id:
            parent = _clean(ectx.by_id[record["parent"]])
        deps = [_clean(ectx.by_id[d]) for d in (record.get("depends_on") or [])
                if d in ectx.by_id]
        quest = ev["quest"]
        body = {
            "objective": _clean(record),
            "goal": _clean(ev["goal"]) if ev["goal"] else None,
            "quest": _clean(quest) if quest else None,
            "finish_line": quest.get("done_when") if quest else None,
            "deadline": quest.get("by") if quest else None,
            "done_check": record.get("done_check"),
            "parent": parent,
            "evidence": [_clean(e) for e in self.repo.list_objective_events(obj, "evidence")],
            "answers": [_clean(e) for e in self.repo.list_objective_events(obj, "answer")],
            "grades": [_clean(e) for e in self.repo.list_objective_events(obj, "grade")],
            "attempts": [_clean(a) for a in sorted(
                ectx.attempts_by_obj.get(obj, []), key=lambda x: x["id"])],
            "claims": [_clean(c) for c in ectx.active_claims()
                       if c.get("objective_id") == obj],
            "depends_on": deps,
            "dispatchable": dispatchable,
            "dispatchable_reasons": list(reasons),
            "reasons": list(reasons),
            "verdict": {"dispatchable": dispatchable, "reasons": list(reasons)},
            "auto": ev["auto"],
            "auto_reasons": list(ev["auto_reasons"]),
            "tier": ev["tier"],
            "unknowns": list(ev["unknowns"]),
        }
        return 200, body, {}

    # ----- claims list
    def listClaims(self, ctx):
        ectx = self._ctx()
        token = ctx["token"]
        leader = None if "admin" in (token.get("scopes") or []) else token.get("leader")
        key = ctx["query"].get("key", [None])[0]
        items = [_clean(c) for c in ectx.active_claims()
                 if (leader is None or c.get("leader") == leader)
                 and (key is None or c.get("key") == key)]
        items.sort(key=lambda c: c["key"])
        return 200, {"items": items, "revision": self.repo.revision}, {}

    # ----- admission helpers
    def _objective_or_404(self, leader, oid):
        obj = self.repo.get_objective(oid)
        if obj is None or (leader and obj.get("leader") != leader):
            raise ApiError(404, "not_found", f"objective {oid} not found", "id")
        return obj

    def _create_attempt(self, obj, kind, run, extra=None):
        existing = [a["id"] for a in self.repo.list_attempts(obj["id"])]
        aid = _next_aid(existing, obj["id"])
        now = self.clock.now_iso()
        rec_extra = {"idempotency_key": aid}
        if extra:
            rec_extra.update({k: v for k, v in extra.items() if v})
        return self.repo.upsert_attempt({
            "id": aid, "objective_id": obj["id"], "leader": obj.get("leader"),
            "kind": kind, "state": "pending", "run": run,
            "version": 1, "created_at": now, "updated_at": now,
            "extra": rec_extra,
        })

    def _take_claims(self, obj, attempt, keys, extra=None):
        out = []
        for k in keys:
            rec = {
                "key": k, "leader": obj.get("leader"),
                "objective_id": obj["id"], "attempt_id": attempt["id"],
                "run": attempt.get("run"),
                "created_at": self.clock.now_iso(), "version": 1,
                "extra": dict(extra or {}),
            }
            out.append(self.repo.upsert_claim(rec))
        return out

    def _drop_claims_for_attempt(self, attempt_id):
        delete = getattr(self.repo, "delete_claim", None)
        for claim in self.repo.list_claims():
            if claim.get("attempt_id") == attempt_id and callable(delete):
                delete(claim["key"])

    def _preflight_common(self, ectx, obj):
        """Hold / closed-quest / structural / dependency refusals shared by
        claim and attempts.  Hold and closed-quest are never overridable."""
        if obj.get("status") == "hold":
            raise ApiError(422, "on_hold", f"{obj['id']} is on hold", "status")
        goal, goal_id, quest = self._goal_for(ectx, obj)
        if quest is not None and quest.get("state") in ("done", "dropped"):
            raise ApiError(422, "closed_quest",
                           f"quest {quest['id']} is closed", "quest")
        if quest is not None and quest.get("state") == "paused":
            raise ApiError(422, "paused_quest",
                           f"quest {quest['id']} is paused", "quest")
        if obj.get("quest") and obj.get("quest") != "misc" and quest is None:
            raise ApiError(422, "invalid_quest",
                           f"quest {obj.get('quest')} is missing", "quest")
        if goal_id and goal is None and not (
                obj.get("quest") == "misc" and obj.get("no_goal_reason")):
            raise ApiError(422, "invalid_quest", f"goal {goal_id} is missing", "goal_id")
        if goal is not None and goal.get("state") != "active":
            raise ApiError(422, "invalid_quest",
                           f"goal {goal_id} is not active", "goal_id")
        dep_reasons = ectx.dep_reasons(obj)
        if dep_reasons:
            raise ApiError(422, "blocked_dependency", "; ".join(dep_reasons),
                           "depends_on")
        if obj.get("status") in ("done", "canceled"):
            raise ApiError(422, "validation_failed",
                           f"objective is {obj.get('status')}", "status")

    # ----- POST claim (manual)
    def claimObjective(self, ctx):
        with self.lock:
            leader, oid = ctx["params"]["l"], ctx["params"]["id"]
            body = ctx["body"] or {}
            token = ctx["token"]
            self._purge_claims(self._ctx())
            obj = self._objective_or_404(leader, oid)
            ectx = self._ctx()
            caller = self._caller(ectx, token)
            # hold / quest refusals first: no override of any kind applies
            self._preflight_common(ectx, obj)

            session_override = body.get("session_override") or body.get("sessionOverride")
            override_reason = body.get("override_reason") or body.get("overrideReason")

            if not self._scope_ok(ectx, obj, caller):
                if not session_override:
                    target = obj.get("session") or "blank session"
                    raise ApiError(
                        409, "other_session",
                        f"objective {oid} belongs to session {target}; "
                        f"caller session is {caller['session']}", "session")
            overlap = self._other_session_overlap(
                ectx, obj, caller["session"]) if caller["session"] else None
            if overlap is not None and not session_override:
                raise ApiError(
                    409, "other_session",
                    f"title overlaps recent item {overlap['id']} of session "
                    f"{overlap.get('session')} by 0.6 or more", "session")

            unresolved = ectx.unresolved_attempts(oid)
            if unresolved:
                raise ApiError(409, "attempt_unresolved",
                               f"attempt {unresolved[0]['id']} is unresolved "
                               f"for {oid}", "attempt_id")

            requested = body.get("key")
            keys = [requested] if requested else list(obj.get("keys") or []) \
                or [f"{oid}-claim"]
            conflict_holder = None
            for k in keys:
                existing = self.repo.get_claim(k)
                if existing and existing.get("objective_id") != oid:
                    # active only: purge above removed ended claims, but a
                    # claim record without an attempt may be stale; check
                    fresh = self._ctx()
                    rec = next((c for c in fresh.claims if c.get("key") == k), None)
                    if rec is not None and fresh.claim_active(rec):
                        conflict_holder = (k, existing)
                        break
            if conflict_holder and not override_reason:
                k, existing = conflict_holder
                raise ApiError(
                    409, "key_conflict",
                    f"key {k} is claimed by {existing.get('objective_id')} "
                    f"(leader {existing.get('leader')}, attempt "
                    f"{existing.get('attempt_id')})", "key")

            inflight, _ = ectx.run_inflight(obj)
            if inflight:
                raise ApiError(422, "not_auto_startable",
                               f"run {inflight[0]} in flight", "run")

            extra = {}
            if session_override:
                extra["session_override"] = session_override
            if override_reason:
                extra["override_reason"] = override_reason
            attempt = self._create_attempt(obj, "manual", body.get("run"), extra)
            claims = self._take_claims(obj, attempt, keys, extra)
            self.repo.append_event({
                "type": "attempt.created", "leader": leader,
                "entity_id": attempt["id"], "at": self.clock.now_iso(),
                "body": {"kind": "manual", "objective_id": oid, "keys": keys}})
            return 200, {
                "attempt_id": attempt["id"], "objective_id": oid,
                "key": keys[0], "attempt": _clean(attempt),
                "claims": [_clean(c) for c in claims],
            }, {}

    # ----- POST attempts (automatic admission, the only one)
    def createAttempt(self, ctx):
        with self.lock:
            leader, oid = ctx["params"]["l"], ctx["params"]["id"]
            body = ctx["body"] or {}
            token = ctx["token"]
            self._purge_claims(self._ctx())
            obj = self._objective_or_404(leader, oid)
            ectx = self._ctx()
            caller = self._caller(ectx, token)
            focus = ectx.focus_for(leader)
            auto_rec = ectx.auto_start_rec(leader)
            if not auto_rec.get("enabled", True):
                raise ApiError(409, "auto_start_stopped",
                               f"auto-start is stopped for leader {leader}",
                               "enabled")
            self._preflight_common(ectx, obj)

            if not self._scope_ok(ectx, obj, caller):
                raise ApiError(
                    409, "other_session",
                    f"objective {oid} belongs to session {obj.get('session')}; "
                    f"caller session is {caller['session']}", "session")

            unresolved = ectx.unresolved_attempts(oid)
            if unresolved:
                raise ApiError(409, "attempt_unresolved",
                               f"attempt {unresolved[0]['id']} is unresolved "
                               f"for {oid}", "attempt_id")

            ev = self._evaluate(ectx, obj, focus)
            if ev["blockers"]:
                code, message = ev["blockers"][0]
                status = 409 if code in ("key_conflict", "attempt_unresolved") else 422
                raise ApiError(status, code, message, "objective_id")
            if not ev["auto"]:
                raise ApiError(422, "not_auto_startable",
                               "; ".join(ev["auto_reasons"]), "action_class")

            requested = body.get("key")
            keys = [requested] if requested else list(obj.get("keys") or [])
            attempt_extra = {}
            if body.get("runtime"):
                attempt_extra["runtime"] = body["runtime"]
            attempt = self._create_attempt(obj, "automatic", body.get("run"),
                                           attempt_extra or None)
            if keys:
                self._take_claims(obj, attempt, keys)
            self.repo.append_event({
                "type": "attempt.created", "leader": leader,
                "entity_id": attempt["id"], "at": self.clock.now_iso(),
                "body": {"kind": "automatic", "objective_id": oid, "keys": keys}})
            return 201, _clean(attempt), {}

    # ----- attempt transitions
    def _attempt_or_404(self, ctx):
        oid, aid = ctx["params"]["id"], ctx["params"]["aid"]
        attempt = self.repo.get_attempt(aid)
        if attempt is None or attempt.get("objective_id") != oid:
            raise ApiError(404, "not_found", f"attempt {aid} not found", "aid")
        return attempt

    def _set_attempt_state(self, attempt, state, run=None, extra=None):
        rec = copy.deepcopy(attempt)
        rec["state"] = state
        if run:
            rec["run"] = run
        rec["updated_at"] = self.clock.now_iso()
        if extra:
            e = dict(rec.get("extra") or {})
            e.update(extra)
            rec["extra"] = e
        return self.repo.upsert_attempt(rec)

    def _update_claim_runs(self, attempt_id, run):
        for claim in self.repo.list_claims():
            if claim.get("attempt_id") == attempt_id:
                rec = copy.deepcopy(claim)
                rec["run"] = run
                self.repo.upsert_claim(rec)

    def acceptAttempt(self, ctx):
        with self.lock:
            attempt = self._attempt_or_404(ctx)
            body = ctx["body"] or {}
            if attempt.get("state") in ("pending", "uncertain"):
                expired = self._expire_attempt_if_needed(attempt)
                if expired is not None:
                    raise ApiError(422, "attempt_expired",
                                   f"attempt {attempt['id']} expired unaccepted "
                                   f"after {ATTEMPT_TTL_SECONDS}s", "attempt_id")
            if attempt.get("state") == "accepted":
                run = body.get("run")
                if run and attempt.get("run") and run != attempt["run"]:
                    raise ApiError(422, "validation_failed",
                                   f"attempt already accepted with run "
                                   f"{attempt['run']}", "run")
                return 200, _clean(attempt), {}
            if attempt.get("state") in ("failed", "complete"):
                if (attempt.get("extra") or {}).get("expired"):
                    raise ApiError(422, "attempt_expired",
                                   f"attempt {attempt['id']} expired unaccepted",
                                   "attempt_id")
                raise ApiError(422, "validation_failed",
                               f"attempt is {attempt.get('state')}", "state")
            run = body.get("run") or attempt.get("run")
            saved = self._set_attempt_state(attempt, "accepted", run=run)
            if run:
                self._update_claim_runs(attempt["id"], run)
            return 200, _clean(saved), {}

    def uncertainAttempt(self, ctx):
        with self.lock:
            attempt = self._attempt_or_404(ctx)
            if attempt.get("state") == "uncertain":
                return 200, _clean(attempt), {}
            if attempt.get("state") != "pending":
                raise ApiError(422, "validation_failed",
                               f"attempt is {attempt.get('state')}", "state")
            expired = self._expire_attempt_if_needed(attempt)
            if expired is not None:
                raise ApiError(422, "attempt_expired",
                               f"attempt {attempt['id']} expired unaccepted",
                               "attempt_id")
            saved = self._set_attempt_state(attempt, "uncertain")
            return 200, _clean(saved), {}

    def failAttempt(self, ctx):
        with self.lock:
            attempt = self._attempt_or_404(ctx)
            if attempt.get("state") == "failed":
                return 200, _clean(attempt), {}
            if attempt.get("state") == "complete":
                raise ApiError(422, "validation_failed",
                               "attempt is complete", "state")
            saved = self._set_attempt_state(attempt, "failed")
            self._drop_claims_for_attempt(attempt["id"])
            return 200, _clean(saved), {}

    def completeAttempt(self, ctx):
        with self.lock:
            attempt = self._attempt_or_404(ctx)
            if attempt.get("state") == "complete":
                return 200, _clean(attempt), {}
            if attempt.get("state") == "failed":
                raise ApiError(422, "validation_failed",
                               "attempt is failed", "state")
            if attempt.get("state") != "accepted":
                raise ApiError(422, "attempt_not_accepted",
                               "complete requires an accepted run "
                               "(launch or reconcile first)", "state")
            saved = self._set_attempt_state(attempt, "complete")
            self._drop_claims_for_attempt(attempt["id"])
            return 200, _clean(saved), {}

    def reconcileAttempt(self, ctx):
        with self.lock:
            attempt = self._attempt_or_404(ctx)
            body = ctx["body"] or {}
            if attempt.get("state") == "accepted":
                return 200, _clean(attempt), {}
            if attempt.get("state") in ("failed", "complete"):
                raise ApiError(422, "validation_failed",
                               f"attempt is {attempt.get('state')}", "state")
            # find the Runner row whose idempotency key equals the attempt id
            explicit_run = body.get("run")
            results = []
            list_results = getattr(self.repo, "list_results", None)
            if callable(list_results):
                try:
                    results = list_results() or []
                except Exception:
                    results = []
            by_run = {}
            for rec in results:
                by_run[rec.get("run")] = rec
            candidates = []
            for key in (attempt["id"], explicit_run, attempt.get("run")):
                if key and key in by_run and by_run[key] not in candidates:
                    candidates.append(by_run[key])
            if not candidates:
                for rec in results:
                    if rec not in candidates:
                        candidates.append(rec)
            matched = None
            for rec in candidates:
                result = rec.get("result") or {}
                extra = rec.get("extra") or {}
                if rec.get("run") == attempt["id"] \
                        or extra.get("idempotency_key") == attempt["id"] \
                        or extra.get("attempt_id") == attempt["id"] \
                        or result.get("idempotency_key") == attempt["id"] \
                        or result.get("attempt_id") == attempt["id"] \
                        or (explicit_run and rec.get("run") == explicit_run) \
                        or (attempt.get("run") and rec.get("run") == attempt["run"]):
                    matched = rec
                    break
            if matched is None:
                if attempt.get("state") == "pending":
                    saved = self._set_attempt_state(attempt, "uncertain")
                    return 200, _clean(saved), {}
                return 200, _clean(attempt), {}
            run = matched.get("run")
            saved = self._set_attempt_state(attempt, "accepted", run=run)
            if run:
                self._update_claim_runs(attempt["id"], run)
            return 200, _clean(saved), {}

    # ----- run-end: claims for the run end here
    def runEnd(self, ctx):
        with self.lock:
            leader, oid = ctx["params"]["l"], ctx["params"]["id"]
            body = ctx["body"] or {}
            run, state = body.get("run"), body.get("state")
            obj = self._objective_or_404(leader, oid)
            for attempt in self.repo.list_attempts(oid):
                if attempt.get("run") == run and attempt.get("state") not in (
                        "failed", "complete"):
                    if state in ("failed", "complete"):
                        self._set_attempt_state(attempt, state)
            delete = getattr(self.repo, "delete_claim", None)
            for claim in self.repo.list_claims():
                if claim.get("run") == run and callable(delete):
                    delete(claim["key"])
            # record the run-end signal fact (terminal when so stated)
            existing_sig = self.repo.get_signal("run", run) if run else None
            sig_body = dict(_signal_body(existing_sig)) if existing_sig else {}
            sig_body["state"] = state
            if existing_sig:
                rec = copy.deepcopy(existing_sig)
                rec["body"] = sig_body
                rec["observed_at"] = self.clock.now_iso()
                self.repo.put_signal(rec)
            elif run:
                self.repo.put_signal({
                    "kind": "run", "key": run, "leader": leader,
                    "body": sig_body, "observed_at": self.clock.now_iso(),
                    "version": 1, "extra": {}})
            rec = copy.deepcopy(obj)
            extra = dict(rec.get("extra") or {})
            extra["last_run_end"] = {
                "run": run, "state": state,
                "scratch_flagged": body.get("scratch_flagged") or [],
                "at": self.clock.now_iso()}
            rec["extra"] = extra
            saved = self.repo.upsert_objective(rec)
            return 200, _clean(saved), {}

    # ----- signals and auto-start switch
    def putSignal(self, ctx):
        kind, key = ctx["params"]["kind"], ctx["params"]["key"]
        if kind not in ("run", "dealer-issue", "session", "client-cap"):
            raise ApiError(422, "validation_failed",
                           f"unknown signal kind {kind}", "kind")
        body = ctx["body"] or {}
        signal_body = dict(body.get("body") or {})
        for k, v in body.items():
            if k not in ("leader", "body", "observed_at"):
                signal_body.setdefault(k, v)
        rec = {
            "kind": kind, "key": key,
            "leader": body.get("leader", ctx["token"].get("leader")),
            "body": signal_body,
            "observed_at": body.get("observed_at") or self.clock.now_iso(),
            "version": 1, "extra": {},
        }
        return 200, _clean(self.repo.put_signal(rec)), {}

    def putAutoStart(self, ctx):
        body = ctx["body"] or {}
        leader = body.get("leader")
        if "enabled" in body:
            enabled = bool(body["enabled"])
        elif "stopped" in body:
            enabled = not bool(body["stopped"])
        else:
            enabled = False
        rec = {"leader": leader, "enabled": enabled, "version": 1}
        saved = self.repo.put_setting("auto_start", leader, rec)
        return 200, _clean(saved), {}
