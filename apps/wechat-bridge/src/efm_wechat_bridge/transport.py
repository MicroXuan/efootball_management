from __future__ import annotations

from enum import Enum
from collections.abc import Mapping
from typing import Protocol, runtime_checkable

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .models import InboundEvent, ObservedGroup, OutboxTask


class TransportHealth(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ready: bool
    login_status: str = Field(min_length=1, max_length=32)
    wechat_account_id: str | None = Field(default=None, min_length=1, max_length=256)
    wechat_version: str | None = Field(default=None, max_length=64)
    screen_locked: bool
    database_available: bool
    sender_available: bool
    error_code: str | None = Field(default=None, max_length=64)
    detail: str | None = Field(default=None, max_length=256)
    error_type: str | None = Field(default=None, max_length=128)

    @model_validator(mode="after")
    def validate_error(self) -> "TransportHealth":
        if self.ready and self.error_code:
            raise ValueError("ready transport cannot have an error code")
        if not self.ready and not self.error_code:
            raise ValueError("unready transport requires an error code")
        return self


class SendStatus(str, Enum):
    SENT = "SENT"
    FAILED = "FAILED"
    AMBIGUOUS = "AMBIGUOUS"


class SendResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: SendStatus
    readback_message_id: str | None = Field(default=None, min_length=1, max_length=256)
    error_code: str | None = Field(default=None, min_length=1, max_length=64)
    # Local diagnostics only. These are never part of the server acknowledgement.
    open_ms: int | None = Field(default=None, ge=0, exclude=True)
    input_ms: int | None = Field(default=None, ge=0, exclude=True)
    readback_ms: int | None = Field(default=None, ge=0, exclude=True)

    @model_validator(mode="after")
    def validate_result(self) -> "SendResult":
        if self.status is SendStatus.SENT:
            if not self.readback_message_id or self.error_code:
                raise ValueError("SENT requires readback_message_id and no error_code")
        elif not self.error_code or self.readback_message_id:
            raise ValueError("FAILED and AMBIGUOUS require error_code and no readback_message_id")
        return self


@runtime_checkable
class WechatTransport(Protocol):
    def health(self) -> TransportHealth: ...

    def observed_groups(self) -> list[ObservedGroup]: ...

    def poll(self, after_watermark: str | None) -> list[InboundEvent]: ...

    def send(self, task: OutboxTask) -> SendResult: ...


class ConfigurableWechatTransport(WechatTransport, Protocol):
    def configure_authorized_groups(self, groups: Mapping[str, str]) -> None: ...


class LiveWechatTransport:
    """Composes independently replaceable database receive and GUI send adapters."""

    def __init__(self, *, receiver: object, sender: object, session_guard: object) -> None:
        self._receiver = receiver
        self._sender = sender
        self._session_guard = session_guard
        self._server_private_targets: dict[str, str] = {}

    def configure_authorized_groups(self, groups: Mapping[str, str]) -> None:
        getattr(self._receiver, "configure_authorized_groups")(groups)
        getattr(self._sender, "configure_authorized_groups")(groups)

    def recover(self) -> None:
        self._receiver.recover()

    def configure_private_reply_contacts(self, contacts: list[str]) -> None:
        self._server_private_targets = self._receiver.private_reply_names(contacts)
        self._sender.configure_authorized_private_targets({**self._server_private_targets, **self._receiver.private_targets()})

    def health(self) -> TransportHealth:
        receiver_health = getattr(self._receiver, "health")()
        session = getattr(self._session_guard, "check")(require_foreground=False)
        if not receiver_health.ready:
            return receiver_health
        if not session.ready:
            return TransportHealth(
                ready=False,
                login_status=receiver_health.login_status,
                wechat_version=receiver_health.wechat_version,
                wechat_account_id=receiver_health.wechat_account_id,
                screen_locked=session.error_code == "WINDOW_SESSION_LOCKED",
                database_available=True,
                sender_available=False,
                error_code=session.error_code,
                detail=session.error_code,
            )
        return TransportHealth(
            ready=True,
            login_status=receiver_health.login_status,
            wechat_version=receiver_health.wechat_version,
            wechat_account_id=receiver_health.wechat_account_id,
            screen_locked=False,
            database_available=True,
            sender_available=True,
        )

    def observed_groups(self) -> list[ObservedGroup]:
        return getattr(self._receiver, "observed_groups")()

    def poll(self, after_watermark: str | None) -> list[InboundEvent]:
        events = getattr(self._receiver, "poll")(after_watermark)
        private_targets = getattr(self._receiver, "private_targets", lambda: {})()
        getattr(self._sender, "configure_authorized_private_targets")({**self._server_private_targets, **private_targets})
        return events

    def observed_members(self):
        return self._receiver.observed_members()

    def ack_observed_members(self, members):
        self._receiver.ack_observed_members(members)

    def scanned_cursors(self) -> dict[str, int]:
        return getattr(self._receiver, "scanned_cursors")()

    def send(self, task: OutboxTask) -> SendResult:
        return getattr(self._sender, "send")(task)
