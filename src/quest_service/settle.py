"""Run-end settle, record, grading and quest close rules (NOT-1602).

These handlers implement the serve-mode rules for ``runEnd``,
``recordObjective``, ``closeQuest``, ``submitResult``, ``getWork``
(the ``quest_close`` rows) and the merged-tier half of
``updateObjective`` against the ``Repository`` interface.  The fake
server delegates to the same handlers for these operations so the
rules can be tested over the in-memory repository in either mode.

Amendment semantics (2026-12-28): results are submitted to
``POST /v1/runs/{run}/result`` and stored; ``/record`` takes only
``{source, status?, waiting_on?, ask?, probes?}`` and reads the
stored result for a run source; ``/run-end`` takes
``{run, state, scratch_flagged?[]}`` and flagged paths become
cleanup children at record time; claims end with their run.
"""
import copy
import json
import re
from pathlib import Path

from .errors import ApiError
from .repository import merge_objective_fields
from .validation import Validator

DATA_DIR = Path(__file__).parent / "data"
try:
    _RESULT_SCHEMA = json.loads((DATA_DIR / "agent-result-1.schema.json").read_text())
except (OSError, ValueError):
    _RESULT_SCHEMA = {}
RESULT_VALIDATOR = Validator(_RESULT_SCHEMA)

TERMINAL_RUN_STATES = {"complete", "failed", "uncertain", "lost"}
ATTEMPT_STATES = {"pending", "accepted", "uncertain", "failed", "complete"}
# Attempts that may be graded after interruption (NOT-1678): the run
# was accepted (or later settled uncertain/failed/complete, the
# run-end mapping for a lost run) but produced no successful result
# for the supervisor to record. A pending attempt never launched, so
# there is nothing to grade.
INTERRUPTED_ATTEMPT_STATES = {"accepted", "uncertain", "failed", "complete"}
OUTCOME_TO_STATUS = {"done": "done", "partial": "review",
                     "blocked": "review", "failed": "review"}
ENTRY_FIELDS = {
    "verified": ("claim", "failed_first", "passes_now"),
    "unverified": ("claim", "because"),
    "excluded": ("scope", "because"),
}


# ---------- small helpers ----------

def clean(record):
    return {k: v for k, v in copy.deepcopy(record or {}).items() if not k.startswith("_")}


def _objective_or_404(repo, oid):
    obj = repo.get_objective(oid)
    if obj is None:
        raise ApiError(404, "not_found", f"objective {oid} not found", "id")
    return obj


def _event(repo, clock, etype, leader, entity_id, body=None):
    return repo.append_event({
        "type": etype, "leader": leader, "entity_id": entity_id,
        "at": clock.now_iso(), "body": body or {},
    })


# ---------- NOT-1932 quest clarification fields ----------
# Mirrors runtime/src/handlers.mjs: `why` is the quest's reason (the
# finish line is `done_when`, the date is `by`); `owner_yes` is the
# owner's recorded yes — an answer with its source, server-stamped
# at write time. It is a record, never a gate. Stances store only a
# link and a one-line position; the stance text stays in the
# knowledge store.
_QUEST_PLACEHOLDERS = {"", "?", "...", "todo", "tbd", "wip", "n/a", "none", "null"}


def quest_readable(value):
    return isinstance(value, str) \
        and value.strip().lower() not in _QUEST_PLACEHOLDERS \
        and any(c.isalnum() for c in value.strip())


def validate_quest_why(value):
    if value is None:
        return None
    if not quest_readable(value):
        raise ApiError(422, "validation_failed", "why must be readable text", "why")
    return value


def normalize_owner_yes(value, body, clock):
    if value is None:
        return None
    body = body or {}
    answer = None
    source = None
    if isinstance(value, str):
        answer = value
        source = body.get("source")
    elif isinstance(value, dict):
        answer = value.get("answer", value.get("owner_quote"))
        source = value.get("source", body.get("source"))
    if not quest_readable(answer) or "\n" in answer or "\r" in answer:
        raise ApiError(422, "validation_failed",
                       "owner_yes needs the owner answer on one line", "owner_yes")
    if not quest_readable(source):
        raise ApiError(422, "owner_quote_required", "source is required", "source")
    return {"answer": answer, "source": source, "at": clock.now_iso()}


def validate_quest_stances(value):
    if value is None:
        return []

    def fail(message):
        raise ApiError(422, "validation_failed", message, "stances")

    if not isinstance(value, list):
        fail("stances must be a list of link and position lines")
    seen = set()
    out = []
    for entry in value:
        if not isinstance(entry, dict):
            fail("each stance needs a link and a one-line position")
        for k in entry:
            if k not in ("link", "position"):
                fail("a stance stores only its link and one-line position; "
                     "stance text stays in the knowledge store")
        link = entry.get("link").strip() if isinstance(entry.get("link"), str) else ""
        if not quest_readable(link) or any(c.isspace() for c in link):
            fail("each stance needs a readable link")
        position = entry.get("position")
        if not quest_readable(position) or "\n" in position or "\r" in position:
            fail("each stance needs a one-line position")
        if link in seen:
            fail(f"duplicate stance link {link}")
        seen.add(link)
        out.append({"link": link, "position": position})
    return out


def with_quest_history_entry(record, entry):
    rec = copy.deepcopy(record)
    extra = dict(rec.get("extra") or {})
    history = extra.get("history")
    extra["history"] = [*(history if isinstance(history, list) else []), entry]
    rec["extra"] = extra
    return rec


def _pt_stamp(clock):
    return clock.now().strftime("%Y-%m-%d %H:%M") + " PT"


def _append_evidence(repo, clock, obj, text, kind="evidence"):
    existing = repo.list_objective_events(obj["id"])
    # Recorded origin: settlement writes this line, so the work view
    # can tell a system fact from a leader evidence line without
    # judging the (user-controlled) wording of either.
    ev = {
        "id": f"{obj['id']}/E{len(existing) + 1}", "objective_id": obj["id"],
        "leader": obj.get("leader"), "kind": kind, "body": text,
        "at": clock.now_iso(), "origin": "settlement",
    }
    _event(repo, clock, f"objective.{kind}", obj.get("leader"), obj["id"], {"body": text})
    ev["seq"] = repo.revision
    ev["revision"] = repo.revision
    repo.put_objective_event(ev)
    return ev


def _evidence_lines(repo, objective_id, kind=None):
    return [e.get("body", "") for e in repo.list_objective_events(objective_id, kind)
            if isinstance(e.get("body"), str)]


