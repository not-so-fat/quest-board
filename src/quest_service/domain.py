"""Typed domain model. Field sets are checked against
openapi/quest-service.openapi.json by a drift test."""
from dataclasses import dataclass, field, fields


def _from_dict(cls, data):
    data = data or {}
    kwargs = {}
    for f in fields(cls):
        if f.name in data:
            kwargs[f.name] = data[f.name]
    obj = cls(**kwargs)
    known = {f.name for f in fields(cls)}
    extra = dict(data.get("extra") or {})
    for k, v in data.items():
        if k not in known and k != "extra":
            extra[k] = v
    obj.extra = extra
    return obj


def _to_dict(self):
    out = {}
    for f in fields(self):
        out[f.name] = getattr(self, f.name)
    return out


@dataclass
class Goal:
    id: str = ""
    leader: str = ""
    title: str = ""
    why: object = None
    priority: object = None
    review_date: object = None
    state: str = "active"
    banner: object = None
    color: object = None
    version: int = 1
    revision: int = 0
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class Quest:
    id: str = ""
    leader: str = ""
    goal_id: str = ""
    title: str = ""
    summary: object = None
    why: object = None
    state: str = "active"
    done_when: object = None
    by: object = None
    done: object = None
    lead: object = None
    owner_yes: object = None
    stances: object = field(default_factory=list)
    pause_reason: object = None
    drop_reason: object = None
    outcome: object = None
    version: int = 1
    revision: int = 0
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class Objective:
    id: str = ""
    leader: str = ""
    title: str = ""
    label: object = None
    owner: str = ""
    session: object = None
    raised_in: object = None
    status: str = "active"
    waiting_on: str = "none"
    check_by: object = None
    goal_id: object = None
    quest: str = "misc"
    no_goal_reason: object = None
    parent: object = None
    depends_on: list = field(default_factory=list)
    keys: list = field(default_factory=list)
    skip: bool = False
    action_class: object = None
    done_tier: object = None
    done_check: object = None
    client: object = None
    wake: bool = False
    handed_over: bool = False
    reported: bool = False
    ask: object = None
    asked_at: object = None
    proposal_ids: list = field(default_factory=list)
    recommendations: object = None
    dealer_issue: object = None
    routine_id: object = None
    routine_firing_id: object = None
    form: object = None
    version: int = 1
    revision: int = 0
    extra: dict = field(default_factory=dict)
    lead: object = None
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class ObjectiveEvent:
    id: str = ""
    objective_id: str = ""
    leader: str = ""
    kind: str = "evidence"
    body: str = ""
    at: str = ""
    seq: int = 0
    revision: int = 0
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class Attempt:
    id: str = ""
    objective_id: str = ""
    leader: str = ""
    kind: str = "manual"
    state: str = "pending"
    run: object = None
    version: int = 1
    revision: int = 0
    created_at: object = None
    updated_at: object = None
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class Claim:
    key: str = ""
    leader: str = ""
    objective_id: str = ""
    attempt_id: object = None
    run: object = None
    version: int = 1
    revision: int = 0
    created_at: object = None
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class Signal:
    kind: str = ""
    key: str = ""
    leader: object = None
    body: dict = field(default_factory=dict)
    observed_at: str = ""
    version: int = 1
    revision: int = 0
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class StoredResult:
    run: str = ""
    leader: object = None
    result: dict = field(default_factory=dict)
    received_at: str = ""
    revision: int = 0
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class Token:
    id: str = ""
    leader: object = None
    label: str = ""
    scopes: list = field(default_factory=list)
    session: object = None
    run: object = None
    revoked: bool = False
    created_at: object = None
    version: int = 1
    revision: int = 0
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class ImportRow:
    id: str = ""
    leader: str = ""
    state: str = "draft"
    payload: dict = field(default_factory=dict)
    counts: dict = field(default_factory=dict)
    version: int = 1
    revision: int = 0
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class Event:
    seq: int = 0
    revision: int = 0
    type: str = ""
    leader: object = None
    entity_id: object = None
    at: str = ""
    body: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class Routine:
    id: str = ""
    leader: str = ""
    title: str = ""
    label: object = None
    schedule: str = ""
    timezone: str = "America/Los_Angeles"
    instructions: str = ""
    enabled: bool = True
    hosted_scheduler: bool = False
    goal_id: object = None
    quest: str = "misc"
    no_goal_reason: object = None
    action_class: object = None
    done_tier: object = None
    done_check: object = None
    owner: str = ""
    created_at: object = None
    last_fired_at: object = None
    last_objective_id: object = None
    version: int = 1
    revision: int = 0
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


@dataclass
class RoutineFiring:
    key: str = ""
    leader: str = ""
    routine_id: str = ""
    due_at: object = None
    firing_id: str = ""
    objective_id: str = ""
    kind: str = "scheduled"
    fired_at: object = None
    version: int = 1
    revision: int = 0
    extra: dict = field(default_factory=dict)
    from_dict = classmethod(_from_dict)
    to_dict = _to_dict


OBJECTIVE_FIELDS = {f.name for f in fields(Objective)}
GOAL_FIELDS = {f.name for f in fields(Goal)}
QUEST_FIELDS = {f.name for f in fields(Quest)}
ROUTINE_FIELDS = {f.name for f in fields(Routine)}
