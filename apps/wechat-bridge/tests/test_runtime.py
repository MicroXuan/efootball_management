from __future__ import annotations

import io
import json
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID

from efm_wechat_bridge.api_client import BridgeApiError
from efm_wechat_bridge.config import BridgeSettings
from efm_wechat_bridge.fake_transport import FakeWechatTransport
from efm_wechat_bridge.models import InboundEvent, ObservedGroup, OutboxTask, SendAck
from efm_wechat_bridge.runtime import BridgeRuntime, StructuredLogger
from efm_wechat_bridge.spool import BridgeSpool
from efm_wechat_bridge.transport import SendResult, SendStatus, TransportHealth


DEVICE_ID = UUID("11111111-1111-4111-8111-111111111111")


def settings(tmp_path: Path, *, send_enabled: bool = True) -> BridgeSettings:
    return BridgeSettings.model_validate({
        "environment": "test",
        "api_url": "https://league.example.com",
        "device_id": DEVICE_ID,
        "state_dir": tmp_path,
        "send_enabled": send_enabled,
        "poll_interval_seconds": 0.5,
        "heartbeat_interval_seconds": 5,
        "EFM_WECHAT_BRIDGE_TOKEN": "runtime-token-" + "x" * 32,
    })


def inbound(message_id: str = "message-1", sequence: str = "0001") -> InboundEvent:
    return InboundEvent(
        message_id=message_id,
        conversation_type="GROUP",
        conversation_id="league@chatroom",
        sender_id="member-wxid",
        sent_at=datetime(2026, 10, 9, 12, 0, tzinfo=UTC),
        text="查询赛程",
        sequence=sequence,
    )


def outgoing() -> OutboxTask:
    return OutboxTask(
        id=UUID("22222222-2222-4222-8222-222222222222"),
        target_type="GROUP",
        target_id="league@chatroom",
        text="赛程回复",
        priority=100,
        scheduled_at=datetime(2026, 10, 9, 12, 0, tzinfo=UTC),
    )


class FakeApi:
    def __init__(self) -> None:
        self.heartbeats: list[dict[str, object]] = []
        self.uploads: list[list[str]] = []
        self.claims = 0
        self.acks: list[tuple[str, SendAck]] = []
        self.claimed: list[OutboxTask] = []
        self.upload_error: Exception | None = None
        self.heartbeat_error: Exception | None = None

    def heartbeat(self, payload: dict[str, object]) -> dict[str, object]:
        if self.heartbeat_error:
            raise self.heartbeat_error
        self.heartbeats.append(payload)
        return {
            "acceptedAt": "2026-10-09T12:00:00Z",
            "enabledGroups": [{
                "wechatGroupId": "league@chatroom",
                "displayName": "CELL 联赛群",
            }],
        }

    def upload_messages(self, events: list[InboundEvent]) -> list[dict[str, object]]:
        if self.upload_error:
            raise self.upload_error
        self.uploads.append([event.message_id for event in events])
        return [
            {"messageId": event.message_id, "status": "ACCEPTED", "inboundId": str(DEVICE_ID), "resultCode": None}
            for event in events
        ]

    def claim_outbox(self, *, limit: int) -> list[OutboxTask]:
        assert limit == 20
        self.claims += 1
        tasks, self.claimed = self.claimed, []
        return tasks

    def ack_outbox(self, message_id: UUID | str, ack: SendAck) -> None:
        self.acks.append((str(message_id), ack))


def make_runtime(
    tmp_path: Path,
    *,
    transport: FakeWechatTransport | None = None,
    api: FakeApi | None = None,
    enable_send: bool = False,
) -> tuple[BridgeRuntime, FakeWechatTransport, FakeApi, BridgeSpool]:
    resolved_transport = transport or FakeWechatTransport(
        groups=[ObservedGroup(wechat_group_id="league@chatroom", display_name="CELL 联赛群")]
    )
    resolved_api = api or FakeApi()
    spool = BridgeSpool(tmp_path / "bridge.sqlite3")
    runtime = BridgeRuntime(
        settings=settings(tmp_path),
        spool=spool,
        api=resolved_api,
        transport=resolved_transport,
        enable_send=enable_send,
    )
    return runtime, resolved_transport, resolved_api, spool


