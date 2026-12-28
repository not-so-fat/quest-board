"""`quest` thin HTTP client and `quest-service serve|fake` commands.

quest exit codes: 0 ok, 1 refused (documented error from the service),
2 error (transport failure, unreadable input, bad usage).
"""
import argparse
import json
import os
import sys
from pathlib import Path

from .client import QuestApiError, QuestClient, QuestTransportError
from .validation import Validator

DATA_DIR = Path(__file__).parent / "data"

_BODY_ATTRS = {
    "form": "form", "title": "title", "ask": "ask", "body_text": "body",
    "to": "to", "source": "source", "state": "state", "goal": "goal_id",
    "summary": "summary", "done_when": "done_when", "by": "by",
    "label": "label", "why": "why", "priority": "priority",
    "review_date": "review_date", "banner": "banner", "color": "color",
    "session": "session", "run": "run", "key": "key", "kind": "kind",
    "quest": "quest", "check_by": "check_by", "status": "status",
    "schedule": "schedule", "timezone": "timezone", "instructions": "instructions",
    "scheduler": "scheduler", "action_class": "action_class",
    "done_tier": "done_tier", "done_check": "done_check",
    "no_goal_reason": "no_goal_reason",
}


def _collect_body(args):
    body = {}
    for attr, key in _BODY_ATTRS.items():
        value = getattr(args, attr, None)
        if value is not None:
            body[key] = value
    if getattr(args, "enabled", None):
        body["enabled"] = True
    if getattr(args, "focus", None):
        body["focus"] = list(args.focus)
    for scope in getattr(args, "scope", None) or []:
        body.setdefault("scopes", []).append(scope)
    for item in getattr(args, "set", None) or []:
        key, _, raw = item.partition("=")
        try:
            body[key] = json.loads(raw)
        except ValueError:
            body[key] = raw
    return body


def _add_common(p):
    p.add_argument("--leader")
    p.add_argument("--id")
    p.add_argument("--aid")
    p.add_argument("--run")
    p.add_argument("--if-match", type=int)
    p.add_argument("--idempotency-key")
    p.add_argument("--set", action="append", help="KEY=JSONVALUE, repeatable")
    p.add_argument("--form")
    p.add_argument("--title")
    p.add_argument("--body", dest="body_text")
    p.add_argument("--ask")
    p.add_argument("--to")
    p.add_argument("--source")
    p.add_argument("--state")
    p.add_argument("--goal")
    p.add_argument("--summary")
    p.add_argument("--done-when")
    p.add_argument("--by")
    p.add_argument("--label")
    p.add_argument("--why")
    p.add_argument("--priority", type=int)
    p.add_argument("--review-date")
    p.add_argument("--banner")
    p.add_argument("--color")
    p.add_argument("--session")
    p.add_argument("--key")
    p.add_argument("--kind")
    p.add_argument("--quest")
    p.add_argument("--check-by")
    p.add_argument("--status")
    p.add_argument("--schedule")
    p.add_argument("--timezone")
    p.add_argument("--instructions")
    p.add_argument("--scheduler")
    p.add_argument("--action-class")
    p.add_argument("--done-tier")
    p.add_argument("--done-check")
    p.add_argument("--no-goal-reason")


