"""Local-only Agent WeChat v4.15 adapter. No login, group mutation or owner privileges."""

from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import time
from collections import Counter
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote
from uuid import NAMESPACE_URL, UUID, uuid5

import httpx

from .agent_events import AgentEvents, cursor
from .commands import GROUP_COMMAND, PRIVATE_COMMAND, normalize_command
from .config import AgentSettings
from .models import InboundEvent, ObservedGroup, ObservedMember, OutboxTask
from .private_sessions import LABEL, PrivateSessions, SessionNotice
from .runtime import StructuredLogger
from .spool import BridgeSpool
from .private_admins import PrivateAdmins
from .transport import SendResult, SendStatus, TransportHealth

_VERSION = "4.15.0"


def _segment(value: str) -> str:
    if not isinstance(value, str) or not value or value in {".", ".."}:
        raise RuntimeError("AGENT_ID_INVALID")
    return quote(value, safe="")


def _stable(value: object) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[a-zA-Z0-9_.@:-]{1,256}", value))


class AgentWechatTransport:
    def __init__(
        self,
        settings: AgentSettings,
        *,
        enable_send: bool = False,
        transport: httpx.BaseTransport | None = None,
        send_lock=None,
        device_namespace: UUID | None = None,
    ) -> None:
        token = os.environ.get("EFM_AGENT_WECHAT_TOKEN")
        if not token:
            raise RuntimeError("AGENT_TOKEN_MISSING")
        self.settings = settings
        self._send_lock = send_lock or nullcontext()
        self._namespace = device_namespace
        self.enable_send = enable_send
        self.client = httpx.Client(
            base_url="http://127.0.0.1:6174/v1/",
            timeout=3,
            trust_env=False,
            headers={"Authorization": f"Bearer {token}"},
            transport=transport,
        )
        self.base = f"accounts/{_segment(settings.account_id)}/"
        self.stream = AgentEvents(self.client, self.base + "events/stream")
        self._groups: dict[str, str] = {}
        self._private: set[str] = set()
        self._recent: dict[str, datetime] = {}
        self._members: dict[tuple[str, str], ObservedMember] = {}
        self._server: str | None = None
        self._cursor: int | None = None
        self._gap = False
        self.sessions: PrivateSessions | None = None
        self.private_admins: PrivateAdmins | None = None
        self._notices = ThreadPoolExecutor(max_workers=1, thread_name_prefix="env-notice")
        self.counters: Counter[str] = Counter()

    def close(self) -> None:
        self.stream.stop.set()
        self._notices.shutdown(wait=True)
        self.client.close()

    def _get(self, path: str, *, timeout: float = 3, **params: str) -> dict[str, Any]:
        res = self.client.get((self.base + path).rstrip("/"), params=params, timeout=timeout)
        if res.status_code == 410 and path == "events":
            raise RuntimeError("AGENT_CURSOR_EXPIRED")
        return res.raise_for_status().json()

    def _check(self) -> None:
        status = self.client.get("status").raise_for_status().json()
        auth = status["auth"]
        required = {"read", "send"} if self.enable_send else {"read"}
        if (
            auth["kind"] != "scoped"
            or auth["accounts"] != [self.settings.account_id]
            or set(auth["scopes"]) != required
        ):
            raise RuntimeError("AGENT_TOKEN_SCOPE_INVALID")
        version = status["version"]
        if (
            version["product"] != "agent-wechat"
            or version["version"] != _VERSION
            or version["apiVersion"] != 1
            or status["state"] != "ready"
        ):
            raise RuntimeError("AGENT_VERSION_UNSUPPORTED")
        server = status["serverId"]
        if not server or (self._server and self._server != server):
            raise RuntimeError("AGENT_STORE_CHANGED")
        acc = self._get("")
        if acc["authenticated"] is not True or acc["connection"] != "online":
            raise RuntimeError("AGENT_OFFLINE")
        if acc["id"] != self.settings.account_id or acc["ownUsername"] != self.settings.own_username:
            raise RuntimeError("AGENT_ACCOUNT_MISMATCH")
        if acc["incomingTransport"] != "native_push" or acc.get("profileRecoveryPending"):
            raise RuntimeError("AGENT_PUSH_UNAVAILABLE")
        self._server = server

    def initialize(self, spool: BridgeSpool) -> None:
        self._check()
        saved = spool.scan_cursors()
        if saved:
            if set(saved) != {self._server}:
                raise RuntimeError("AGENT_STORE_CHANGED")
            self._cursor = saved[self._server]
            head = cursor(self._get("events", newest="true", limit="1")["nextCursor"])
            if head < self._cursor:
                raise RuntimeError("AGENT_CURSOR_ROLLBACK")
            self._get("events", after=str(self._cursor), limit="1")
        else:
            # Persist the initial boundary BEFORE the first upload or any EFM request.
            self._cursor = cursor(self._get("events", newest="true", limit="1")["nextCursor"])
            spool.update_scan_cursors(self.scanned_cursors())

    def health(self) -> TransportHealth:
        error = None
        try:
            self._check()
            if self._gap:
                error = "AGENT_CURSOR_EXPIRED"
        except RuntimeError as exc:
            error = str(exc)
        except (ValueError, KeyError, TypeError, httpx.HTTPError):
            error = "AGENT_UNAVAILABLE"
        return TransportHealth(
            ready=not error,
            database_available=not error,
            screen_locked=False,
            sender_available=not error and self.enable_send and self.stream.connected.is_set(),
            wechat_version="agent-wechat/" + _VERSION,
            login_status="UNKNOWN" if error else "LOGGED_IN",
            wechat_account_id=None if error else self.settings.own_username,
            error_code=error,
        )

    def recover(self) -> None:
        # batch() reconnects on the next pass from the last durable boundary.
        self._check()

    def _group(self, gid: str) -> str | None:
        info = self._get("groups/" + _segment(gid))
        if info["id"] != gid or info.get("isInGroup") is None:
            raise RuntimeError("AGENT_MEMBERSHIP_UNKNOWN")
        if info["isInGroup"] is not True:
            return None
        title = info.get("name") or info.get("displayName")
        if not isinstance(title, str) or not title.strip() or len(title.strip()) > 128:
            raise RuntimeError("AGENT_GROUP_NAME_INVALID")
        return title.strip()

    def observed_groups(self) -> list[ObservedGroup]:
        # This device's entire inventory is its explicit local allowlist.
        return [
            ObservedGroup(wechat_group_id=gid, display_name=title)
            for gid in sorted(self.settings.group_ids)
            if (title := self._group(gid))
        ]

    def configure_authorized_groups(self, groups: Mapping[str, str]) -> None:
        self._groups = {gid: name for gid, name in groups.items() if gid in self.settings.group_ids}

    def configure_private_reply_contacts(self, contacts: list[str]) -> None:
        self._private = set(contacts).intersection(self.settings.private_ids)

    def enrich_members(self, members: list[ObservedMember]) -> list[ObservedMember]:
        # Run on the member worker so a missing nickname never stalls a bid.
        result = []
        for member in members:
            gid, sender = member.wechat_group_id, member.wechat_contact_id
            if gid not in self._groups:
                continue
            try:
                lookup = self._get(f"groups/{_segment(gid)}/members/{_segment(sender)}")
                info = lookup.get("member") or {}
                if lookup["groupId"] == gid and info.get("username") == sender:
                    name = info.get("roomDisplayName") or info.get("displayName") or info.get("nickname")
                    if isinstance(name, str) and name.strip():
                        member = member.model_copy(update={"display_name": name.strip()[:128]})
            except (httpx.HTTPError, KeyError, TypeError, ValueError):
                pass
            result.append(member)
        return result

    def observed_members(self) -> list[ObservedMember]:
        return list(self._members.values())

    def ack_observed_members(self, members: list[ObservedMember]) -> None:
        for member in members:
            self._members.pop((member.wechat_group_id, member.wechat_contact_id), None)

    def scanned_cursors(self) -> dict[str, int]:
        if self._server is None or self._cursor is None:
            raise RuntimeError("AGENT_NOT_INITIALIZED")
        return {self._server: self._cursor}

    def _notify(self, task: SessionNotice) -> None:
        result = self.send(task)
        StructuredLogger().emit("private_environment_notice", status=result.status.value,
                                readback=bool(result.readback_message_id))

    def _dynamic_admin(self, target: str) -> PrivateAdmins | None:
        if (self.private_admins and self.settings.private_route in (None, self.private_admins.route)
                and target not in self.settings.private_ids and self.private_admins.eligible(target)):
            return self.private_admins
        return None

    def _silent_request(self, msg: dict[str, Any], stamp: datetime, index: int) -> InboundEvent | None:
        # Check the original message before any prefix stripping or normalization.
        sender, mid = msg["senderId"], msg.get("serverId")
        admins = self.private_admins
        if not admins or not _stable(mid) or mid == "0":
            return None
        if not admins.register_silently(sender, mid, msg["body"].strip()):
            return None
        return InboundEvent(message_id=mid, conversation_id=sender, sender_id=sender,
                            conversation_type="PRIVATE", sent_at=stamp, text="帮助",
                            message_type="ADMIN_REQUEST", sequence=f"{index:020d}")

    def _message(self, event: dict[str, Any], groups: Mapping[str, str]) -> InboundEvent | None:
        if event["kind"] != "message.committed":
            return None
        data = event["data"]
        thread = data["threadId"]
        group = thread.endswith("@chatroom")
        dynamic = self._dynamic_admin(thread) if not group else None
        if data["direction"] != "incoming" or (not dynamic and thread not in (groups if group else self.settings.private_ids)):
            return None
        if data.get("origin") != "live":
            self.counters["non_live"] += 1
            return None
        mid = data["messageId"]
        msg = self._get("messages/" + _segment(mid), timeout=0.25 if dynamic else 3)
        if msg["id"] != mid or msg["threadId"] != thread or msg["accountId"] != self.settings.account_id:
            raise RuntimeError("AGENT_MESSAGE_MISMATCH")
        if msg["type"] != 1 or msg["direction"] != "incoming" or msg.get("recall"):
            return None
        # NativeMessage permits null text, sender and timestamp. An unreadable
        # message must not permanently block the cursor for the whole account.
        if not isinstance(msg.get("body"), str) or not msg.get("createdAt") or not msg.get("senderId"):
            self.counters["incomplete"] += 1
            return None
        sender = msg["senderId"]
        if sender == self.settings.own_username:
            return None
        if not _stable(sender) or (not group and sender != thread) or sender.endswith("@chatroom"):
            raise RuntimeError("AGENT_SENDER_INVALID")
        stamp = datetime.fromisoformat(msg["createdAt"])
        if stamp.tzinfo is None:
            raise RuntimeError("AGENT_TIMESTAMP_INVALID")
        # Never execute an old pause, confirmation or bid on initial login / backlog replay.
        age = (datetime.now(UTC) - stamp).total_seconds()
        if age < -5 or age > 30:
            if not group and self.sessions and sender in self.sessions.admins and _stable(msg.get("serverId")):
                try:
                    self.sessions.decide(sender, msg["serverId"], cursor(event["cursor"]), msg["body"], stale=True)
                except sqlite3.Error:
                    logging.getLogger(__name__).error("private_environment_storage_failed")
            self.counters["stale"] += 1
            return None
        if group:
            self._members[thread, sender] = ObservedMember(
                wechat_group_id=thread, wechat_contact_id=sender, display_name=None, observed_at=stamp
            )
        body = msg["body"].strip()
        if dynamic:
            if not _stable(msg.get("serverId")) or msg["serverId"] == "0":
                return None
            if body == "帮助" and dynamic.route != dynamic.default_route:
                return self._silent_request(msg, stamp, cursor(event["cursor"]))
            body = dynamic.command(sender, msg["serverId"], body, stamp)
            if not body:
                return None
        elif not group and self.sessions and sender in self.sessions.admins:
            if not self.settings.private_route or not _stable(msg["serverId"]) or msg["serverId"] == "0":
                return None
            try:
                decision = self.sessions.decide(sender, msg["serverId"], cursor(event["cursor"]), body)
            except sqlite3.Error:
                logging.getLogger(__name__).error("private_environment_storage_failed")
                return None
            if decision.notice and self.enable_send:
                self._recent[thread] = stamp
                task = SessionNotice(
                    id=uuid5(NAMESPACE_URL, f"env/{self.settings.account_id}/{sender}/{msg['serverId']}"),
                    target_type="PRIVATE", target_id=sender, text=decision.notice, priority=0,
                    scheduled_at=stamp,
                )
                self._notices.submit(self._notify, task)
            if decision.route != self.settings.private_route:
                return self._silent_request(msg, stamp, cursor(event["cursor"])) if decision.route else None
            body = decision.text
        elif not group and self.settings.private_route:
            # Classify once from the original text. A malformed or disabled staging
            # command must never fall through to the production API.
            staging = body.startswith("体验")
            if staging != (self.settings.private_route == "staging"):
                return self._silent_request(msg, stamp, cursor(event["cursor"]))
            if staging or body.startswith("正式"):
                body = re.sub(r"^(?:体验|正式)\s*[:：]?\s*", "", body, count=1)
        text = normalize_command(body, group)
        if not group and text == "幫助":
            text = "帮助"
        if len(text) > 2000 or not (GROUP_COMMAND if group else PRIVATE_COMMAND).fullmatch(text):
            return None
        if not _stable(msg["serverId"]) or msg["serverId"] == "0":
            raise RuntimeError("AGENT_SERVER_ID_MISSING")
        if group and text.isdecimal():
            self.counters["numeric"] += 1
            if self.settings.bid_order != "event_cursor":
                return None
        if not group and (not dynamic or dynamic.active(sender, stamp)):
            self._recent[thread] = stamp
        self.counters["group" if group else "private"] += 1
        return InboundEvent(
            message_id=msg["serverId"],
            conversation_id=thread,
            sender_id=sender,
            conversation_type="GROUP" if group else "PRIVATE",
            sent_at=stamp,
            text=text,
            # Local log order only. Never impersonate the Windows sort_seq.
            sequence=f"{cursor(event['cursor']):020d}",
        )

    def _decode(self, items: list[dict[str, Any]]) -> list[InboundEvent]:
        groups = self._groups
        verified: dict[str, str] = {}
        events = []
        # Bound cumulative local lookup time for unsolicited contacts in a batch.
        applicant_budget = 0.25
        for item in items:
            started = None
            if item["kind"] == "message.committed":
                gid = item["data"]["threadId"]
                if gid in groups and gid not in verified and self._group(gid) == groups[gid]:
                    verified[gid] = groups[gid]
                dynamic = self._dynamic_admin(gid)
                if dynamic and not dynamic.active(gid, datetime.now(UTC)):
                    if applicant_budget <= 0:
                        self.counters["private_discarded"] += 1
                        continue
                    started = time.monotonic()
            try:
                event = self._message(item, verified)
            except (httpx.HTTPError, RuntimeError, ValueError, KeyError, TypeError):
                # An unreadable, unsolicited private message must not stall group bids.
                if item["kind"] != "message.committed" or not self._dynamic_admin(item["data"].get("threadId")):
                    raise
                self.counters["private_discarded"] += 1
                continue
            finally:
                if started is not None:
                    applicant_budget -= time.monotonic() - started
            if event:
                events.append(event)
        return events

    def observe(self) -> dict[str, int]:
        """Read only. No spool, heartbeat, EFM credentials or write-capable daemon token."""
        if self.enable_send:
            raise RuntimeError("AGENT_READ_ONLY_REQUIRED")
        self._check()
        self.configure_authorized_groups({g.wechat_group_id: g.display_name for g in self.observed_groups()})
        items = self._get("events", newest="true", limit="100")["items"]
        self.counters.clear()
        self._decode(items)
        return {"events": len(items), "groups": len(self._groups), **self.counters}

    def poll(self, after_watermark: str | None) -> list[InboundEvent]:
        if not self._server or not after_watermark:
            raise RuntimeError("AGENT_NOT_INITIALIZED")
        after = json.loads(after_watermark)[self._server]
        try:
            items = self.stream.batch(after)
        except RuntimeError as exc:
            if str(exc) == "AGENT_CURSOR_EXPIRED":
                self._gap = True
            raise
        events = self._decode(items)
        self._cursor = cursor(items[-1]["cursor"]) if items else after
        return events

    def filter_pending(self, events: list[InboundEvent]) -> list[InboundEvent]:
        # The spool survives restarts and local allowlist changes. Re-check it before delivery.
        allowed = []
        groups = self._groups
        verified = {}
        for event in events:
            target = event.conversation_id
            if event.conversation_type == "GROUP":
                if target not in groups or (
                    event.text.isdecimal() and self.settings.bid_order != "event_cursor"
                ):
                    continue
                if target not in verified:
                    verified[target] = self._group(target)
                if verified[target] != groups[target]:
                    continue
            elif target != event.sender_id:
                continue
            elif event.message_type == "ADMIN_REQUEST":
                if not self.private_admins or not self.private_admins.can_register_silently(target, event.text):
                    continue
            elif dynamic := self._dynamic_admin(target):
                if not dynamic.allow_pending(target, event.message_id, event.text, event.sent_at):
                    continue
            elif target not in self.settings.private_ids:
                continue
            elif self.sessions and target in self.sessions.admins:
                try:
                    if not self.sessions.allow_pending(target, self.settings.private_route, event.text):
                        continue
                except sqlite3.Error:
                    continue
            if -5 <= (datetime.now(UTC) - event.sent_at).total_seconds() <= 30:
                allowed.append(event)
        return allowed

    def _authorized(self, task: OutboxTask) -> bool:
        target = task.target_id
        if task.target_type == "GROUP":
            title = self._group(target) if target in self._groups else None
            return bool(title and self._groups.get(target) == title)
        recent = self._recent.get(target)
        if dynamic := self._dynamic_admin(target):
            return dynamic.allow_reply(task, recent)
        return target in self.settings.private_ids and (
            target in self._private
            or (recent is not None and (datetime.now(UTC) - recent).total_seconds() < 86400)
        )

    def _reply_text(self, task: OutboxTask) -> str:
        route = self.settings.private_route
        dynamic = self._dynamic_admin(task.target_id) if task.target_type == "PRIVATE" else None
        if dynamic:
            route = dynamic.route
        if task.target_type != "PRIVATE" or not route or isinstance(task, SessionNotice):
            return task.text
        switching = self.sessions and task.target_id in self.sessions.admins
        if route == "production" and not switching and not dynamic:
            return "【正式】\n" + task.text
        # Keep the generated confirmation instructions safe to copy verbatim.
        prefix = "体验" if route == "staging" else "正式"
        body = re.sub(r"(?m)^((?:放弃：)?)(确认|取消|操作) ([A-Fa-f0-9]{12})$",
                      rf"\1{prefix} \2 \3", task.text)
        if switching or dynamic:
            return LABEL[route] + "\n" + body
        return "【体验】每条命令前加「体验 」，省略则发往正式环境。\n" + body

    def _key(self, task: OutboxTask) -> str:
        return str(uuid5(self._namespace, str(task.id))) if self._namespace else str(task.id)

    def _lookup(self, task: OutboxTask) -> dict[str, Any]:
        return self._get("sends/by-idempotency-key", key=self._key(task))

    def _confirm(self, task: OutboxTask, intent: dict[str, Any]) -> SendResult:
        deadline = time.monotonic() + 7
        while True:
            if intent["accountId"] != self.settings.account_id or intent["destination"] != task.target_id:
                break
            state = intent["state"]
            if state in ("failed", "cancelled"):
                return SendResult(status=SendStatus.FAILED, error_code="AGENT_SEND_REJECTED")
            if state not in ("queued", "submitting", "accepted"):
                break
            server_id, local_id = intent.get("serverId"), intent.get("localMessageId")
            if state == "accepted" and _stable(server_id) and server_id != "0" and local_id:
                msg = self._get("messages/" + _segment(local_id))
                if (
                    msg["id"] == local_id
                    and msg["serverId"] == server_id
                    and msg["accountId"] == self.settings.account_id
                    and msg["threadId"] == task.target_id
                    and msg["direction"] == "outgoing"
                    and msg["type"] == 1
                    and msg["body"] == self._reply_text(task)
                    and not msg.get("recall")
                ):
                    if (self.sessions and task.target_type == "PRIVATE" and self.settings.private_route
                            and task.target_id in self.sessions.admins and not isinstance(task, SessionNotice)):
                        try:
                            self.sessions.remember_preview(self.settings.private_route, task)
                        except sqlite3.Error:
                            logging.getLogger(__name__).error("private_preview_storage_failed")
                    return SendResult(status=SendStatus.SENT, readback_message_id=server_id)
                break
            if time.monotonic() >= deadline:
                break
            time.sleep(0.25)
            intent = self._lookup(task)
        return SendResult(status=SendStatus.AMBIGUOUS, error_code="AGENT_SEND_UNCONFIRMED")

    def reconcile(self, task: OutboxTask) -> SendResult:
        """Look up an interrupted send. Never POST again when its result is unknown."""
        try:
            self._check()
            return self._confirm(task, self._lookup(task))
        except (httpx.HTTPError, RuntimeError, KeyError, ValueError, TypeError):
            return SendResult(status=SendStatus.AMBIGUOUS, error_code="AGENT_LOOKUP_FAILED")

    def send(self, task: OutboxTask) -> SendResult:
        try:
            admitted = self.enable_send and self.health().sender_available and self._authorized(task)
        except (httpx.HTTPError, RuntimeError, KeyError, ValueError, TypeError):
            admitted = False
        if not admitted:
            return SendResult(status=SendStatus.FAILED, error_code="AGENT_SEND_BLOCKED")
        try:
            # Serialize submissions for this account without blocking on peer readback.
            with self._send_lock:
                res = self.client.post(
                    self.base + "sends",
                    headers={"Idempotency-Key": self._key(task)},
                    json={"threadId": task.target_id, "text": self._reply_text(task)},
                )
            return self._confirm(task, res.raise_for_status().json())
        except (httpx.HTTPError, RuntimeError, KeyError, ValueError, TypeError):
            return self.reconcile(task)
