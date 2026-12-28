"""Repository conformance suite: any Repository implementation must pass.

Call ``run_repository_conformance(testcase, factory)`` from a unittest.
"""

OBJECTIVE = {
    "id": "mara/O1", "leader": "mara", "title": "First", "owner": "leader:mara",
    "session": "claude:s1", "raised_in": "claude:s1", "status": "active",
    "waiting_on": "none", "quest": "misc", "keys": ["k1"], "depends_on": [],
}


def run_repository_conformance(tc, factory):
    repo = factory()
    tc.assertEqual(0, repo.revision)

    # goals: per-entity version + global revision
    g = repo.upsert_goal({"id": "mara/G1", "leader": "mara", "title": "G", "state": "active"})
    tc.assertEqual(1, g["version"])
    tc.assertEqual(1, g["revision"])
    tc.assertEqual([g["id"]], [x["id"] for x in repo.list_goals("mara")])
    tc.assertEqual([], repo.list_goals("jin"))
    g2 = repo.upsert_goal({**g, "title": "G2"})
    tc.assertEqual(2, g2["version"])
    tc.assertGreater(g2["revision"], g["revision"])

    # quests
    q = repo.upsert_quest({"id": "mara/G1/Q1", "leader": "mara", "goal_id": "mara/G1",
                           "title": "Q", "state": "active"})
    tc.assertEqual(1, q["version"])
    tc.assertEqual("Q", repo.get_quest("mara/G1/Q1")["title"])
    tc.assertIsNone(repo.get_quest("mara/G1/Q9"))

    # focus
    f = repo.set_focus("mara", ["mara/G1/Q1"])
    tc.assertEqual(1, f["version"])
    f2 = repo.set_focus("mara", [])
    tc.assertEqual(2, f2["version"])
    tc.assertEqual([], repo.get_focus("mara")["focus"])
    tc.assertIsNone(repo.get_focus("jin"))

    # objectives (+extra preservation through merge helper semantics at repo level)
    o = repo.upsert_objective(dict(OBJECTIVE))
    tc.assertEqual(1, o["version"])
    o2 = repo.upsert_objective({**OBJECTIVE, "title": "First v2", "extra": {"mystery": 7}})
    tc.assertEqual(2, o2["version"])
    tc.assertEqual({"mystery": 7}, repo.get_objective("mara/O1")["extra"])
    tc.assertEqual(["mara/O1"], [x["id"] for x in repo.list_objectives("mara")])

    # events: seq follows revision, `after` filters
    e1 = repo.append_event({"type": "objective.created", "leader": "mara", "entity_id": "mara/O1", "at": "2026-01-15T00:00:00-08:00", "body": {}})
    e2 = repo.append_event({"type": "objective.updated", "leader": "mara", "entity_id": "mara/O1", "at": "2026-01-15T00:01:00-08:00", "body": {}})
    tc.assertLess(e1["seq"], e2["seq"])
    tc.assertEqual([e2["seq"]], [e["seq"] for e in repo.list_events(after=e1["seq"])])

    # claims / attempts / objective events
    c = repo.upsert_claim({"key": "k1", "leader": "mara", "objective_id": "mara/O1", "attempt_id": "mara/O1/A1", "run": "r1"})
    tc.assertEqual(1, c["version"])
    tc.assertEqual("mara/O1", repo.get_claim("k1")["objective_id"])
    tc.assertEqual(1, len(repo.list_claims(key="k1")))
    a = repo.upsert_attempt({"id": "mara/O1/A1", "objective_id": "mara/O1", "leader": "mara", "kind": "manual", "state": "pending"})
    tc.assertEqual("pending", repo.get_attempt("mara/O1/A1")["state"])
    tc.assertEqual(1, len(repo.list_attempts(objective_id="mara/O1")))
    repo.put_objective_event({"id": "mara/O1/E1", "objective_id": "mara/O1", "leader": "mara", "kind": "evidence", "body": "log", "at": "2026-01-15T00:02:00-08:00"})
    tc.assertEqual(1, len(repo.list_objective_events("mara/O1")))
    tc.assertEqual(0, len(repo.list_objective_events("mara/O1", kind="answer")))

    # signals
    s = repo.put_signal({"kind": "run", "key": "r1", "leader": "mara", "body": {"state": "running"}, "observed_at": "2026-01-15T00:00:00-08:00"})
    tc.assertEqual(1, s["version"])
    s2 = repo.put_signal({**s, "body": {"state": "done"}})
    tc.assertEqual(2, s2["version"])
    tc.assertEqual("done", repo.get_signal("run", "r1")["body"]["state"])

    # stored results
    r = repo.put_result({"run": "r1", "leader": "mara", "result": {"schema": "agent-result/1", "run": "r1", "status": "complete", "summary": "ok"}, "received_at": "2026-01-15T00:03:00-08:00"})
    tc.assertEqual("r1", repo.get_result("r1")["run"])
    tc.assertIsNone(repo.get_result("nope"))

    # tokens (secret lookup, revoke)
    repo.put_token({"id": "t1", "leader": "mara", "label": "x", "scopes": ["read:mara"], "_secret": "s3cr3t", "revoked": False})
    tc.assertEqual("t1", repo.get_token_by_secret("s3cr3t")["id"])
    tok = repo.get_token("t1")
    repo.put_token({**tok, "revoked": True})
    tc.assertIsNone(repo.get_token_by_secret("s3cr3t"))
    tc.assertTrue(repo.get_token("t1")["revoked"])

    # idempotency records
    repo.put_idempotency("scope", {"hash": "abc", "status": 201, "body": {"id": 1}})
    tc.assertEqual(201, repo.get_idempotency("scope")["status"])
    tc.assertIsNone(repo.get_idempotency("other"))

    # imports + settings
    imp = repo.upsert_import({"id": "imp1", "leader": "mara", "state": "draft", "payload": {}})
    tc.assertEqual(1, imp["version"])
    tc.assertEqual("imp1", repo.get_import("imp1")["id"])
    tc.assertEqual(1, len(repo.list_imports("mara")))
    repo.put_setting("auto_start", "mara", {"leader": "mara", "enabled": True})
    tc.assertTrue(repo.get_setting("auto_start", "mara")["enabled"])

    # routines (NOT-1629): persisted by (leader, id) across restarts
    rou = repo.upsert_routine({"id": "nightly", "leader": "mara", "title": "Nightly",
                               "instructions": "Run it", "schedule": {"type": "daily", "time": "06:00"},
                               "timezone": "America/Los_Angeles", "enabled": True,
                               "scheduler": "local"})
    tc.assertEqual(1, rou["version"])
    tc.assertEqual("nightly", repo.get_routine("mara", "nightly")["id"])
    tc.assertIsNone(repo.get_routine("jin", "nightly"))
    tc.assertEqual(["nightly"], [r["id"] for r in repo.list_routines("mara")])
    rou2 = repo.upsert_routine({**rou, "enabled": False})
    tc.assertEqual(2, rou2["version"])
    tc.assertFalse(repo.get_routine("mara", "nightly")["enabled"])

    # global revision only ever moves forward, one per commit-ish write
    rev = repo.revision
    repo.upsert_goal({"id": "mara/G2", "leader": "mara", "title": "later", "state": "active"})
    tc.assertGreater(repo.revision, rev)
