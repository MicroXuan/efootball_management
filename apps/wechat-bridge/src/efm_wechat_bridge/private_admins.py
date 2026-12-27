"""Device-scoped private grants. Route each request before consulting permissions."""
from __future__ import annotations

import re
import time
from datetime import UTC, datetime

from .models import OutboxTask
from .private_sessions import PREFIX

# Unapproved contacts may receive only this exact acknowledgement, not arbitrary outbox content.
APPLICATION_REPLY = "管理员私聊\n已登记私聊申请，请联系平台管理员核对微信标识并关联管理员账号。授权前无法执行管理命令。"
INACTIVE_REPLY = "管理员私聊\n管理员账号已停用。"


class PrivateAdmins:
    def __init__(self, own_id: str, *, route: str, default_route: str,
                 shared_requests: bool = False, clock=time.monotonic):
        if route not in ("staging", "production") or default_route not in ("staging", "production"):
            raise ValueError("INVALID_ADMIN_ROUTE")
        self.route = route
        self.default_route = default_route
        self._shared_requests = shared_requests
        self._silent_supported = False
        self._silent_requests: dict[str, tuple[str, float]] = {}
        self._clock = clock
        self._own = own_id
        self._snapshot: tuple[float, dict[str, datetime]] = (0, {})
        self._applications: dict[str, tuple[str, float]] = {}

    def eligible(self, sender: object) -> bool:
        return (isinstance(sender, str) and sender not in (self._own, ".", "..")
                and bool(re.fullmatch(r"[a-zA-Z0-9_.:-]{1,256}", sender)))

    def sync(self, contacts: object, *, supports_silent: bool = False) -> None:
        self._silent_supported = supports_silent is True
        # Replace atomically. A missing or invalid field revokes dynamic access without
        # affecting the configured groups or users of the older private routing mode.
        records = {}
        if not isinstance(contacts, list):
            self._snapshot = (0, {})
            return
        for item in contacts:
            try:
                sender = item["wechatContactId"]
                bound_at = datetime.fromisoformat(item["boundAt"])
                if not self.eligible(sender) or not bound_at.tzinfo or sender in records:
                    raise ValueError
                records[sender] = bound_at
            except (KeyError, TypeError, ValueError):
                self._snapshot = (0, {})
                return
        self._snapshot = (self._clock() + 15, records)

    @property
    def active_count(self) -> int:
        return len(self._snapshot[1])

    def active(self, sender: str, stamp: datetime) -> bool:
        expires, grants = self._snapshot
        return self._clock() < expires and sender in grants and stamp >= grants[sender]

    def command(self, sender: str, message_id: str, body: str, stamp: datetime) -> str | None:
        if not self.eligible(sender):
            return None
        # Both readers see the same original text. Never fall through to the
        # other API when the selected route is unavailable or not authorized.
        prefix = PREFIX.match(body)
        destination = self.default_route
        if prefix:
            destination = "staging" if prefix[1] == "体验" else "production"
        if destination != self.route:
            return None
        text = body[prefix.end():] if prefix else body
        if text.startswith(("绑定", "正式", "体验")):
            return None
        if self.active(sender, stamp):
            return text
        if text != "帮助" or self._clock() >= self._snapshot[0]:
            return None
        return "帮助" if self._remember(self._applications, sender, message_id) else None

    def _remember(self, requests: dict[str, tuple[str, float]], sender: str, message_id: str) -> bool:
        now = self._clock()
        for key, (_, started) in list(requests.items()):
            if now - started >= 90:
                del requests[key]
        prior = requests.get(sender)
        if prior and prior[0] == message_id:
            return True
        if (prior and now - prior[1] < 30) or len(requests) >= 100:
            return False
        requests[sender] = (message_id, now)
        return True

    def can_register_silently(self, sender: str, body: str) -> bool:
        # A silent copy never opens a reply window or authorizes a command.
        expires, grants = self._snapshot
        return (self._shared_requests and self._silent_supported and self._clock() < expires
                and body == "帮助" and self.eligible(sender) and sender not in grants)

    def register_silently(self, sender: str, message_id: str, body: str) -> bool:
        return (self.can_register_silently(sender, body)
                and self._remember(self._silent_requests, sender, message_id))

    def allow_pending(self, sender: str, message_id: str, text: str, stamp: datetime) -> bool:
        if text.startswith(("绑定", "正式", "体验")):
            return False
        if self.active(sender, stamp):
            return True
        pending = self._applications.get(sender)
        return bool(text == "帮助" and pending and pending[0] == message_id
                    and self._clock() - pending[1] < 90)

    def allow_reply(self, task: OutboxTask, recent: datetime | None) -> bool:
        if (recent and -5 <= (datetime.now(UTC) - recent).total_seconds() <= 300
                and self.active(task.target_id, task.scheduled_at) and self.active(task.target_id, recent)):
            return True
        pending = self._applications.get(task.target_id)
        return bool(pending and self._clock() - pending[1] < 90
                    and task.text in (APPLICATION_REPLY, INACTIVE_REPLY))
