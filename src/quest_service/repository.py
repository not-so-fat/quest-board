"""Repository interface and in-memory implementation.

Every entity record is a plain JSON-like dict. Upserts bump the
per-entity ``version`` and stamp the global monotonic ``revision``,
one commit per write. Unknown objective fields live in ``extra``.
"""
import copy
import threading
from abc import ABC, abstractmethod
from contextlib import contextmanager

from .domain import OBJECTIVE_FIELDS


class Repository(ABC):
    """Interface the three quest-service tickets implement against."""

    revision = 0

    @abstractmethod
    def clear(self): ...
    @abstractmethod
    def upsert_goal(self, record): ...
    @abstractmethod
    def get_goal(self, goal_id): ...
    @abstractmethod
    def list_goals(self, leader=None): ...
    @abstractmethod
    def upsert_quest(self, record): ...
    @abstractmethod
    def get_quest(self, quest_id): ...
    @abstractmethod
    def list_quests(self, leader=None): ...
    @abstractmethod
    def upsert_objective(self, record): ...
    @abstractmethod
    def get_objective(self, objective_id): ...
    @abstractmethod
    def list_objectives(self, leader=None): ...
    @abstractmethod
    def get_focus(self, leader): ...
    @abstractmethod
    def set_focus(self, leader, focus): ...
    @abstractmethod
    def append_event(self, record): ...
    @abstractmethod
    def list_events(self, after=0): ...
    @abstractmethod
    def upsert_claim(self, record): ...
    @abstractmethod
    def get_claim(self, key): ...
    @abstractmethod
    def list_claims(self, leader=None, key=None): ...
    @abstractmethod
    def upsert_attempt(self, record): ...
    @abstractmethod
    def get_attempt(self, attempt_id): ...
    @abstractmethod
    def list_attempts(self, objective_id=None): ...
    @abstractmethod
    def put_objective_event(self, record): ...
    @abstractmethod
    def list_objective_events(self, objective_id, kind=None): ...
    @abstractmethod
    def put_signal(self, record): ...
    @abstractmethod
    def get_signal(self, kind, key): ...
    @abstractmethod
    def list_signals(self, kind=None): ...
    @abstractmethod
    def put_result(self, record): ...
    @abstractmethod
    def get_result(self, run): ...
    @abstractmethod
    def put_token(self, record): ...
    @abstractmethod
    def get_token(self, token_id): ...
    @abstractmethod
    def get_token_by_secret(self, secret): ...
    @abstractmethod
    def list_tokens(self): ...
    @abstractmethod
    def put_idempotency(self, scope_key, record): ...
    @abstractmethod
    def get_idempotency(self, scope_key): ...
    @abstractmethod
    def upsert_import(self, record): ...
    @abstractmethod
    def get_import(self, import_id): ...
    @abstractmethod
    def list_imports(self, leader=None): ...
    @abstractmethod
    def put_setting(self, name, key, record): ...
    @abstractmethod
    def get_setting(self, name, key): ...

    @contextmanager
    def atomic(self):
        """Group writes into one commit; roll back on any exception.

        Default is a no-op for implementations without transactions;
        the in-memory and SQLite implementations override it.
        """
        yield self

    # Additive (NOT-1601): claim lifecycle needs deletion, reconcile
    # needs to find a Runner row.  Concrete defaults keep other
    # implementations instantiable until they override them.
    def delete_claim(self, key):
        raise NotImplementedError("delete_claim")

    def list_results(self):
        raise NotImplementedError("list_results")

    # Additive (NOT-1629): persisted routines and their firing
    # records, keyed by (leader, routine, due instant).
    def upsert_routine(self, record):
        raise NotImplementedError("upsert_routine")

    def get_routine(self, leader, routine_id):
        raise NotImplementedError("get_routine")

    def list_routines(self, leader=None):
        raise NotImplementedError("list_routines")

    def put_routine_firing(self, record):
        raise NotImplementedError("put_routine_firing")

    def get_routine_firing(self, leader, routine_id, due_at):
        raise NotImplementedError("get_routine_firing")

    def list_routine_firings(self, leader=None):
        raise NotImplementedError("list_routine_firings")


RESERVED = {"id", "leader", "version", "revision", "session", "raised_in"}


def merge_objective_fields(record, patch):
    """Merge patch into an objective record; unknown keys go to extra."""
    out = copy.deepcopy(record)
    extra = dict(out.get("extra") or {})
    for k, v in (patch or {}).items():
        if k in RESERVED:
            continue
        if k in OBJECTIVE_FIELDS:
            out[k] = copy.deepcopy(v)
        else:
            extra[k] = copy.deepcopy(v)
    out["extra"] = extra
    return out