def slugify(text):
    slug = re.sub(r"[^a-z0-9]+", "-", str(text or "").lower()).strip("-")
    slug = slug[:60].strip("-")
    return slug or "item"


def _attempts_for(repo, objective_id):
    return repo.list_attempts(objective_id)


def _attempt_for_run(repo, objective_id, run):
    return [a for a in _attempts_for(repo, objective_id) if a.get("run") == run]


def _latest_run(repo, objective_id):
    runs = [a.get("run") for a in _attempts_for(repo, objective_id) if a.get("run")]
    return runs[-1] if runs else None


def _extra(obj):
    extra = dict(obj.get("extra") or {})
    return extra


# ---------- claims ----------

def release_run_claims(repo, objective_id=None, run=None):
    """Release claims held by a run (all of an objective's claims when
    ``run`` is None), so another leader's objective can claim the key."""
    for claim in list(repo.list_claims()):
        if objective_id is not None and claim.get("objective_id") != objective_id:
            continue
        if run is not None:
            matched = claim.get("run") == run
            if not matched and claim.get("attempt_id"):
                att = repo.get_attempt(claim["attempt_id"])
                matched = bool(att and att.get("run") == run)
            if not matched:
                continue
        repo.delete_claim(claim["key"])


# ---------- dealer link / merge evidence ----------

_REF_RE = re.compile(r"([A-Z][A-Z0-9]{1,9}-\d+|#\d+|https?://\S+)")


def extract_refs(text):
    return _REF_RE.findall(str(text or ""))


def has_named_link(text, dealer_issue=None):
    """True when a done check names a ticket, PR or Dealer link."""
    if dealer_issue:
        return True
    t = str(text or "")
    if _REF_RE.search(t):
        return True
    return bool(re.search(r"\b(pull request|PR|dealer)\b", t, re.I)
                and re.search(r"[A-Za-z0-9]", t))


def dealer_issue_id(obj):
    """The structured Dealer issue identifier for an objective, or None."""
    raw = (obj or {}).get("dealer_issue")
    if raw is None or raw == "" or raw == {}:
        return None
    if isinstance(raw, dict):
        for key in ("issue", "id", "key", "ticket", "ref", "url", "dealer_issue"):
            val = raw.get(key)
            if val:
                refs = extract_refs(str(val))
                return refs[0] if refs else str(val)
        return json.dumps(raw, sort_keys=True)
    refs = extract_refs(str(raw))
    return refs[0] if refs else str(raw)


def _merge_detail(repo, obj, refs):
    """(has_merge, detail) from merge evidence lines / dealer signal."""
    wanted = [r.lower() for r in refs if r]
    for sig in repo.list_signals("dealer-issue"):
        blob = json.dumps(sig.get("body") or {}).lower()
        key = str(sig.get("key") or "").lower()
        if wanted and not any(w in key or w in blob for w in wanted):
            continue
        body = sig.get("body") or {}
        state = str(body.get("state") or body.get("status") or body.get("result") or "").lower()
        if body.get("merged") is True or state in ("merged", "closed", "done", "complete"):
            return True, f"dealer-issue signal {sig.get('key')} shows {state or 'merged'}"
    for line in _evidence_lines(repo, obj["id"], "evidence"):
        low = line.lower()
        if wanted and not any(w in low for w in wanted):
            continue
        if "merg" in low:
            return True, line[:160]
    return False, "no merge evidence"


def merge_evidence(repo, obj):
    refs = []
    did = dealer_issue_id(obj)
    if did:
        refs.append(did)
    refs += extract_refs(obj.get("done_check"))
    # de-dup preserving order
    seen, out = set(), []
    for r in refs:
        if r.lower() not in seen:
            seen.add(r.lower())
            out.append(r)
    return _merge_detail(repo, obj, out)


def validate_merged_check(record):
    """R50/NOT-1927: an open merged-tier item whose check names no
    ticket, PR or Dealer link warns by name instead of refusing
    (fake-mode update path). Returns the named warning, or None
    when the check names a link. The serve path gets the same
    warning from merged-record validation (service.py)."""
    if (record or {}).get("status") in ("done", "canceled"):
        return None
    if (record or {}).get("done_tier") != "merged":
        return None
    if (record or {}).get("dealer_issue"):
        return None
    if not has_named_link(record.get("done_check")):
        return {"code": "merged_check_unresolvable",
                "message": "done_check for a merged-tier objective must name a "
                           "ticket, pull request or Dealer link",
                "field": "done_check"}
    return None


# ----- NOT-1927 named write warnings -----
# Wait and merged-link problems warn by name instead of refusing
# (extending the NOT-1905 warning path). The predicates mirror
# lifecycle.mjs validateMergedObjective / work.mjs
# objectiveWriteWarnings: stale first, then the wait rules on open
# rows, then the merged-tier named-link rule. service.py, the
# record path below and work.py all recompute from the stored row.

_PLACEHOLDERS = {"", "?", "...", "todo", "tbd", "wip", "n/a", "none", "null"}
_CHECK_REF_PATTERNS = [
    re.compile(r"\b[A-Z][A-Z0-9]{1,}-\d+\b"),
    re.compile(r"#\d+"),
    re.compile(r"(?i)\bpull\s*(request)?\s*#?\d+"),
    re.compile(r"https?://\S+"),
    re.compile(r"(?i)\bdealer\b"),
]


def readable_value(value):
    return isinstance(value, str) \
        and value.strip().lower() not in _PLACEHOLDERS \
        and any(c.isalnum() for c in value.strip())


def check_names_ref(record):
    if readable_value((record or {}).get("dealer_issue")):
        return True
    text = (record or {}).get("done_check") or ""
    return any(p.search(str(text)) for p in _CHECK_REF_PATTERNS)