def test_doctor_fails_closed_when_transport_or_api_is_unhealthy(tmp_path: Path) -> None:
    unhealthy = TransportHealth(
        ready=False,
        login_status="UNKNOWN",
        screen_locked=True,
        database_available=False,
        sender_available=False,
        error_code="WINDOW_SESSION_LOCKED",
    )
    runtime, _, api, _ = make_runtime(tmp_path, transport=FakeWechatTransport(health=unhealthy), enable_send=True)

    report = runtime.doctor()

    assert report.passed is False
    assert "WINDOW_SESSION_LOCKED" in report.errors
    assert api.heartbeats == []
    assert runtime.send_once() == 0


def test_heartbeat_reports_inventory_and_applies_authorized_group_config(tmp_path: Path) -> None:
    runtime, transport, api, _ = make_runtime(tmp_path)

    report = runtime.doctor()

    assert report.passed is True
    assert api.heartbeats[0]["observedGroupsComplete"] is True
    assert api.heartbeats[0]["observedGroups"] == [
        {"wechatGroupId": "league@chatroom", "displayName": "CELL 联赛群"}
    ]
    assert transport.authorized_groups == {"league@chatroom": "CELL 联赛群"}


def test_receive_spools_uploads_then_acknowledges_and_advances_watermark(tmp_path: Path) -> None:
    runtime, transport, api, spool = make_runtime(tmp_path)
    transport.inject_inbound(inbound())

    assert runtime.receive_upload_once() == 1

    assert api.uploads == [["message-1"]]
    assert spool.pending_inbound(limit=50) == []
    assert spool.watermark() == "0001"


def test_api_outage_leaves_inbound_durable_for_redelivery(tmp_path: Path) -> None:
    api = FakeApi()
    api.upload_error = BridgeApiError("BRIDGE_API_UNAVAILABLE", terminal=False)
    runtime, transport, _, spool = make_runtime(tmp_path, api=api)
    transport.inject_inbound(inbound())

    assert runtime.receive_upload_once() == 0

    assert [event.message_id for event in spool.pending_inbound(limit=50)] == ["message-1"]
    assert spool.watermark() is None


def test_send_claims_only_after_fresh_doctor_and_maps_all_results(tmp_path: Path) -> None:
    api = FakeApi()
    api.claimed = [outgoing()]
    transport = FakeWechatTransport(send_results=[
        SendResult(status=SendStatus.SENT, readback_message_id="wechat-id-1")
    ])
    runtime, _, _, spool = make_runtime(tmp_path, api=api, transport=transport, enable_send=True)

    assert runtime.send_once() == 0
    assert api.claims == 0
    assert runtime.doctor().passed is True
    assert runtime.send_once() == 1
    assert api.acks[0][1].status == "SENT"
    assert spool.outbox_record(outgoing().id).status == "COMPLETED"  # type: ignore[union-attr]


def test_agent_renews_held_empty_claim_without_skipping_legacy_or_post_send_delay(tmp_path, monkeypatch):
    runtime, transport, api, _ = make_runtime(tmp_path, enable_send=True)
    runtime.settings = runtime.settings.model_copy(update={"transport": "agent_wechat"})
    assert runtime.doctor().passed
    now = 0
    monkeypatch.setattr("efm_wechat_bridge.runtime.time.monotonic", lambda: now)
    assert runtime.send_once() == 0
    assert not runtime._send_wakeup.is_set()
    claim = api.claim_outbox

    elapsed = 1

    def delayed(*, limit):
        nonlocal now
        now += elapsed
        return claim(limit=limit)

    api.claim_outbox = delayed
    assert runtime.send_once() == 0
    assert not runtime._send_wakeup.is_set()
    elapsed = 10
    assert runtime.send_once() == 0
    assert runtime._send_wakeup.is_set()
    runtime._send_wakeup.clear()
    api.claimed = [outgoing()]
    transport.inject_send_result(SendResult(status=SendStatus.SENT, readback_message_id="reply"))
    assert runtime.send_once() == 1
    assert not runtime._send_wakeup.is_set()
    assert len(transport.sent_tasks) == len(api.acks) == 1


