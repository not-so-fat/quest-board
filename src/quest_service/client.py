"""Typed client for the quest service. One method per OpenAPI operationId;
a drift test asserts the method set matches the document exactly."""
import http.client
import json
import urllib.parse
import uuid


class QuestApiError(Exception):
    """A documented refusal (4xx/5xx with an error body)."""

    def __init__(self, status, code, message, field=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.field = field


class QuestTransportError(Exception):
    """The service could not be reached at all."""


class QuestClient:
    def __init__(self, base_url, token=None, token_file=None, timeout=10):
        parsed = urllib.parse.urlparse(base_url)
        self.host = parsed.hostname or "127.0.0.1"
        self.port = parsed.port or 8765
        self.prefix = parsed.path.rstrip("/")
        if token_file:
            with open(token_file, encoding="utf-8") as fh:
                token = fh.read().strip()
        self.token = token
        self.timeout = timeout
        self.last_etag = None

    # -- plumbing
    def _request(self, method, path, body=None, idempotency_key=None,
                 expected_version=None, extra_headers=None):
        headers = {"Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if method != "GET":
            headers["Idempotency-Key"] = idempotency_key or uuid.uuid4().hex
        if expected_version is not None:
            headers["If-Match"] = str(expected_version)
        if extra_headers:
            headers.update(extra_headers)
        query = ""
        if path.startswith("?"):
            query, path = path, ""
        conn = http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)
        try:
            conn.request(method, self.prefix + path + query,
                         json.dumps(body) if body is not None else None, headers)
            resp = conn.getresponse()
            raw = resp.read().decode()
            status = resp.status
            self.last_etag = resp.getheader("ETag")
        except OSError as exc:
            raise QuestTransportError(str(exc)) from exc
        finally:
            conn.close()
        if status == 304:
            return None
        parsed = {}
        if raw:
            try:
                parsed = json.loads(raw)
            except ValueError:
                parsed = {"raw": raw}
        if status >= 400:
            raise QuestApiError(status, parsed.get("code", "unknown"),
                                parsed.get("message", raw or f"HTTP {status}"),
                                parsed.get("field"))
        return parsed

    @staticmethod
    def _body(body, kw):
        out = dict(body or {})
        out.update(kw)
        return out

    # -- reads
    def listGoals(self, leader):
        return self._request("GET", f"/v1/leaders/{leader}/goals")

    def list_goals(self, leader):
        return self.listGoals(leader)

    def listQuests(self, leader):
        return self._request("GET", f"/v1/leaders/{leader}/quests")

    def list_quests(self, leader):
        return self.listQuests(leader)

    def listObjectives(self, leader, status=None, quest=None):
        q = {}
        if status: q["status"] = status
        if quest: q["quest"] = quest
        suffix = ("?" + urllib.parse.urlencode(q)) if q else ""
        return self._request("GET", f"/v1/leaders/{leader}/objectives{suffix}")

    def list_objectives(self, leader, status=None, quest=None):
        return self.listObjectives(leader, status=status, quest=quest)

    def getObjective(self, leader, objective_id):
        return self._request("GET", f"/v1/leaders/{leader}/objectives/{objective_id}")

    def get_objective(self, leader, objective_id):
        return self.getObjective(leader, objective_id)

    def getObjectiveContext(self, leader, objective_id):
        return self._request("GET", f"/v1/leaders/{leader}/objectives/{objective_id}/context")

    def get_objective_context(self, leader, objective_id):
        return self.getObjectiveContext(leader, objective_id)

    def getWork(self, leader):
        return self._request("GET", f"/v1/leaders/{leader}/work")

    def get_work(self, leader):
        return self.getWork(leader)

    def getAsks(self, leader):
        return self._request("GET", f"/v1/leaders/{leader}/asks")

    def get_asks(self, leader):
        return self.getAsks(leader)

    def getBoard(self, leader, if_none_match=None):
        headers = {}
        if if_none_match:
            headers["If-None-Match"] = if_none_match
        return self._request("GET", f"/v1/leaders/{leader}/board", extra_headers=headers)

    def get_board(self, leader, if_none_match=None):
        return self.getBoard(leader, if_none_match=if_none_match)

    def listClaims(self, key=None):
        suffix = f"?key={urllib.parse.quote(key)}" if key else ""
        return self._request("GET", f"/v1/claims{suffix}")

    def list_claims(self, key=None):
        return self.listClaims(key=key)

    def getRunResult(self, run):
        return self._request("GET", f"/v1/runs/{run}/result")

    def get_run_result(self, run):
        return self.getRunResult(run)

    def listEvents(self, after=None):
        suffix = f"?after={int(after)}" if after is not None else ""
        return self._request("GET", f"/v1/events{suffix}")

    def list_events(self, after=None):
        return self.listEvents(after=after)

    # -- objective writes
    def _obj(self, leader, oid):
        return f"/v1/leaders/{leader}/objectives/{oid}"

    def createObjective(self, leader, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/objectives",
                             self._body(body, kw), idempotency_key, expected_version)

    def create_objective(self, leader, body=None, idempotency_key=None, expected_version=None, **kw):
        return self.createObjective(leader, body, idempotency_key, expected_version, **kw)

    def updateObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/update",
                             self._body(body, kw), idempotency_key, expected_version)

    def update_objective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self.updateObjective(leader, objective_id, body, idempotency_key, expected_version, **kw)

    def addEvidence(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/evidence",
                             self._body(body, kw), idempotency_key, expected_version)

    def add_evidence(self, *a, **kw): return self.addEvidence(*a, **kw)

    def askObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/ask",
                             self._body(body, kw), idempotency_key, expected_version)

    def ask_objective(self, *a, **kw): return self.askObjective(*a, **kw)

    def answerObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/answer",
                             self._body(body, kw), idempotency_key, expected_version)

    def answer_objective(self, *a, **kw): return self.answerObjective(*a, **kw)

    def reportObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/reported",
                             self._body(body, kw), idempotency_key, expected_version)

    def report_objective(self, *a, **kw): return self.reportObjective(*a, **kw)

    def holdObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/hold",
                             self._body(body, kw), idempotency_key, expected_version)

    def hold_objective(self, *a, **kw): return self.holdObjective(*a, **kw)

    def resumeObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/resume",
                             self._body(body, kw), idempotency_key, expected_version)

    def resume_objective(self, *a, **kw): return self.resumeObjective(*a, **kw)

    def handoverObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/handover",
                             self._body(body, kw), idempotency_key, expected_version)

    def handover_objective(self, *a, **kw): return self.handoverObjective(*a, **kw)

    def acceptObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/accept",
                             self._body(body, kw), idempotency_key, expected_version)

    def accept_objective(self, *a, **kw): return self.acceptObjective(*a, **kw)

    def claimObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/claim",
                             self._body(body, kw), idempotency_key, expected_version)

    def claim_objective(self, *a, **kw): return self.claimObjective(*a, **kw)

    def createAttempt(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/attempts",
                             self._body(body, kw), idempotency_key, expected_version)

    def create_attempt(self, *a, **kw): return self.createAttempt(*a, **kw)

    def _attempt(self, leader, objective_id, attempt_id, action, body, idempotency_key, expected_version, kw):
        return self._request("POST", f"{self._obj(leader, objective_id)}/attempts/{attempt_id}/{action}",
                             self._body(body, kw), idempotency_key, expected_version)

    def acceptAttempt(self, leader, objective_id, attempt_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._attempt(leader, objective_id, attempt_id, "accept", body, idempotency_key, expected_version, kw)
    def accept_attempt(self, *a, **kw): return self.acceptAttempt(*a, **kw)
    def uncertainAttempt(self, leader, objective_id, attempt_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._attempt(leader, objective_id, attempt_id, "uncertain", body, idempotency_key, expected_version, kw)
    def uncertain_attempt(self, *a, **kw): return self.uncertainAttempt(*a, **kw)
    def failAttempt(self, leader, objective_id, attempt_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._attempt(leader, objective_id, attempt_id, "fail", body, idempotency_key, expected_version, kw)
    def fail_attempt(self, *a, **kw): return self.failAttempt(*a, **kw)
    def completeAttempt(self, leader, objective_id, attempt_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._attempt(leader, objective_id, attempt_id, "complete", body, idempotency_key, expected_version, kw)
    def complete_attempt(self, *a, **kw): return self.completeAttempt(*a, **kw)
    def reconcileAttempt(self, leader, objective_id, attempt_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._attempt(leader, objective_id, attempt_id, "reconcile", body, idempotency_key, expected_version, kw)
    def reconcile_attempt(self, *a, **kw): return self.reconcileAttempt(*a, **kw)

    def runEnd(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/run-end",
                             self._body(body, kw), idempotency_key, expected_version)

    def run_end(self, *a, **kw): return self.runEnd(*a, **kw)

    def recordObjective(self, leader, objective_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", self._obj(leader, objective_id) + "/record",
                             self._body(body, kw), idempotency_key, expected_version)

    def record_objective(self, *a, **kw): return self.recordObjective(*a, **kw)

    def gradeInterruptedAttempt(self, leader, objective_id, attempt_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"{self._obj(leader, objective_id)}/attempts/{attempt_id}/grade-interrupted",
                             self._body(body, kw), idempotency_key, expected_version)

    def grade_interrupted_attempt(self, *a, **kw): return self.gradeInterruptedAttempt(*a, **kw)

    # -- results
    def submitResult(self, run, result, idempotency_key=None, expected_version=None):
        return self._request("POST", f"/v1/runs/{run}/result", result,
                             idempotency_key, expected_version)

    def submit_result(self, run, result, idempotency_key=None, expected_version=None):
        return self.submitResult(run, result, idempotency_key, expected_version)

    # -- goals / quests / focus
    def createQuest(self, leader, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/quests", self._body(body, kw),
                             idempotency_key, expected_version)
    def create_quest(self, *a, **kw): return self.createQuest(*a, **kw)

    def updateQuest(self, leader, quest_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/quests/{quest_id}/update",
                             self._body(body, kw), idempotency_key, expected_version)
    def update_quest(self, *a, **kw): return self.updateQuest(*a, **kw)

    def closeQuest(self, leader, quest_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/quests/{quest_id}/close",
                             self._body(body, kw), idempotency_key, expected_version)
    def close_quest(self, *a, **kw): return self.closeQuest(*a, **kw)

    def createGoal(self, leader, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/goals", self._body(body, kw),
                             idempotency_key, expected_version)
    def create_goal(self, *a, **kw): return self.createGoal(*a, **kw)

    def changeGoal(self, leader, goal_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/goals/{goal_id}/change",
                             self._body(body, kw), idempotency_key, expected_version)
    def change_goal(self, *a, **kw): return self.changeGoal(*a, **kw)

    def setFocus(self, leader, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("PUT", f"/v1/leaders/{leader}/focus", self._body(body, kw),
                             idempotency_key, expected_version)
    def set_focus(self, *a, **kw): return self.setFocus(*a, **kw)

    # -- box facts
    def putSignal(self, kind, key, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("PUT", f"/v1/signals/{kind}/{key}", self._body(body, kw),
                             idempotency_key, expected_version)
    def put_signal(self, *a, **kw): return self.putSignal(*a, **kw)

    def putAutoStart(self, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("PUT", "/v1/auto-start", self._body(body, kw),
                             idempotency_key, expected_version)
    def put_auto_start(self, *a, **kw): return self.putAutoStart(*a, **kw)

    # -- admin
    def createToken(self, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", "/v1/tokens", self._body(body, kw),
                             idempotency_key, expected_version)
    def create_token(self, *a, **kw): return self.createToken(*a, **kw)

    def deleteToken(self, token_id, idempotency_key=None):
        return self._request("DELETE", f"/v1/tokens/{token_id}", None, idempotency_key)
    def delete_token(self, *a, **kw): return self.deleteToken(*a, **kw)

    def createImport(self, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", "/v1/imports", self._body(body, kw),
                             idempotency_key, expected_version)
    def create_import(self, *a, **kw): return self.createImport(*a, **kw)

    def updateImport(self, import_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("PUT", f"/v1/imports/{import_id}", self._body(body, kw),
                             idempotency_key, expected_version)
    def update_import(self, *a, **kw): return self.updateImport(*a, **kw)

    def getImport(self, import_id):
        return self._request("GET", f"/v1/imports/{import_id}")
    def get_import(self, *a, **kw): return self.getImport(*a, **kw)

    def activateImport(self, import_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/imports/{import_id}/activate", self._body(body, kw),
                             idempotency_key, expected_version)
    def activate_import(self, *a, **kw): return self.activateImport(*a, **kw)

    def abortImport(self, import_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/imports/{import_id}/abort", self._body(body, kw),
                             idempotency_key, expected_version)
    def abort_import(self, *a, **kw): return self.abortImport(*a, **kw)

    # -- scheduled routines (NOT-1629)
    def createRoutine(self, leader, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/routines", self._body(body, kw),
                             idempotency_key, expected_version)
    def create_routine(self, *a, **kw): return self.createRoutine(*a, **kw)

    def listRoutines(self, leader):
        return self._request("GET", f"/v1/leaders/{leader}/routines")
    def list_routines(self, leader): return self.listRoutines(leader)

    def pauseRoutine(self, leader, routine_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/routines/{routine_id}/pause",
                             self._body(body, kw), idempotency_key, expected_version)
    def pause_routine(self, *a, **kw): return self.pauseRoutine(*a, **kw)

    def resumeRoutine(self, leader, routine_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/routines/{routine_id}/resume",
                             self._body(body, kw), idempotency_key, expected_version)
    def resume_routine(self, *a, **kw): return self.resumeRoutine(*a, **kw)

    def fireRoutine(self, leader, routine_id, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/routines/{routine_id}/fire",
                             self._body(body, kw), idempotency_key, expected_version)
    def fire_routine(self, *a, **kw): return self.fireRoutine(*a, **kw)

    def tickRoutines(self, leader, body=None, idempotency_key=None, expected_version=None, **kw):
        return self._request("POST", f"/v1/leaders/{leader}/routines/tick",
                             self._body(body, kw), idempotency_key, expected_version)
    def tick_routines(self, *a, **kw): return self.tickRoutines(*a, **kw)