def write_warnings(record, *, stale=False, stale_error=None):
    """Named wait/merged-link warnings for a record, in write-rule
    order. `stale` is the caller's newer-answer verdict (the stale
    side needs the objective's answer events, which each caller
    reads its own way). `stale_error` carries the cause when that
    answer-event read failed: the write still stands (NOT-1927),
    but the failure is surfaced by name instead of being read as
    "no newer answer"."""
    record = record or {}
    warnings = []
    open_row = record.get("status") not in ("done", "canceled")
    waiting_on = record.get("waiting_on")
    if stale_error and readable_value(record.get("ask")):
        warnings.append({
            "code": "stale_ask_unverifiable",
            "message": "could not check whether a newer answer exists: "
                       f"{stale_error}",
            "field": "ask"})
    if stale and readable_value(record.get("ask")):
        warnings.append({
            "code": "stale_ask",
            "message": "ask is still set but a newer answer exists; "
                       "clear ask instead of asking again",
            "field": "ask"})
    if open_row and waiting_on in ("owner", "other") \
            and not readable_value(record.get("check_by")):
        warnings.append({
            "code": "check_by_required",
            "message": "waiting_on owner/other needs check_by",
            "field": "check_by"})
    if open_row and waiting_on == "owner" \
            and not readable_value(record.get("ask")):
        warnings.append({
            "code": "ask_required",
            "message": "waiting_on owner needs a concrete ask",
            "field": "ask"})
    if open_row and readable_value(record.get("ask")) \
            and waiting_on != "owner":
        warnings.append({
            "code": "ask_needs_owner_wait",
            "message": "a concrete ask needs waiting_on owner",
            "field": "waiting_on"})
    if open_row and record.get("done_tier") == "merged" \
            and not check_names_ref(record):
        warnings.append({
            "code": "merged_check_unresolvable",
            "message": "done_tier merged needs a done_check naming a "
                       "ticket, PR or Dealer link",
            "field": "done_check"})
    return warnings


def format_write_warnings(warnings):
    return [f"{w['code']}: {w['message']}" for w in warnings or []]


def newer_answer_check(repo, record):
    """(is_stale, error) for the date-level stale check: an answer
    dated after the stored ask. `error` is a cause string when the
    answer-event read failed, so callers can surface it (as the
    `stale_ask_unverifiable` warning) instead of silently treating
    an unreadable event list as "no newer answer"."""
    record = record or {}
    asked = str(record.get("asked_at")
                or (record.get("extra") or {}).get("ask_updated") or "")[:10]
    if not asked:
        return False, None
    answer_dates = []
    try:
        events = repo.list_objective_events(record.get("id") or "", "answer")
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"
    for ev in events or []:
        extra = ev.get("extra") or {}
        d = str(extra.get("date") or ev.get("at") or "")[:10]
        if d:
            answer_dates.append(d)
    for ans in (record.get("extra") or {}).get("answers") or []:
        if isinstance(ans, dict) and ans.get("date"):
            answer_dates.append(str(ans["date"])[:10])
    return any(d > asked for d in answer_dates), None


def has_newer_answer(repo, record):
    """Date-level stale check: an answer dated after the stored ask.
    An answer-event read failure raises with its cause rather than
    reporting a guessed False; write callers that must stand despite
    the failure use newer_answer_check and warn instead."""
    stale, error = newer_answer_check(repo, record)
    if error is not None:
        raise RuntimeError(
            f"could not read answer events for "
            f"{(record or {}).get('id') or '?'}: {error}")
    return stale


# ---------- result validation (R46 / R49) ----------

def _field_ok(value):
    if isinstance(value, bool):
        return value is True
    return isinstance(value, str) and len(value.strip()) >= 3


def validate_result_entries(result):
    """Return [(field_path, message)] for malformed R49 entries."""
    errors = []
    if not isinstance(result, dict):
        return [("/result", "result must be an object")]
    for section, fields in ENTRY_FIELDS.items():
        entries = result.get(section)
        if entries is None:
            continue
        if not isinstance(entries, list):
            errors.append((f"/{section}", f"{section} must be a list"))
            continue
        for i, entry in enumerate(entries):
            if not isinstance(entry, dict):
                errors.append((f"/{section}/{i}", f"{section} entry must be an object"))
                continue
            for fname in fields:
                if not _field_ok(entry.get(fname)):
                    errors.append((f"/{section}/{i}/{fname}",
                                   f"{section} entry {i} needs a {fname} of at least 3 characters"))
    outcome = result.get("outcome")
    if outcome is not None and outcome not in OUTCOME_TO_STATUS:
        errors.append(("/outcome", f"outcome {outcome!r} is not one of done/partial/blocked/failed"))
    return errors


def validate_result_object(result, expected_run=None, expected_ledger=None):
    """Full validation for submission: published schema, path run,
    ledger (when known) and R49 entries. Returns [(field, message)]."""
    errors = []
    schema_errors = RESULT_VALIDATOR.validate(result, _RESULT_SCHEMA) if _RESULT_SCHEMA else []
    for e in schema_errors:
        errors.append((e.path or "/", e.message))
    if isinstance(result, dict):
        if expected_run is not None and result.get("run") is not None \
                and result.get("run") != expected_run:
            errors.append(("/run", "result run does not match the path run"))
        if expected_ledger is not None and result.get("ledger") is not None \
                and result.get("ledger") != expected_ledger:
            errors.append(("/ledger", "result ledger does not match the run's objective"))
        errors += validate_result_entries(result)
    # de-dup identical field errors (schema + entry checks overlap)
    seen, out = set(), []
    for item in errors:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return out


def _stored_result_obj(repo, run):
    rec = repo.get_result(run) if run else None
    if rec is None:
        return None, None
    result = rec.get("result")
    if result is None and rec.get("schema"):
        result = rec
    return rec, result


def _run_objective_id(repo, run):
    for att in repo.list_attempts():
        if att.get("run") == run:
            return att.get("objective_id")
    return None


def _result_locked(repo, run):
    for obj in repo.list_objectives():
        if run in ((_extra(obj).get("recorded_sources") or [])):
            return True
    return False


# ---------- leftovers / scratch children (R47 / R48) ----------

def _parse_leftover(entry):
    if isinstance(entry, str):
        return {"title": entry, "id": None, "link": None}
    if isinstance(entry, dict):
        title = entry.get("title") or entry.get("text") or entry.get("summary") or entry.get("name")
        pid = entry.get("id") or entry.get("proposed_id")
        return {"title": title, "id": pid, "link": entry.get("link")}
    return {"title": None, "id": None, "link": None}


def _kept_paths(result):
    kept = set()
    for item in ((result or {}).get("kept") or []):
        if isinstance(item, str):
            kept.add(item)
        elif isinstance(item, dict):
            p = item.get("path") or item.get("file")
            if p:
                kept.add(p)
    return kept


def _child_record(parent, cid, title, session, form="leftover"):
    sess = session or parent.get("session") or parent.get("raised_in") or "claude:quest-service"
    return {
        "id": cid, "leader": parent.get("leader"), "title": title, "label": None,
        "owner": f"leader:{parent.get('leader')}", "session": sess,
        "raised_in": parent.get("raised_in") or sess, "status": "active",
        "waiting_on": "none", "check_by": None, "goal_id": parent.get("goal_id"),
        "quest": parent.get("quest") or "misc", "no_goal_reason": parent.get("no_goal_reason"),
        "parent": parent["id"], "depends_on": [], "keys": [], "skip": False,
        "action_class": None, "done_tier": None, "done_check": None, "client": None,
        "wake": False, "handed_over": False, "reported": False, "ask": None,
        "asked_at": None, "proposal_ids": [], "recommendations": None,
        "dealer_issue": None, "routine_id": None, "routine_firing_id": None,
        "form": form, "version": 1, "extra": {},
    }