def _build_quest_parser():
    parser = argparse.ArgumentParser(prog="quest", description="Quest service client")
    parser.add_argument("--base-url", default=os.environ.get("QUEST_SERVICE_URL", "http://127.0.0.1:8765"))
    parser.add_argument("--token", default=os.environ.get("QUEST_SERVICE_TOKEN"))
    parser.add_argument("--token-file", default=os.environ.get("QUEST_SERVICE_TOKEN_FILE"))
    parser.add_argument("--json", action="store_true", help="emit JSON (the default)")
    sub = parser.add_subparsers(dest="group")

    def group(name):
        p = sub.add_parser(name)
        return p.add_subparsers(dest="action")

    def leaf(parent, name, extra=None):
        p = parent.add_parser(name)
        _add_common(p)
        if extra:
            extra(p)
        return p

    g = group("goals")
    leaf(g, "list"); leaf(g, "create"); leaf(g, "change")
    g = group("quests")
    leaf(g, "list"); leaf(g, "create"); leaf(g, "update"); leaf(g, "close")

    def focus_args(p):
        p.add_argument("--focus", action="append", help="quest ID, repeatable (max 3)")
    leaf(group("focus"), "set", focus_args)

    def routine_args(p):
        p.add_argument("--enabled", action="store_true", help="enable on create (the default)")
        p.add_argument("--disabled", action="store_true", help="create paused")
    g = group("routines")
    leaf(g, "list")
    leaf(g, "create", routine_args)
    leaf(g, "pause")
    leaf(g, "resume")
    leaf(g, "tick")

    g = group("objectives")
    for name in ["list", "get", "context", "create", "update", "evidence", "ask",
                 "answer", "reported", "hold", "resume", "handover", "accept",
                 "claim", "attempts", "attempt-accept", "attempt-uncertain",
                 "attempt-fail", "attempt-complete", "attempt-reconcile",
                 "run-end", "record"]:
        leaf(g, name)

    leaf(group("work"), "get")
    leaf(group("asks"), "get")
    leaf(group("board"), "get")

    def claims_args(p):
        pass
    leaf(group("claims"), "list", claims_args)

    def events_args(p):
        p.add_argument("--after", type=int)
    leaf(group("events"), "list", events_args)

    def signal_args(p):
        p.add_argument("--signal-kind", dest="signal_kind")
    leaf(group("signals"), "put", signal_args)

    def auto_args(p):
        p.add_argument("--enabled", action="store_true")
    leaf(group("auto-start"), "put", auto_args)

    g = group("tokens")
    def token_args(p):
        p.add_argument("--scope", action="append")
        p.add_argument("--token-run", dest="token_run")
    leaf(g, "create", token_args); leaf(g, "revoke")

    g = group("imports")
    leaf(g, "create"); leaf(g, "get"); leaf(g, "update"); leaf(g, "activate"); leaf(g, "abort")

    leaf(group("runs"), "result")

    g = group("result")
    p = g.add_parser("submit")
    p.add_argument("--check", action="store_true", help="validate offline against agent-result/1")
    p.add_argument("--run")
    p.add_argument("--input", help="file to read the agent-result/1 object from (default stdin)")
    p.add_argument("--idempotency-key")
    return parser


def _check_result(payload):
    schema = json.loads((DATA_DIR / "agent-result-1.schema.json").read_text())
    errors = Validator(schema).validate(payload, schema)
    for e in errors:
        print(f"invalid agent-result/1 at {e.path}: {e.message}", file=sys.stderr)
    return 1 if errors else 0