def test_agent_does_not_send_after_heartbeat_loss_during_claim(tmp_path):
    runtime, transport, api, spool = make_runtime(tmp_path, enable_send=True)
    runtime.settings = runtime.settings.model_copy(update={"transport": "agent_wechat"})
    assert runtime.doctor().passed

    def lose_heartbeat(*, limit):
        api.heartbeat_error = BridgeApiError("BRIDGE_UNAUTHORIZED", terminal=True)
        assert not runtime.heartbeat_once()
        return [outgoing()]

    api.claim_outbox = lose_heartbeat
    assert runtime.send_once() == 0
    assert not transport.sent_tasks and not api.acks
    assert spool.outbox_record(outgoing().id) is None


def test_ambiguous_send_is_acknowledged_once_and_stops_later_sends(tmp_path: Path) -> None:
    api = FakeApi()
    second = outgoing().model_copy(update={"id": UUID("33333333-3333-4333-8333-333333333333")})
    api.claimed = [outgoing(), second]
    transport = FakeWechatTransport(send_results=[
        SendResult(status=SendStatus.AMBIGUOUS, error_code="WECHAT_SEND_UNCONFIRMED"),
        SendResult(status=SendStatus.SENT, readback_message_id="must-not-send"),
    ])
    runtime, _, _, spool = make_runtime(tmp_path, api=api, transport=transport, enable_send=True)
    assert runtime.doctor().passed is True

    assert runtime.send_once() == 1

    assert len(transport.sent_tasks) == 1
    assert api.acks[0][1].status == "AMBIGUOUS"
    assert spool.outbox_record(outgoing().id).status == "AMBIGUOUS"  # type: ignore[union-attr]


def test_retryable_failed_send_can_be_reclaimed_and_succeed(tmp_path: Path) -> None:
    api = FakeApi()
    api.claimed = [outgoing()]
    transport = FakeWechatTransport(send_results=[
        SendResult(status=SendStatus.FAILED, error_code="WINDOW_NOT_READY"),
        SendResult(status=SendStatus.SENT, readback_message_id="wechat-id-after-retry"),
    ])
    runtime, _, _, spool = make_runtime(tmp_path, api=api, transport=transport, enable_send=True)
    assert runtime.doctor().passed is True

    assert runtime.send_once() == 1
    assert spool.outbox_record(outgoing().id).status == "PENDING"  # type: ignore[union-attr]
    api.claimed = [outgoing()]
    assert runtime.send_once() == 1

    assert [ack.status for _, ack in api.acks] == ["FAILED", "SENT"]
    assert spool.outbox_record(outgoing().id).status == "COMPLETED"  # type: ignore[union-attr]


def test_lock_transition_stops_before_claiming_or_consuming_outbox(tmp_path: Path) -> None:
    runtime, transport, api, _ = make_runtime(tmp_path, enable_send=True)
    assert runtime.doctor().passed is True
    transport.set_health(TransportHealth(
        ready=False,
        login_status="LOGGED_IN",
        wechat_version="4.1.15.13",
        screen_locked=True,
        database_available=True,
        sender_available=False,
        error_code="WINDOW_SESSION_LOCKED",
    ))

    assert runtime.send_once() == 0
    assert api.claims == 0


def test_supervised_runtime_stops_within_bound_and_logs_only_safe_codes(tmp_path: Path) -> None:
    stream = io.StringIO()
    api = FakeApi()
    api.heartbeat_error = RuntimeError("secret-token=do-not-log")
    runtime, _, _, _ = make_runtime(tmp_path, api=api)
    runtime.logger = StructuredLogger(stream=stream)
    thread = threading.Thread(target=runtime.run_forever)
    thread.start()
    runtime.request_stop()
    thread.join(timeout=2)

    assert thread.is_alive() is False
    log_text = stream.getvalue()
    assert "do-not-log" not in log_text
    for line in log_text.splitlines():
        json.loads(line)