def _plan_children(repo, obj, result, scratch_paths, session):
    """Validate the whole child plan before any write (atomicity)."""
    plan = []  # (id, title, form)
    seen_ids = set()
    leftovers = (result or {}).get("leftovers") or []
    if not isinstance(leftovers, list):
        raise ApiError(422, "result_invalid", "leftovers must be a list", "/leftovers")
    for i, entry in enumerate(leftovers):
        parsed = _parse_leftover(entry)
        if parsed["link"]:
            continue
        title = parsed["title"]
        if not title or not str(title).strip():
            raise ApiError(422, "result_invalid",
                           f"leftover {i} needs a title", f"/leftovers/{i}/title")
        cid = parsed["id"] or f"{obj['id']}-{slugify(title)}"
        if cid in seen_ids:
            continue
        seen_ids.add(cid)
        plan.append((cid, str(title), "leftover"))
    kept = _kept_paths(result)
    for path in scratch_paths or []:
        if path in kept:
            continue
        cid = f"{obj['id']}-cleanup-{slugify(path)}"
        if cid in seen_ids:
            continue
        seen_ids.add(cid)
        plan.append((cid, f"Clean up scratch leftover {path}", "leftover"))
    for cid, title, _form in plan:
        existing = repo.get_objective(cid)
        if existing is not None and existing.get("title") != title:
            raise ApiError(409, "key_conflict",
                           f"objective {cid} already exists with a different title", "id")
    return plan


# ---------- done-check grading (R50 / R51) ----------

def _normalize_probes(probes):
    if isinstance(probes, dict):
        return [probes]
    if isinstance(probes, list):
        return [p for p in probes if isinstance(p, dict)]
    return []


def _probe_value(probes, *keys):
    for probe in _normalize_probes(probes):
        for key in keys:
            if key in probe:
                return True, probe[key]
    return False, None


def _truthy(value):
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in ("true", "yes", "ok", "pass", "passed", "exists")
    return bool(value)


def grade_done_check(repo, obj, result, probes, source):
    """Grade the done check once for a source. Never refuses."""
    tier = obj.get("done_tier") or "none"
    dealer_id = dealer_issue_id(obj)
    if dealer_id:
        has_merge, detail = merge_evidence(repo, obj)
        return {"state": "pass" if has_merge else "unmet", "tier": tier,
                "detail": f"dealer-linked from merge evidence alone: {detail}",
                "source": source}
    if tier == "none":
        return {"state": "missing", "tier": tier,
                "detail": "no done tier recorded", "source": source}
    if tier == "merged":
        if not obj.get("done_check"):
            return {"state": "missing", "tier": tier,
                    "detail": "no done check recorded", "source": source}
        has_merge, detail = merge_evidence(repo, obj)
        return {"state": "pass" if has_merge else "unmet", "tier": tier,
                "detail": detail, "source": source}
    if tier == "verified":
        if result is None:
            return {"state": "missing", "tier": tier,
                    "detail": "no stored result to verify against", "source": source}
        verified = result.get("verified") or []
        if not verified:
            return {"state": "unmet", "tier": tier,
                    "detail": "result has no verified entries", "source": source}
        ok = all(_field_ok(e.get("passes_now")) and e.get("passes_now") is not False
                 for e in verified if isinstance(e, dict))
        return {"state": "pass" if ok else "unmet", "tier": tier,
                "detail": f"{len(verified)} verified entr{'y' if len(verified)==1 else 'ies'} pass now",
                "source": source}
    if tier == "owner":
        answers = [e.get("body") for e in repo.list_objective_events(obj["id"], "answer")
                   if isinstance(e.get("body"), str) and e.get("body").strip()]
        if answers:
            return {"state": "pass", "tier": tier,
                    "detail": f"newest answer: {answers[-1][:160]}", "source": source}
        return {"state": "unmet", "tier": tier,
                "detail": "no owner answer recorded", "source": source}
    if tier == "file":
        found, value = _probe_value(probes, "file_exists")
        if not found:
            found, value = _probe_value(probes, "exists")
        if not found:
            return {"state": "ungraded", "tier": tier,
                    "detail": "no file_exists probe supplied", "source": source}
        if _truthy(value):
            return {"state": "pass", "tier": tier, "detail": "probe file_exists", "source": source}
        if value is False or (isinstance(value, str) and value.strip().lower() in ("false", "no", "missing")):
            return {"state": "unmet", "tier": tier, "detail": "probe reports file missing", "source": source}
        return {"state": "invalid", "tier": tier,
                "detail": f"unusable file_exists probe value {value!r}", "source": source}
    if tier == "url":
        found, value = _probe_value(probes, "url_status")
        if not found:
            found, value = _probe_value(probes, "status")
        if not found:
            return {"state": "ungraded", "tier": tier,
                    "detail": "no url_status probe supplied", "source": source}
        code = None
        if isinstance(value, int) and not isinstance(value, bool):
            code = value
        elif isinstance(value, str) and value.strip().isdigit():
            code = int(value.strip())
        if code is not None:
            state = "pass" if 200 <= code < 400 else "unmet"
            return {"state": state, "tier": tier,
                    "detail": f"probe url_status {code}", "source": source}
        if isinstance(value, str) and value.strip().lower() in ("ok", "pass", "passed"):
            return {"state": "pass", "tier": tier, "detail": "probe url_status ok", "source": source}
        return {"state": "invalid", "tier": tier,
                "detail": f"unusable url_status probe value {value!r}", "source": source}
    return {"state": "invalid", "tier": tier,
            "detail": f"unknown done tier {tier!r}", "source": source}


# ---------- quest_close rows for GET /work (R36) ----------

def _is_stale(obj, today):
    check_by = obj.get("check_by")
    return bool(today and check_by and str(check_by) < str(today))


def _is_verification_left(obj):
    return obj.get("status") == "review"