def _dispatch(client, args):
    group, action = args.group, args.action
    body = _collect_body(args)
    kw = {"body": body, "idempotency_key": args.idempotency_key,
          "expected_version": args.if_match}
    L, I, A = args.leader, args.id, args.aid
    if group == "goals":
        if action == "list": return client.listGoals(L)
        if action == "create": return client.createGoal(L, **kw)
        if action == "change": return client.changeGoal(L, I, **kw)
    if group == "quests":
        if action == "list": return client.listQuests(L)
        if action == "create": return client.createQuest(L, **kw)
        if action == "update": return client.updateQuest(L, I, **kw)
        if action == "close": return client.closeQuest(L, I, **kw)
    if group == "focus" and action == "set":
        return client.setFocus(L, **kw)
    if group == "routines":
        if action == "list": return client.listRoutines(L)
        if action == "create":
            if I and "id" not in body:
                body["id"] = I
            if getattr(args, "disabled", False):
                body["enabled"] = False
            elif getattr(args, "enabled", False):
                body["enabled"] = True
            return client.createRoutine(L, **kw)
        if action == "pause": return client.pauseRoutine(L, I, **kw)
        if action == "resume": return client.resumeRoutine(L, I, **kw)
        if action == "tick": return client.tickRoutines(L, **kw)
    if group == "objectives":
        table = {
            "list": lambda: client.listObjectives(L, status=args.status, quest=args.quest),
            "get": lambda: client.getObjective(L, I),
            "context": lambda: client.getObjectiveContext(L, I),
            "create": lambda: client.createObjective(L, **kw),
            "update": lambda: client.updateObjective(L, I, **kw),
            "evidence": lambda: client.addEvidence(L, I, **kw),
            "ask": lambda: client.askObjective(L, I, **kw),
            "answer": lambda: client.answerObjective(L, I, **kw),
            "reported": lambda: client.reportObjective(L, I, **kw),
            "hold": lambda: client.holdObjective(L, I, **kw),
            "resume": lambda: client.resumeObjective(L, I, **kw),
            "handover": lambda: client.handoverObjective(L, I, **kw),
            "accept": lambda: client.acceptObjective(L, I, **kw),
            "claim": lambda: client.claimObjective(L, I, **kw),
            "attempts": lambda: client.createAttempt(L, I, **kw),
            "attempt-accept": lambda: client.acceptAttempt(L, I, A, **kw),
            "attempt-uncertain": lambda: client.uncertainAttempt(L, I, A, **kw),
            "attempt-fail": lambda: client.failAttempt(L, I, A, **kw),
            "attempt-complete": lambda: client.completeAttempt(L, I, A, **kw),
            "attempt-reconcile": lambda: client.reconcileAttempt(L, I, A, **kw),
            "run-end": lambda: client.runEnd(L, I, **{**kw, "body": {**body, "run": args.run or body.get("run"),
                                                                     "state": args.state or body.get("state")}}),
            "record": lambda: client.recordObjective(L, I, **kw),
        }
        return table[action]()
    if group == "work": return client.getWork(L)
    if group == "asks": return client.getAsks(L)
    if group == "board": return client.getBoard(L)
    if group == "claims": return client.listClaims(key=args.key)
    if group == "events": return client.listEvents(after=args.after)
    if group == "signals":
        return client.putSignal(args.signal_kind, args.key, **kw)
    if group == "auto-start":
        return client.putAutoStart(body={"leader": L, "enabled": bool(args.enabled),
                                         **{k: v for k, v in body.items() if k != "leader"}},
                                   idempotency_key=args.idempotency_key)
    if group == "tokens":
        if action == "create":
            if getattr(args, "token_run", None):
                body["run"] = args.token_run
            return client.createToken(body=body, idempotency_key=args.idempotency_key)
        return client.deleteToken(I, idempotency_key=args.idempotency_key)
    if group == "imports":
        if action == "create": return client.createImport(**kw)
        if action == "get": return client.getImport(I)
        if action == "update": return client.updateImport(I, **kw)
        if action == "activate": return client.activateImport(I, **kw)
        if action == "abort": return client.abortImport(I, **kw)
    if group == "runs":
        return client.getRunResult(args.run)
    raise ValueError(f"unknown command {group} {action}")