def test_successful_heartbeat_refreshes_long_running_send_gate(tmp_path: Path) -> None:
    runtime, _, api, _ = make_runtime(tmp_path, enable_send=True)
    assert runtime.doctor().passed is True
    runtime._doctor_passed_at = datetime.now(UTC) - timedelta(minutes=11)
    api.claimed = [outgoing()]

    assert runtime.heartbeat_once() is True
    assert runtime.send_once() == 1


def test_restarted_in_flight_send_becomes_ambiguous_without_resending(tmp_path: Path) -> None:
    api = FakeApi()
    api.claimed = [outgoing()]
    transport = FakeWechatTransport(send_results=[
        SendResult(status=SendStatus.SENT, readback_message_id="must-not-send")
    ])
    runtime, _, _, spool = make_runtime(tmp_path, api=api, transport=transport, enable_send=True)
    spool.remember_outbox(outgoing())
    spool.mark_outbox_in_flight(outgoing().id)
    assert runtime.doctor().passed is True

    assert runtime.send_once() == 1

    assert transport.sent_tasks == []
    assert api.acks[0][1].status == "AMBIGUOUS"
    assert spool.outbox_record(outgoing().id).status == "AMBIGUOUS"  # type: ignore[union-attr]


def test_unexpected_transport_send_error_is_ambiguous_without_stranding_in_flight(
    tmp_path: Path,
) -> None:
    class ExplodingTransport(FakeWechatTransport):
        def send(self, task: OutboxTask) -> SendResult:
            del task
            raise OverflowError("64-bit window handle")

    api = FakeApi()
    api.claimed = [outgoing()]
    transport = ExplodingTransport(
        groups=[ObservedGroup(wechat_group_id="league@chatroom", display_name="CELL 联赛群")]
    )
    runtime, _, _, spool = make_runtime(
        tmp_path,
        api=api,
        transport=transport,
        enable_send=True,
    )
    assert runtime.doctor().passed is True

    assert runtime.send_once() == 1
    assert spool.outbox_record(outgoing().id).status == "AMBIGUOUS"  # type: ignore[union-attr]
    assert api.acks[0][1].status == "AMBIGUOUS"
    assert api.acks[0][1].error_code == "WECHAT_SEND_EXCEPTION"


def test_runtime_persists_per_conversation_scan_cursors_only_after_upload(tmp_path: Path) -> None:
    runtime, transport, _, spool = make_runtime(tmp_path)
    transport.inject_inbound(inbound(sequence="0010"))
    transport.scanned = {"league@chatroom": 10, "contact-wxid": 200}

    assert runtime.receive_upload_once() == 1
    assert spool.scan_cursors() == {"league@chatroom": 10, "contact-wxid": 200}


def test_member_upload_retries_independently_and_drops_disabled_groups(tmp_path):
    from efm_wechat_bridge.models import ObservedMember
    api = FakeApi()
    attempts = []
    def upload(items):
        attempts.append(items)
        if len(attempts) == 1:
            raise OSError("offline")
    api.upload_observed_members = upload
    spool = BridgeSpool(tmp_path / "members.sqlite")
    runtime = BridgeRuntime(settings=settings(tmp_path), spool=spool, api=api, transport=FakeWechatTransport())
    member = ObservedMember(wechat_group_id="league@chatroom", wechat_contact_id="wxid_a", display_name=None, observed_at=datetime.now(UTC))
    spool.upsert_observed_members([member, member.model_copy(update={"wechat_group_id": "disabled@chatroom"})])
    assert runtime.heartbeat_once()
    assert runtime.upload_members_once() == 0
    assert len(spool.pending_observed_members()) == 1
    runtime._member_retry_at = 0
    assert runtime.upload_members_once() == 1
    assert spool.pending_observed_members() == []