def quest_close_rows(repo, leader, today=""):
    """Rows for active quests ready to close: no open objectives, only
    stale objectives, or only verification left. Never done quests
    or misc. The no-open row carries done_when."""
    rows = []
    objectives = repo.list_objectives(leader)
    for quest in repo.list_quests(leader):
        qid = quest.get("id")
        if not qid or qid == "misc" or quest.get("state") != "active":
            continue
        in_quest = [o for o in objectives if o.get("quest") == qid]
        open_objs = [o for o in in_quest if o.get("status") not in ("done", "canceled")]
        if not open_objs:
            reason = "no_open"
        elif all(_is_stale(o, today) for o in open_objs):
            reason = "stale"
        elif all(_is_verification_left(o) for o in open_objs):
            reason = "verification"
        else:
            continue
        rows.append({
            "id": qid, "quest_id": qid, "quest": qid, "leader": leader,
            "state": quest.get("state"), "reason": reason,
            "done_when": quest.get("done_when"),
            "objective_ids": [o["id"] for o in in_quest],
            "open_objective_ids": [o["id"] for o in open_objs],
        })
    return rows


# ---------- handlers ----------

class ServiceHandlers:
    def __init__(self, repo, clock):
        self.repo = repo
        self.clock = clock

    # -- result submission (amendment 1) --
    def submitResult(self, ctx):
        repo, clock = self.repo, self.clock
        run = ctx["params"]["run"]
        body = ctx["body"] or {}
        with repo.atomic():
            if _result_locked(repo, run):
                raise ApiError(409, "result_locked",
                               "a verdict has been recorded for this run; its result is locked", "run")
            expected_ledger = _run_objective_id(repo, run)
            errors = validate_result_object(body, expected_run=run,
                                              expected_ledger=expected_ledger)
            if errors:
                field, message = errors[0]
                raise ApiError(422, "result_invalid", message, field)
            token = ctx.get("token") or {}
            leader = token.get("leader")
            if not leader and expected_ledger:
                obj = repo.get_objective(expected_ledger)
                leader = obj.get("leader") if obj else None
            rec = {"run": run, "leader": leader, "result": copy.deepcopy(body),
                   "received_at": clock.now_iso()}
            saved = repo.put_result(rec)
            saved["revision"] = repo.revision
            _event(repo, clock, "run.result", leader, run, {"status": body.get("status")})
            return 201, clean(saved), {}

    # -- stored result read (amendment 1) --
    def getRunResult(self, ctx):
        rec, _result = _stored_result_obj(self.repo, ctx["params"]["run"])
        if rec is None:
            raise ApiError(404, "result_missing",
                           f"no stored result for run {ctx['params']['run']}", "run")
        return 200, clean(rec), {}

    # -- run-end settle (R44) --
    def runEnd(self, ctx):
        repo, clock = self.repo, self.clock
        with repo.atomic():
            obj = _objective_or_404(repo, ctx["params"]["id"])
            body = ctx["body"] or {}
            run, state = body.get("run"), body.get("state")
            attempts = _attempt_for_run(repo, obj["id"], run)
            if not attempts:
                raise ApiError(404, "not_found",
                               f"run {run} is not linked to objective {obj['id']}", "run")
            if state not in TERMINAL_RUN_STATES:
                raise ApiError(422, "validation_failed",
                               f"run-end state {state!r} is not terminal", "state")
            existing = _evidence_lines(repo, obj["id"], "evidence")
            if any(f"run-end {run}:" in line for line in existing):
                return 200, clean(obj), {}
            if obj.get("status") in ("done", "canceled"):
                return 200, clean(obj), {}
            for att in attempts:
                rec = copy.deepcopy(att)
                rec["state"] = state if state in ATTEMPT_STATES else "complete"
                rec["updated_at"] = clock.now_iso()
                repo.upsert_attempt(rec)
            flagged = body.get("scratch_flagged") or []
            # NOT-1601 intent: record the run-end signal fact so the work
            # view knows the run ended even without the objective extra.
            existing_sig = repo.get_signal("run", run) if run else None
            sig_body = dict(existing_sig.get("body") or {}) if existing_sig else {}
            sig_body["state"] = state
            if existing_sig:
                sig_rec = copy.deepcopy(existing_sig)
                sig_rec["body"] = sig_body
                sig_rec["observed_at"] = clock.now_iso()
                repo.put_signal(sig_rec)
            elif run:
                repo.put_signal({
                    "kind": "run", "key": run, "leader": obj.get("leader"),
                    "body": sig_body, "observed_at": clock.now_iso(),
                    "version": 1, "extra": {}})
            extra = _extra(obj)
            pending = list(extra.get("pending_scratch") or [])
            pending.append({"run": run, "paths": list(flagged)})
            extra["pending_scratch"] = pending
            extra["last_run_end"] = {"run": run, "state": state,
                                     "scratch_flagged": list(flagged),
                                     "at": clock.now_iso()}
            new = copy.deepcopy(obj)
            new["status"] = "review"
            new["waiting_on"] = "none"
            new["extra"] = extra
            saved = repo.upsert_objective(new)
            node = body.get("node") or body.get("host") or body.get("worker")
            line = f"{_pt_stamp(clock)} run-end {run}: {state}"
            if state == "lost":
                line += f" (lost on {node})" if node else " (lost)"
            _append_evidence(repo, clock, obj, line)
            release_run_claims(repo, objective_id=obj["id"], run=run)
            _event(repo, clock, "objective.run_end", obj.get("leader"), obj["id"],
                   {"run": run, "state": state})
            return 200, clean(saved), {}

    # -- interrupted-attempt grading (NOT-1678) --
    def gradeInterruptedAttempt(self, ctx):
        """Grade one interrupted attempt against the objective's
        existing done check, without a successful run result.

        Keyed by objective + attempt. Reuses ``grade_done_check``
        (so Dealer-linked objectives are graded from merge evidence
        alone, never from probes or a result). A pass closes the
        objective done; any other grade lands in review with an
        explicit review reason. The grade is durable exactly once
        per attempt: replaying returns the stored grade
        (``replayed``) with no new evidence, no new attempt and no
        further status change. On an open objective the
        latest-attempt check runs first, so a superseded attempt is
        refused 409 ``not_latest_attempt`` — never a replay of its
        stored grade — and mutates nothing; on a done/canceled
        objective the closed 422 (field status) precedes it
        (NOT-1930)."""
        repo, clock = self.repo, self.clock
        with repo.atomic():
            obj = _objective_or_404(repo, ctx["params"]["id"])
            leader = ctx["params"].get("l")
            if leader and obj.get("leader") != leader:
                raise ApiError(404, "not_found",
                               f"objective {obj['id']} not found", "id")
            aid = ctx["params"].get("aid")
            attempt = repo.get_attempt(aid) if aid else None
            if attempt is None or attempt.get("objective_id") != obj["id"] \
                    or (leader and attempt.get("leader") != leader):
                raise ApiError(404, "not_found", f"attempt {aid} not found", "aid")

            attempts = _attempts_for(repo, obj["id"])
            is_latest = bool(attempts) and attempts[-1].get("id") == aid
            prior = (_extra(obj).get("interrupted_grades") or {}).get(aid)
            # A stored grade for the still-latest attempt replays
            # first (NOT-1678) — including when that grade itself
            # closed the objective done. Otherwise (NOT-1930) the
            # closed guard precedes the latest-attempt and
            # attempt-state checks: grading any other attempt of a
            # done/canceled objective is the closed 422 (field
            # status), never a 409 not_latest_attempt for a
            # superseded attempt, and mutates nothing. On an open
            # objective the latest check still runs before any
            # superseded replay (NOT-1678).
            if is_latest and prior is not None:
                out = copy.deepcopy(prior)
                out["replayed"] = True
                return 200, out, {}
            if obj.get("status") in ("done", "canceled"):
                raise ApiError(422, "validation_failed",
                               f"objective is {obj.get('status')}", "status")
            if not is_latest:
                raise ApiError(409, "not_latest_attempt",
                               f"attempt {aid} is not the latest attempt of {obj['id']}",
                               "aid")
            if prior is not None:
                out = copy.deepcopy(prior)
                out["replayed"] = True
                return 200, out, {}

            state = attempt.get("state")
            if state not in INTERRUPTED_ATTEMPT_STATES:
                raise ApiError(422, "validation_failed",
                               f"attempt {aid} is {state}; interrupted grading needs "
                               f"an accepted, uncertain, failed or complete attempt",
                               "state")

            body = ctx["body"] or {}
            probes = body.get("probes") or []
            run = attempt.get("run")
            source = run or aid
            _rec, result = _stored_result_obj(repo, run)
            if result is not None and result.get("ledger") is not None \
                    and result.get("ledger") != obj["id"]:
                result = None  # another objective's result never passes this one
            if dealer_issue_id(obj):
                result = None  # Dealer-linked: merge evidence alone (R51)
            grade = grade_done_check(repo, obj, result, probes, source)

            extra_att = attempt.get("extra") or {}
            capped = bool(extra_att.get("capped") or extra_att.get("cap_reason"))
            context = (f"interrupted attempt {aid} ({state}"
                       f"{', capped' if capped else ''}): {grade['detail']}")
            passed = grade["state"] == "pass"
            outcome = "done" if passed else "review"
            review_reason = None if passed else context
            line = (f"{_pt_stamp(clock)} interrupted done check {grade['state']} "
                    f"({grade['tier']}): attempt {aid} source {source}: "
                    f"{grade['detail'] if passed else review_reason}")
            record = {
                "objective_id": obj["id"], "attempt_id": aid, "run": run,
                "source": source, "outcome": outcome, "status": outcome,
                "grade": copy.deepcopy(grade),
                "done_check_grade": copy.deepcopy(grade),
                "review_reason": review_reason, "evidence": line,
                "graded_at": clock.now_iso(), "replayed": False,
            }

            new = copy.deepcopy(obj)
            new_extra = _extra(new)
            grades = dict(new_extra.get("interrupted_grades") or {})
            grades[aid] = copy.deepcopy(record)
            new_extra["interrupted_grades"] = grades
            new_extra["last_interrupted_grade"] = copy.deepcopy(record)
            new["status"] = outcome
            new["waiting_on"] = "none"
            new["extra"] = new_extra
            repo.upsert_objective(new)
            existing = _evidence_lines(repo, obj["id"], "evidence")
            if not any(f"interrupted done check " in l and f"attempt {aid}" in l
                       for l in existing):
                _append_evidence(repo, clock, obj, line)
            if run:
                release_run_claims(repo, objective_id=obj["id"], run=run)
            else:
                release_run_claims(repo, objective_id=obj["id"], run=None)
            _event(repo, clock, "objective.interrupted_grade", obj.get("leader"),
                   obj["id"], {"attempt_id": aid, "outcome": outcome,
                               "grade_state": grade["state"]})
            return 200, copy.deepcopy(record), {}

    # -- record (R45-R51) --
    def recordObjective(self, ctx):
        repo, clock = self.repo, self.clock
        token = ctx.get("token") or {}
        with repo.atomic():
            obj = _objective_or_404(repo, ctx["params"]["id"])
            body = ctx["body"] or {}
            source = body.get("source")
            status_req = body.get("status")
            waiting_req = body.get("waiting_on")
            ask_req = body.get("ask") if "ask" in body else None
            probes = body.get("probes") or []

            dealer_id = dealer_issue_id(obj)
            dealer_linked = dealer_id is not None

            # NOT-1930 (quest-model rule 6, "Done stays done"): settlement
            # never moves a closed objective. A late or lost run end, a
            # repeated record, an older-run replay after a newer attempt
            # exists, or a newer attempt's failed outcome arriving after
            # a done/canceled close returns the objective unchanged —
            # no status, waiting, evidence, event, version or
            # close-metadata (extra.last_record) write — mirroring the
            # runEnd closed guard above. This check precedes the
            # not_latest_run refusal below: on a closed objective an
            # older source is a no-op, not a 409. Only an explicit
            # authorized reopen (updateObjective status patch) restores
            # closed work to settlement. The response echoes the
            # closing record: recorded_source, leftovers and
            # scratch_flagged come from extra.last_record, and no new
            # objective.recorded event is written.
            if obj.get("status") in ("done", "canceled"):
                closed_last = _extra(obj).get("last_record") or {}
                if not isinstance(closed_last, dict):
                    closed_last = {}
                out = clean(obj)
                out["recorded_source"] = closed_last.get("source")
                out["children"] = []
                out["created_children"] = []
                out["leftovers"] = copy.deepcopy(closed_last.get("leftovers") or [])
                out["scratch_flagged"] = list(closed_last.get("scratch_flagged") or [])
                return 200, out, {}

            attempts = _attempts_for(repo, obj["id"])
            linked_runs = [a.get("run") for a in attempts if a.get("run")]
            stored_rec, result = _stored_result_obj(repo, source)
            signal_run = repo.get_signal("run", source) if source else None
            claim_run = any(c.get("run") == source and c.get("objective_id") == obj["id"]
                            for c in repo.list_claims())
            is_run_source = bool(source in linked_runs or stored_rec is not None
                                 or signal_run or claim_run)
            if is_run_source and linked_runs and _latest_run(repo, obj["id"]) != source:
                raise ApiError(409, "not_latest_run",
                               f"source {source} is not the latest run of {obj['id']}", "source")

            if dealer_linked:
                result = None  # R51: never validated or graded from result

            # final status: explicit, else outcome, else stored status
            if status_req:
                final_status = status_req
            elif is_run_source and result is not None:
                outcome = result.get("outcome")
                if outcome in OUTCOME_TO_STATUS:
                    final_status = OUTCOME_TO_STATUS[outcome]
                elif result.get("status") == "complete":
                    final_status = "done"
                elif result.get("status") in ("failed", "uncertain"):
                    final_status = "review"
                else:
                    final_status = obj.get("status")
            else:
                final_status = obj.get("status")

            if final_status == "done" and is_run_source and not dealer_linked \
                    and stored_rec is None:
                raise ApiError(422, "result_missing",
                               f"no stored result for run {source}", "source")

            if is_run_source and result is not None and not dealer_linked:
                errors = []
                if result.get("run") is not None and result.get("run") != source:
                    errors.append(("/run", "stored result run does not match the source run"))
                if result.get("ledger") is not None and result.get("ledger") != obj["id"]:
                    errors.append(("/ledger", "stored result ledger does not match this objective"))
                errors += [(f, m) for f, m in validate_result_entries(result)
                           if f not in ("/outcome",)]
                # outcome itself was already mapped above; a bad outcome
                # present in the stored result is still a refusal reason
                errors += [(f, m) for f, m in validate_result_entries(result)
                           if f == "/outcome"]
                if errors:
                    field, message = errors[0]
                    code = "result_invalid"
                    raise ApiError(422, code, message, field)

            if dealer_linked and final_status == "done":
                has_merge, detail = merge_evidence(repo, obj)
                if not has_merge and isinstance(body.get("summary"), str) \
                        and "merg" in body["summary"].lower():
                    # the supervisor's own one-line Dealer result stating
                    # the merge landed is merge evidence (parity R51)
                    has_merge, detail = True, "record summary states the merge"
                if not has_merge:
                    raise ApiError(422, "merged_check_unresolvable",
                                   f"dealer-linked objective may not record done "
                                   f"without merge evidence: {detail}", "source")

            # waiting_on / ask (R17, R42)
            effective_ask = ask_req if ask_req else obj.get("ask")
            if waiting_req:
                final_waiting = waiting_req
            elif ask_req:
                final_waiting = "owner"
            else:
                final_waiting = obj.get("waiting_on") or "none"
            if ask_req:
                final_waiting = "owner"
            # NOT-1927: waiting_on owner with no concrete ask records
            # as-is and warns `ask_required` (below, from the merged-row
            # warnings) instead of refusing the record. The run-source
            # override next still settles the wait to none when the
            # record itself names no wait.
            if is_run_source and not dealer_linked \
                    and not ask_req and not waiting_req:
                # a run-source record settles the wait with the run
                # (parity R46/R47: review/done records land on none)
                final_waiting = "none"

            # summary for the automated evidence line
            if is_run_source and result is not None:
                summary = result.get("summary") or f"recorded {final_status}"
            elif body.get("summary"):
                summary = body["summary"]
            elif dealer_linked:
                summary = f"dealer {source} recorded {final_status}"
            else:
                summary = f"recorded {final_status}"

            # children plan: leftovers from the stored result + scratch
            extra = _extra(obj)
            scratch_paths = []
            for pending in extra.get("pending_scratch") or []:
                scratch_paths += list(pending.get("paths") or [])
            scratch_paths += list(body.get("scratch_flagged") or [])
            effective_result = result if (is_run_source and not dealer_linked) else None
            plan = _plan_children(repo, obj, effective_result, scratch_paths,
                                  token.get("session"))

            grade = None
            if final_status == "done":
                grade = grade_done_check(repo, obj, effective_result, probes, source)

            # ---- write phase (inside the repository transaction) ----
            created_ids = []
            for cid, title, form in plan:
                if repo.get_objective(cid) is None:
                    repo.upsert_objective(
                        _child_record(obj, cid, title, token.get("session"), form))
                    created_ids.append(cid)
            # refresh obj after child writes (ids only; parent unchanged)
            current = repo.get_objective(obj["id"]) or obj
            extra = _extra(current)
            recorded = list(extra.get("recorded_sources") or [])
            if source not in recorded:
                recorded.append(source)
            extra["recorded_sources"] = recorded
            extra["last_record"] = {"source": source, "status": final_status,
                                    "waiting_on": final_waiting, "probes": probes}
            if grade is not None:
                grades = dict(extra.get("done_grades") or {})
                grades[source] = grade
                extra["done_grades"] = grades
            # pending scratch for this source is consumed at record
            pending = [p for p in (extra.get("pending_scratch") or [])
                       if not (is_run_source and p.get("run") == source)]
            if pending:
                extra["pending_scratch"] = pending
            elif "pending_scratch" in extra:
                extra["pending_scratch"] = []
            new = copy.deepcopy(current)
            new["status"] = final_status
            new["waiting_on"] = final_waiting
            if ask_req:
                new["ask"] = ask_req
                new["asked_at"] = clock.now_iso()
                new["reported"] = True
            elif "ask" in body and ask_req is None and waiting_req != "owner":
                new["ask"] = None
            new["extra"] = extra
            saved = repo.upsert_objective(new)

            existing_lines = _evidence_lines(repo, obj["id"], "evidence")
            core = f"automated {source}: {summary}"
            if not any(core in line for line in existing_lines):
                _append_evidence(repo, clock, obj, f"{_pt_stamp(clock)} {core}")

            if grade is not None and not dealer_linked:
                # dealer-linked records are never graded from a result, so
                # they take no grading evidence line either (parity R51);
                # the grade still rides on the response for non-dealer done
                existing_after = _evidence_lines(repo, obj["id"], "evidence")
                if not any(line.startswith("done check ")
                           and f"source {source}" in line for line in existing_after):
                    _append_evidence(
                        repo, clock, obj,
                        f"done check {grade['state']} ({grade['tier']}): "
                        f"source {source}: {grade['detail']}")

            if final_status in ("done", "canceled"):
                if is_run_source:
                    release_run_claims(repo, objective_id=obj["id"], run=source)
                else:
                    release_run_claims(repo, objective_id=obj["id"], run=None)

            _event(repo, clock, "objective.recorded", obj.get("leader"), obj["id"],
                   {"source": source, "status": final_status})

            out = clean(saved)
            # NOT-1927: named wait/merged warnings for the recorded
            # row ride `warnings` and fold into the plain `warning`
            # string; they never refuse the record. The done-check
            # warning (NOT-1905) leads that string — "checked and
            # false" for a graded unmet, "not checked: <why>" for
            # ungraded/invalid/missing, never Dealer-linked or on
            # pass — with any wait warnings joined after it, as the
            # OpenAPI contract promises. An answer-event read failure
            # surfaces by name (stale_ask_unverifiable, with its
            # cause) instead of a silent stale verdict.
            stale, stale_error = newer_answer_check(repo, new)
            wait_warnings = format_write_warnings(write_warnings(
                new, stale=stale, stale_error=stale_error))
            parts = []
            if grade is not None and not dealer_linked:
                if grade.get("state") == "unmet":
                    parts.append(
                        f"done check checked and false ({grade.get('tier')}): "
                        f"{grade.get('detail')}")
                elif grade.get("state") in ("ungraded", "invalid", "missing"):
                    parts.append(
                        f"done check not checked: ({grade.get('tier')}) "
                        f"{grade.get('detail')}")
            parts.extend(wait_warnings)
            if wait_warnings:
                out["warnings"] = wait_warnings
            if parts:
                out["warning"] = "; ".join(parts)
            out["recorded_source"] = source
            out["children"] = [cid for cid, _t, _f in plan]
            out["created_children"] = created_ids
            if grade is not None:
                out["done_check_grade"] = grade
                out["grade"] = grade
            unverified = []
            if final_status == "done" and effective_result is not None:
                unverified = copy.deepcopy(effective_result.get("unverified") or [])
            out["unverified"] = unverified
            return 200, out, {}

    # -- quest close (R36) --
    def closeQuest(self, ctx):
        repo, clock = self.repo, self.clock
        with repo.atomic():
            quest = repo.get_quest(ctx["params"]["id"])
            if quest is None:
                raise ApiError(404, "not_found", "quest not found", "id")
            if quest.get("state") in ("done", "dropped"):
                return 200, clean(quest), {}
            body = ctx["body"] or {}
            # NOT-1932: two distinct close outcomes. `done` is the
            # existing close (finish line met, one line of evidence).
            # `dropped` is the owner-agreed drop: the reason plus the
            # owner's agreeing words. Neither close touches the
            # quest's objectives — open ones stay open and surface on
            # the finished-but-open list (quest_closed) for leader
            # action, and a done close is never refused for them.
            outcome = body.get("outcome", "done")
            if outcome not in ("done", "dropped"):
                raise ApiError(422, "validation_failed",
                               f"unknown quest close outcome {outcome}", "outcome")
            if outcome == "dropped":
                reason = body.get("reason", body.get("drop_reason"))
                if not quest_readable(reason):
                    raise ApiError(422, "validation_failed",
                                   "a dropped quest needs the agreed reason", "reason")
                if not quest_readable(body.get("owner_quote")):
                    raise ApiError(422, "owner_quote_required",
                                   "owner_quote is required", "owner_quote")
                if not quest_readable(body.get("source")):
                    raise ApiError(422, "owner_quote_required",
                                   "source is required", "source")
                rec = copy.deepcopy(quest)
                rec["state"] = "dropped"
                rec["outcome"] = "dropped"
                rec["drop_reason"] = reason
                rec["evidence"] = reason
                rec["pause_reason"] = None
                extra = dict(rec.get("extra") or {})
                extra["close_evidence"] = reason
                extra["drop_reason"] = reason
                extra["closed_date"] = clock.today_iso()
                rec["extra"] = extra
                rec = with_quest_history_entry(rec, {
                    "action": "drop", "reason": reason,
                    "owner_quote": body["owner_quote"], "source": body["source"],
                    "at": clock.now_iso(),
                })
                saved = repo.upsert_quest(rec)
                _event(repo, clock, "quest.closed", quest.get("leader"), quest["id"],
                       {"outcome": "dropped", "reason": reason, "evidence": reason})
                _event(repo, clock, "quest.dropped", quest.get("leader"), quest["id"],
                       {"reason": reason, "owner_quote": body["owner_quote"],
                        "source": body["source"]})
                return 200, clean(saved), {}
            evidence = body.get("evidence")
            if not (isinstance(evidence, str) and evidence.strip()):
                # backward-compatible fake callers may send a done
                # date alone; the rule needs an evidence statement
                if not body.get("done"):
                    raise ApiError(422, "validation_failed",
                                   "quest close needs an evidence statement", "evidence")
                evidence = body.get("done")
            if not quest.get("done_when"):
                raise ApiError(422, "done_when_missing",
                               "quest has no done_when finish line", "done_when")
            rec = copy.deepcopy(quest)
            rec["state"] = "done"
            rec["outcome"] = "done"
            rec["pause_reason"] = None
            rec["done"] = body.get("done") or clock.today_iso()
            rec["evidence"] = evidence
            extra = dict(rec.get("extra") or {})
            extra["close_evidence"] = evidence
            rec["extra"] = extra
            saved = repo.upsert_quest(rec)
            _event(repo, clock, "quest.closed", quest.get("leader"), quest["id"],
                   {"evidence": evidence, "outcome": "done"})
            return 200, clean(saved), {}

    # -- work view with quest_close rows --
    def getWork(self, ctx):
        repo, clock = self.repo, self.clock
        leader = ctx["params"]["l"]
        objs = [o for o in repo.list_objectives(leader)
                if o.get("status") not in ("done", "canceled")]
        body = {
            "leader": leader, "revision": repo.revision,
            "objectives": [clean(o) for o in objs],
            "claims": [clean(c) for c in repo.list_claims(leader)],
            "attempts": [clean(a) for a in repo.list_attempts() if a.get("leader") == leader],
            "quest_close": quest_close_rows(repo, leader, clock.today_iso()),
        }
        return 200, body, {}

    # -- merged-tier validation half of /update (R50) --
    def updateObjective(self, ctx):
        repo, clock = self.repo, self.clock
        with repo.atomic():
            obj = _objective_or_404(repo, ctx["params"]["id"])
            merged = merge_objective_fields(obj, ctx["body"] or {})
            merged["session"] = obj.get("session")
            merged["raised_in"] = obj.get("raised_in")
            # NOT-1927: the merged-tier named-link problem warns
            # (named `merged_check_unresolvable`) instead of refusing.
            merged_warning = validate_merged_check(merged)
            saved = repo.upsert_objective(merged)
            _event(repo, clock, "objective.updated", ctx["params"]["l"], saved["id"])
            out = clean(saved)
            if merged_warning:
                out["warnings"] = [f"{merged_warning['code']}: "
                                   f"{merged_warning['message']}"]
            return 200, out, {}