class InMemoryRepository(Repository):
    def __init__(self):
        self._lock = threading.RLock()
        self._txn_depth = 0
        self.fail_next_commit = False
        self.clear()

    @contextmanager
    def atomic(self):
        with self._lock:
            if self._txn_depth > 0:
                self._txn_depth += 1
                try:
                    yield self
                finally:
                    self._txn_depth -= 1
                return
            snapshot = (
                self.revision, copy.deepcopy(self._goals), copy.deepcopy(self._quests),
                copy.deepcopy(self._objectives), copy.deepcopy(self._focus),
                copy.deepcopy(self._events), copy.deepcopy(self._objective_events),
                copy.deepcopy(self._claims), copy.deepcopy(self._attempts),
                copy.deepcopy(self._signals), copy.deepcopy(self._results),
                copy.deepcopy(self._tokens), copy.deepcopy(self._idempotency),
                copy.deepcopy(self._imports), copy.deepcopy(self._settings),
                copy.deepcopy(getattr(self, "_routines", {})),
                copy.deepcopy(getattr(self, "_routine_firings", {})),
            )
            self._txn_depth = 1
            try:
                yield self
            except Exception:
                (self.revision, self._goals, self._quests, self._objectives, self._focus,
                 self._events, self._objective_events, self._claims, self._attempts,
                 self._signals, self._results, self._tokens, self._idempotency,
                 self._imports, self._settings, self._routines, self._routine_firings) = snapshot
                self._txn_depth = 0
                raise
            self._txn_depth = 0
            if self.fail_next_commit:
                self.fail_next_commit = False
                (self.revision, self._goals, self._quests, self._objectives, self._focus,
                 self._events, self._objective_events, self._claims, self._attempts,
                 self._signals, self._results, self._tokens, self._idempotency,
                 self._imports, self._settings, self._routines, self._routine_firings) = snapshot
                raise RuntimeError("injected commit failure")

    def clear(self):
        with self._lock:
            self.revision = 0
            self._goals = {}
            self._quests = {}
            self._objectives = {}
            self._focus = {}
            self._events = []
            self._objective_events = []
            self._claims = {}
            self._attempts = {}
            self._signals = {}
            self._results = {}
            self._tokens = {}
            self._idempotency = {}
            self._imports = {}
            self._settings = {}
            self._routines = {}
            self._routine_firings = {}

    def _commit(self):
        self.revision += 1
        return self.revision

    def _upsert(self, store, key, record):
        with self._lock:
            rec = copy.deepcopy(record)
            old = store.get(key)
            if old is None:
                rec.setdefault("version", 1)
            else:
                rec["version"] = int(old.get("version", 1)) + 1
            rec["revision"] = self._commit()
            store[key] = rec
            return copy.deepcopy(rec)

    @staticmethod
    def _list(store, pred=None):
        out = [copy.deepcopy(v) for v in store.values() if pred is None or pred(v)]
        return out

    # goals / quests / objectives
    def upsert_goal(self, record):
        return self._upsert(self._goals, record["id"], record)

    def get_goal(self, goal_id):
        with self._lock:
            v = self._goals.get(goal_id)
            return copy.deepcopy(v) if v else None

    def list_goals(self, leader=None):
        return self._list(self._goals, lambda r: leader is None or r.get("leader") == leader)

    def upsert_quest(self, record):
        return self._upsert(self._quests, record["id"], record)

    def get_quest(self, quest_id):
        with self._lock:
            v = self._quests.get(quest_id)
            return copy.deepcopy(v) if v else None

    def list_quests(self, leader=None):
        return self._list(self._quests, lambda r: leader is None or r.get("leader") == leader)

    def upsert_objective(self, record):
        return self._upsert(self._objectives, record["id"], record)

    def get_objective(self, objective_id):
        with self._lock:
            v = self._objectives.get(objective_id)
            return copy.deepcopy(v) if v else None

    def list_objectives(self, leader=None):
        return self._list(self._objectives, lambda r: leader is None or r.get("leader") == leader)

    def get_focus(self, leader):
        with self._lock:
            v = self._focus.get(leader)
            return copy.deepcopy(v) if v else None

    def set_focus(self, leader, focus):
        with self._lock:
            old = self._focus.get(leader)
            rec = {
                "leader": leader,
                "focus": list(focus),
                "version": (int(old.get("version", 1)) + 1) if old else 1,
                "revision": self._commit(),
            }
            self._focus[leader] = rec
            return copy.deepcopy(rec)

    def append_event(self, record):
        with self._lock:
            rec = copy.deepcopy(record)
            rec["revision"] = self._commit()
            rec["seq"] = rec["revision"]
            self._events.append(rec)
            return copy.deepcopy(rec)

    def list_events(self, after=0):
        with self._lock:
            return [copy.deepcopy(e) for e in self._events if e.get("seq", 0) > after]

    def upsert_claim(self, record):
        return self._upsert(self._claims, record["key"], record)

    def get_claim(self, key):
        with self._lock:
            v = self._claims.get(key)
            return copy.deepcopy(v) if v else None

    def list_claims(self, leader=None, key=None):
        return self._list(self._claims, lambda r: (leader is None or r.get("leader") == leader)
                          and (key is None or r.get("key") == key))

    def upsert_attempt(self, record):
        return self._upsert(self._attempts, record["id"], record)

    def get_attempt(self, attempt_id):
        with self._lock:
            v = self._attempts.get(attempt_id)
            return copy.deepcopy(v) if v else None

    def list_attempts(self, objective_id=None):
        return self._list(self._attempts,
                          lambda r: objective_id is None or r.get("objective_id") == objective_id)

    def put_objective_event(self, record):
        with self._lock:
            self._objective_events.append(copy.deepcopy(record))
            return copy.deepcopy(record)

    def list_objective_events(self, objective_id, kind=None):
        with self._lock:
            return [copy.deepcopy(e) for e in self._objective_events
                    if e.get("objective_id") == objective_id and (kind is None or e.get("kind") == kind)]

    def put_signal(self, record):
        return self._upsert(self._signals, (record["kind"], record["key"]), record)

    def get_signal(self, kind, key):
        with self._lock:
            v = self._signals.get((kind, key))
            return copy.deepcopy(v) if v else None

    def list_signals(self, kind=None):
        return self._list(self._signals, lambda r: kind is None or r.get("kind") == kind)

    def put_result(self, record):
        return self._upsert(self._results, record["run"], record)

    def get_result(self, run):
        with self._lock:
            v = self._results.get(run)
            return copy.deepcopy(v) if v else None

    def put_token(self, record):
        return self._upsert(self._tokens, record["id"], record)

    def get_token(self, token_id):
        with self._lock:
            v = self._tokens.get(token_id)
            return copy.deepcopy(v) if v else None

    def get_token_by_secret(self, secret):
        if not secret:
            return None
        with self._lock:
            for tok in self._tokens.values():
                if tok.get("_secret") == secret and not tok.get("revoked"):
                    return copy.deepcopy(tok)
            return None

    def list_tokens(self):
        return self._list(self._tokens)

    def put_idempotency(self, scope_key, record):
        with self._lock:
            self._idempotency[scope_key] = copy.deepcopy(record)
            return copy.deepcopy(record)

    def get_idempotency(self, scope_key):
        with self._lock:
            v = self._idempotency.get(scope_key)
            return copy.deepcopy(v) if v else None

    def upsert_import(self, record):
        return self._upsert(self._imports, record["id"], record)

    def get_import(self, import_id):
        with self._lock:
            v = self._imports.get(import_id)
            return copy.deepcopy(v) if v else None

    def list_imports(self, leader=None):
        return self._list(self._imports, lambda r: leader is None or r.get("leader") == leader)

    def put_setting(self, name, key, record):
        return self._upsert(self._settings, (name, key), record)

    def get_setting(self, name, key):
        with self._lock:
            v = self._settings.get((name, key))
            return copy.deepcopy(v) if v else None

    def delete_claim(self, key):
        with self._lock:
            if key not in self._claims:
                return False
            del self._claims[key]
            self._commit()
            return True

    def list_results(self):
        return self._list(self._results)

    # routines / routine firings (NOT-1629)
    def upsert_routine(self, record):
        return self._upsert(self._routines, (record["leader"], record["id"]), record)

    def get_routine(self, leader, routine_id):
        with self._lock:
            v = self._routines.get((leader, routine_id))
            return copy.deepcopy(v) if v else None

    def list_routines(self, leader=None):
        return self._list(self._routines,
                          lambda r: leader is None or r.get("leader") == leader)

    def put_routine_firing(self, record):
        with self._lock:
            rec = copy.deepcopy(record)
            rec["revision"] = self._commit()
            self._routine_firings[(rec["leader"], rec["routine_id"], rec["due_at"])] = rec
            return copy.deepcopy(rec)

    def get_routine_firing(self, leader, routine_id, due_at):
        with self._lock:
            v = self._routine_firings.get((leader, routine_id, due_at))
            return copy.deepcopy(v) if v else None

    def list_routine_firings(self, leader=None):
        return self._list(self._routine_firings,
                          lambda r: leader is None or r.get("leader") == leader)
