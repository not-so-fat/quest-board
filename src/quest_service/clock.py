"""Injectable Pacific Time clock. All service dates are PT calendar dates."""
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

PT = ZoneInfo("America/Los_Angeles")


class PTClock:
    def now(self):
        return datetime.now(PT)

    def now_iso(self):
        return self.now().isoformat()

    def today_iso(self):
        return self.now().date().isoformat()


class FixedClock:
    """Deterministic clock for tests: constructed from an ISO datetime."""

    def __init__(self, iso):
        self._dt = datetime.fromisoformat(iso)
        if self._dt.tzinfo is None:
            self._dt = self._dt.replace(tzinfo=timezone.utc)

    def set(self, iso):
        """Move the fixed instant (tests advance the service clock)."""
        self._dt = datetime.fromisoformat(iso)
        if self._dt.tzinfo is None:
            self._dt = self._dt.replace(tzinfo=timezone.utc)

    def now(self):
        return self._dt.astimezone(PT)

    def now_iso(self):
        return self.now().isoformat()

    def today_iso(self):
        return self.now().date().isoformat()