def test_live_account_identity_reaches_heartbeat_and_unknown_identity_fails_closed(tmp_path):
    from types import SimpleNamespace
    from efm_wechat_bridge.transport import LiveWechatTransport
    from efm_wechat_bridge.wechatauto_receiver import WechatautoReceiver

    class Database:
        username = "wxid_robot_a"
        def get_self_info(self):
            return {"username": self.username, "nick_name": "same nickname"}
        def get_sessions(self, limit=500):
            return []
        def get_groups(self):
            return []
    class Sender:
        def configure_authorized_groups(self, groups):
            pass
    database = Database()
    receiver = WechatautoReceiver(database=database, enabled_group_ids=set(), robot_user_id="__resolved_by_sender_id__")
    transport = LiveWechatTransport(receiver=receiver, sender=Sender(), session_guard=SimpleNamespace(check=lambda **kwargs: SimpleNamespace(ready=True)))
    runtime, _, api, _ = make_runtime(tmp_path, transport=transport)
    assert runtime.doctor().passed
    assert api.heartbeats[-1]["wechatAccountId"] == "wxid_robot_a"
    database.username = "wxid_robot_b"
    assert runtime.heartbeat_once()
    assert api.heartbeats[-1]["wechatAccountId"] == "wxid_robot_b"
    api.heartbeat_error = BridgeApiError("ROBOT_ACCOUNT_CHANGED", terminal=True)
    database.username = "wxid_robot_c"
    assert not runtime.heartbeat_once()
    assert runtime.receive_upload_once() == 0
    assert api.uploads == []
    assert runtime.send_once() == 0
    database.username = ""
    assert runtime.receive_upload_once() == 0
    assert runtime.upload_members_once() == 0
    assert not runtime.doctor().passed
    assert not transport.health().ready


def test_heartbeat_restores_private_reply_allowlist_after_restart(tmp_path: Path) -> None:
    class PrivateApi(FakeApi):
        def heartbeat(self, payload):
            return {**super().heartbeat(payload), "privateReplyContactIds": ["wxid_admin"]}
    class PrivateTransport(FakeWechatTransport):
        def configure_private_reply_contacts(self, contacts):
            self.private_contacts = contacts
    transport = PrivateTransport()
    runtime, _, _, _ = make_runtime(tmp_path, transport=transport, api=PrivateApi())
    assert runtime.doctor().passed
    assert transport.private_contacts == ["wxid_admin"]


def test_upload_wakes_windows_sender_during_idle_poll_and_shutdown(tmp_path):
    first_claim = threading.Event()
    acked = threading.Event()

    class WakeApi(FakeApi):
        def claim_outbox(self, *, limit):
            tasks = super().claim_outbox(limit=limit)
            first_claim.set()
            return tasks

        def upload_messages(self, events):
            self.claimed = [outgoing()]
            return super().upload_messages(events)

        def ack_outbox(self, message_id, ack):
            super().ack_outbox(message_id, ack)
            acked.set()

    runtime, transport, api, _ = make_runtime(tmp_path, api=WakeApi(), enable_send=True)
    transport.inject_send_result(SendResult(status=SendStatus.SENT, readback_message_id="reply"))
    assert runtime.doctor().passed
    worker = threading.Thread(target=runtime._supervise, args=("send", runtime.send_once, 30), daemon=True)
    worker.start()
    try:
        assert first_claim.wait(2)
        transport.inject_inbound(inbound())
        assert runtime.receive_upload_once() == 1
        assert acked.wait(2)
        assert api.claims == 2
        assert len(transport.sent_tasks) == 1
    finally:
        runtime.request_stop()
        worker.join(2)
    assert not worker.is_alive()


def test_only_accepted_messages_in_live_mode_wake_sender(tmp_path):
    for status, enabled in [("IGNORED", True), ("DUPLICATE", True), ("ACCEPTED", False)]:
        runtime, transport, api, _ = make_runtime(tmp_path / status, enable_send=enabled)
        stream = io.StringIO()
        runtime.logger = StructuredLogger(stream=stream)
        api.upload_messages = lambda events: [{"messageId": events[0].message_id, "status": status}]
        transport.inject_inbound(inbound())
        assert runtime.receive_upload_once() == 1
        assert not runtime._send_wakeup.is_set()
        record = json.loads(stream.getvalue().splitlines()[-1])
        assert record["event"] == "inbound_uploaded"
        assert record["receive_ms"] >= 0 and record["upload_ms"] >= 0
        assert inbound().text not in stream.getvalue()