def main_quest(argv=None):
    parser = _build_quest_parser()
    args = parser.parse_args(argv)
    if not args.group:
        parser.print_usage(sys.stderr)
        return 2
    if args.group == "result":
        raw = Path(args.input).read_text() if args.input else sys.stdin.read()
        try:
            payload = json.loads(raw)
        except ValueError:
            print("invalid agent-result/1 at /: input is not valid JSON", file=sys.stderr)
            return 2
        if args.check:
            return _check_result(payload)
        run = args.run or (payload.get("run") if isinstance(payload, dict) else None)
        if not run:
            print("invalid agent-result/1 at /run: run required (--run or body.run)", file=sys.stderr)
            return 2
        client = QuestClient(args.base_url, token=args.token, token_file=args.token_file)
        try:
            result = client.submitResult(run, payload, idempotency_key=args.idempotency_key)
        except QuestApiError as exc:
            print(json.dumps({"code": exc.code, "message": exc.message, "field": exc.field}))
            return 1
        except QuestTransportError as exc:
            print(f"quest: {exc}", file=sys.stderr)
            return 2
        print(json.dumps(result))
        return 0
    client = QuestClient(args.base_url, token=args.token, token_file=args.token_file)
    try:
        result = _dispatch(client, args)
    except QuestApiError as exc:
        print(json.dumps({"code": exc.code, "message": exc.message, "field": exc.field}))
        return 1
    except QuestTransportError as exc:
        print(f"quest: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(result))
    return 0


# ---------- quest-service ----------

def _seed_tokens_from_file(repo, path):
    data = json.loads(Path(path).read_text())
    tokens = data.get("tokens", data) if isinstance(data, dict) else data
    for tok in tokens:
        rec = dict(tok)
        if "secret" in rec:
            rec["_secret"] = rec.pop("secret")
        existing = repo.get_token(rec.get("id")) if rec.get("id") else None
        # reseeding identical tokens on restart must not move the revision
        if existing is not None and all(existing.get(k) == rec.get(k) for k in
                                        ("_secret", "leader", "session", "run", "scopes", "label")) \
                and not existing.get("revoked"):
            continue
        repo.put_token(rec)


def main_service(argv=None):
    parser = argparse.ArgumentParser(prog="quest-service")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("serve", "fake"):
        p = sub.add_parser(name)
        p.add_argument("--host", default="127.0.0.1")
        p.add_argument("--port", type=int, default=1913 if name == "serve" else 8765)
        p.add_argument("--fixtures", help="fake only: state file or directory of state JSON")
        p.add_argument("--token-file", help="JSON list of token records (with secret) to seed")
        if name == "serve":
            p.add_argument("--db", default=os.environ.get("QUEST_SERVICE_DB", "quest-service.db"),
                           help="SQLite store path (serve only)")
            p.add_argument("--tick-seconds", type=float, default=30,
                           help="seconds between in-service routine ticks (0 disables; serve only)")
    bp = sub.add_parser("backup", help="daily backup of the SQLite store to a copy file")
    bp.add_argument("--db", required=True, help="SQLite store path")
    bp.add_argument("--out", required=True, help="backup destination path")
    args = parser.parse_args(argv)

    if args.command == "backup":
        from .sqlite_repository import SQLiteRepository
        repo = SQLiteRepository(args.db)
        try:
            revision = repo.backup(args.out)
        finally:
            repo.close()
        print(json.dumps({"out": args.out, "revision": revision}))
        return 0

    from .http_api import load_fixtures_dir, make_server
    from .repository import InMemoryRepository

    if args.command == "serve":
        from .sqlite_repository import SQLiteRepository
        repo = SQLiteRepository(args.db)
    else:
        repo = InMemoryRepository()
    if args.token_file:
        _seed_tokens_from_file(repo, args.token_file)
    server = make_server(args.host, args.port, repo, mode=args.command)
    if args.command == "serve" and getattr(args, "tick_seconds", 0) and args.tick_seconds > 0:
        # The local service fires its own routines: tick in-process
        # on the service clock instead of relying on an external
        # scheduler. Occurrences are keyed by leader+routine+due
        # instant, so overlapping or repeated ticks cannot duplicate.
        import threading
        from .service import ServiceHandlers as _RoutineServiceHandlers

        def _ticker():
            handlers = _RoutineServiceHandlers(repo, server.clock)
            while True:
                try:
                    handlers.tick_all_routines()
                except Exception as exc:  # keep serving; next tick retries
                    print(f"quest-service routine tick failed: {exc}", file=sys.stderr)
                threading.Event().wait(args.tick_seconds)

        threading.Thread(target=_ticker, name="routine-ticker", daemon=True).start()
    if args.command == "fake":
        fixtures = args.fixtures or str(DATA_DIR / "fake-fixtures" / "two-leaders.json")
        if Path(fixtures).exists():
            load_fixtures_dir(repo, fixtures)
    host, port = server.server_address[:2]
    print(f"quest-service {args.command} listening on http://{host}:{port}", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "quest":
        return main_quest(argv[1:])
    return main_service(argv)


if __name__ == "__main__":
    raise SystemExit(main())
