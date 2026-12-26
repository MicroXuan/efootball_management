from __future__ import annotations

import json
import threading
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest

from efm_wechat_bridge import cli
from efm_wechat_bridge.agent_events import AgentEvents
from efm_wechat_bridge.agent_wechat import AgentWechatTransport
from efm_wechat_bridge.api_client import EfmBridgeClient
from efm_wechat_bridge.config import AgentSettings, BridgeSettings
from efm_wechat_bridge.models import OutboxTask
from efm_wechat_bridge.runtime import BridgeRuntime
from efm_wechat_bridge.spool import BridgeSpool
from efm_wechat_bridge.transport import SendStatus

GROUP = "league@chatroom"
BRIDGE = "a" * 40
TOKEN = "wxk_" + "b" * 32
BID = "99999999999999999"
CONFIG = """
[bridge]
transport = "agent_wechat"
api_url = "http://127.0.0.1:3000"
device_id = "11111111-1111-4111-8111-111111111111"
state_dir = "state"
send_enabled = true
[agent_wechat]
account_id = "local"
own_username = "robot"
group_ids = ["league@chatroom"]
private_ids = ["admin"]
bid_order = "event_cursor"
"""


@pytest.fixture
def config(tmp_path, monkeypatch):
    monkeypatch.setenv("EFM_AGENT_WECHAT_TOKEN", TOKEN)
    monkeypatch.setenv("EFM_AGENT_BRIDGE_TOKEN", BRIDGE)
    path = tmp_path / "agent.toml"
    path.write_text(CONFIG)
    return path


class Stream(httpx.SyncByteStream):
    def __init__(self, events):
        self.stop = threading.Event()
        self.events = events

    def __iter__(self):
        yield b": connected\n\n"
        yield "".join(f"id: {e['cursor']}\ndata: {json.dumps(e)}\n\n" for e in self.events).encode()
        self.stop.wait(5)

    def close(self):
        self.stop.set()


class Daemon:
    def __init__(self):
        self.events = []
        self.messages = {}
        self.requests = []
        self.user = "robot"
        self.scopes = ["read"]
        self.member = True
        self.state = "accepted"
        self.timeout = False
        self.stream = None
        self.head = 10
        self.details_missing = False

    def add(self, text="120", thread=GROUP, sender="member", origin="live", server_id=BID, age=0):
        idx = str(11 + len(self.events))
        self.events.append(
            {
                "cursor": idx,
                "kind": "message.committed",
                "data": {"messageId": idx, "direction": "incoming", "threadId": thread, "origin": origin},
            }
        )
        self.messages[idx] = {
            "id": idx,
            "serverId": server_id,
            "threadId": thread,
            "accountId": "local",
            "direction": "incoming",
            "senderId": sender,
            "body": text,
            "type": 1,
            "createdAt": (datetime.now(UTC) - timedelta(seconds=age)).isoformat(),
        }
        return self.messages[idx]

    def __call__(self, req):
        assert req.url.host == "127.0.0.1" and req.url.port == 6174
        assert req.headers["Authorization"] == "Bearer " + TOKEN
        self.requests.append(req)
        path = req.url.path
        if path == "/v1/status":
            return httpx.Response(
                200,
                json={
                    "serverId": "instance",
                    "state": "ready",
                    "version": {"apiVersion": 1, "product": "agent-wechat", "version": "4.15.0"},
                    "auth": {"accounts": ["local"], "kind": "scoped", "scopes": self.scopes},
                },
            )
        assert path.startswith("/v1/accounts/local")
        route = path.removeprefix("/v1/accounts/local")
        if route == "":
            return httpx.Response(
                200,
                json={
                    "authenticated": True,
                    "connection": "online",
                    "id": "local",
                    "ownUsername": self.user,
                    "incomingTransport": "native_push",
                },
            )
        if route == "/groups/" + GROUP:
            return httpx.Response(200, json={"id": GROUP, "isInGroup": self.member, "name": "联赛群"})
        if route == f"/groups/{GROUP}/members/member":
            return httpx.Response(
                200, json={"groupId": GROUP, "member": {"username": "member", "roomDisplayName": "球员"}}
            )
        if route == "/events":
            return httpx.Response(200, json={"items": self.events, "nextCursor": str(self.head)})
        if route == "/events/stream":
            after = int(req.url.params["after"])
            self.stream = Stream([e for e in self.events if int(e["cursor"]) > after])
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=self.stream)
        if route.startswith("/messages/"):
            if self.details_missing:
                return httpx.Response(404)
            return httpx.Response(200, json=self.messages[route.split("/")[-1]])
        if route in ("/sends", "/sends/by-idempotency-key"):
            if route == "/sends":
                assert req.method == "POST"
                if self.timeout:
                    raise httpx.ReadTimeout("unconfirmed")
            else:
                assert req.method == "GET"
            return httpx.Response(
                202 if req.method == "POST" else 200,
                json={
                    "state": self.state,
                    "accountId": "local",
                    "destination": GROUP,
                    "serverId": "confirmed",
                    "localMessageId": "local-id",
                },
            )
        raise AssertionError(route)


@pytest.fixture
def pilot(config):
    hub = Daemon()
    settings = BridgeSettings.from_toml(config)
    assert settings.agent_wechat
    adapter = AgentWechatTransport(settings.agent_wechat, transport=httpx.MockTransport(hub))
    spool = BridgeSpool(settings.state_dir / "test.sqlite3")
    adapter.initialize(spool)
    adapter.configure_authorized_groups({GROUP: "联赛群", "unknown@chatroom": "其他"})
    yield hub, adapter, spool, settings
    if hub.stream:
        hub.stream.close()
    adapter.close()


def test_config_pins_mode_and_separates_credentials(config):
    settings = BridgeSettings.from_toml(config)
    assert settings.transport == "agent_wechat" and settings.outbox_claim_limit == 1
    assert settings.bridge_token.get_secret_value() == BRIDGE
    with pytest.raises(ValueError):
        BridgeSettings.from_toml(config, environ={"EFM_WECHAT_BRIDGE_TOKEN": BRIDGE})
    with pytest.raises(ValueError):
        BridgeSettings.from_toml(
            config, environ={"EFM_WECHAT_BRIDGE_TOKEN": BRIDGE, "EFM_AGENT_BRIDGE_TOKEN": BRIDGE}
        )
    for value in ("../local", "local/account"):
        with pytest.raises(ValueError):
            AgentSettings(account_id=value, own_username="robot", group_ids=[GROUP])


def test_observe_has_no_efm_writes_or_sensitive_output(config, monkeypatch, capsys):
    hub = Daemon()
    hub.add()
    hub.add("报分 M1 2:0", "admin", "admin", server_id="two")
    monkeypatch.delenv("EFM_AGENT_BRIDGE_TOKEN")
    monkeypatch.setattr(cli, "build_runtime", lambda *a, **k: pytest.fail("EFM touched"))
    original = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **kw: original(**dict(kw, transport=httpx.MockTransport(hub)))
    )
    assert cli.main(["--config", str(config), "observe"]) == 0
    result = capsys.readouterr()
    assert json.loads(result.out) == {"events": 2, "groups": 1, "group": 1, "numeric": 1, "private": 1}
    assert not (config.parent / "state").exists()
    assert all(req.method == "GET" for req in hub.requests)
    assert not result.err


def test_wrong_account_and_owner_tokens_never_start(pilot):
    hub, adapter, _, _ = pilot
    hub.user = "other"
    assert not adapter.health().wechat_account_id
    hub.user = "robot"
    hub.scopes.append("send")
    assert adapter.health().error_code == "AGENT_TOKEN_SCOPE_INVALID"
    hub.scopes = ["read"]
    hub.member = None
    with pytest.raises(RuntimeError, match="MEMBERSHIP"):
        adapter.observed_groups()
    hub.member = False
    assert not adapter.observed_groups()


def test_filter_before_hydration_and_ignore_old_commands(pilot):
    hub, adapter, _, _ = pilot
    hub.add("普通聊天", "unknown@chatroom")
    hub.add("转会", "untrusted", "untrusted")
    hub.add("120")["direction"] = "outgoing"
    hub.add("暂停拍卖 A1", "admin", "admin", origin="catchup")
    hub.add("确认 ABCD", "admin", "admin", age=60)
    hub.add("赛程", sender="robot")
    hub.add("hello")
    hub.add("120")["type"] = 49
    hub.add("赛程")["recall"] = {"state": "recalled"}
    assert not adapter._decode(hub.events)
    paths = [req.url.path.split("/")[-1] for req in hub.requests if "/messages/" in req.url.path]
    assert not {"11", "12", "14"}.intersection(paths)
    assert [m.wechat_contact_id for m in adapter.observed_members()] == ["member"]
    hub.member = False
    hub.add("120")
    assert not adapter._decode(hub.events)


def test_bid_gate_is_explicit_and_tie_order_is_deterministic(pilot):
    hub, adapter, _, _ = pilot
    first = hub.add("120")
    hub.add("120", sender="member2", server_id="100")["createdAt"] = first["createdAt"]
    events = adapter._decode(hub.events)
    assert [e.sequence for e in events] == ["00000000000000000011", "00000000000000000012"]
    adapter.settings.bid_order = "disabled"
    assert adapter._decode(hub.events) == []
    hub.add("赛程", server_id="q")
    assert adapter._decode(hub.events)[0].text == "查询赛程"


def test_incomplete_text_does_not_block_the_next_bid_or_nickname_lookup(pilot):
    hub, adapter, _, _ = pilot
    for field in ("body", "createdAt", "senderId"):
        hub.add("120")[field] = None
    hub.add("130", server_id="next")
    assert [event.text for event in adapter._decode(hub.events)] == ["130"]
    assert adapter.counters["incomplete"] == 3
    assert adapter.enrich_members(adapter.observed_members())[0].display_name == "球员"


def test_private_reply_requires_local_permission_and_recent_contact(pilot):
    hub, adapter, _, _ = pilot
    task = OutboxTask(
        id=uuid4(),
        target_type="PRIVATE",
        target_id="admin",
        text="帮助",
        priority=1,
        scheduled_at=datetime.now(UTC),
    )
    assert not adapter._authorized(task)
    hub.add("帮助", "admin", "admin")
    assert adapter._decode(hub.events)[0].conversation_type == "PRIVATE"
    assert adapter._authorized(task)
    adapter._recent["admin"] = datetime.now(UTC) - timedelta(days=2)
    assert not adapter._authorized(task)
    adapter.configure_private_reply_contacts(["admin", "stranger"])
    assert adapter._authorized(task)
    assert not adapter._authorized(task.model_copy(update={"target_id": "stranger"}))


def test_stream_to_signed_efm_resumes_and_deduplicates(pilot):
    hub, adapter, spool, settings = pilot
    hub.add()
    hub.add()
    hub.add("阵容t1", "admin", "admin", server_id="second")
    calls = []

    def api(req):
        assert req.headers["Authorization"] == "Bridge " + BRIDGE
        assert req.headers["X-Bridge-Signature"]
        data = json.loads(req.content)
        calls.append(req.url.path)
        if req.url.path == "/v1/wechat-bot/bridge/agent-wechat/heartbeat":
            assert data["wechatAccountId"] == "robot" and data["wechatVersion"] == "agent-wechat/4.15.0"
            return httpx.Response(200, json={"enabledGroups": data["observedGroups"]})
        assert req.url.path == "/v1/wechat-bot/bridge/messages"
        messages = data["messages"]
        assert [m["text"] for m in messages] == ["120", "阵容 T1"]
        assert messages[0]["messageId"] == BID and messages[0]["sentAt"].endswith("Z")
        assert messages[1]["conversationId"] == messages[1]["senderId"] == "admin"
        return httpx.Response(
            200, json={"results": [{"messageId": m["messageId"], "status": "ACCEPTED"} for m in messages]}
        )

    runtime = BridgeRuntime(
        settings=settings,
        spool=spool,
        transport=adapter,
        api=EfmBridgeClient(settings, transport=httpx.MockTransport(api)),
    )
    assert runtime.doctor().passed
    hub.details_missing = True
    assert runtime.receive_upload_once() == 0
    assert spool.scan_cursors() == {"instance": 10}
    hub.details_missing = False
    assert runtime.receive_upload_once() == 2
    assert spool.scan_cursors() == {"instance": 13}
    assert runtime.receive_upload_once() == 0
    assert len(calls) == 2
    hub.head = 13
    adapter.initialize(spool)
    assert hub.requests[-1].url.params["after"] == "13"
    hub.head = 0
    with pytest.raises(RuntimeError, match="ROLLBACK"):
        adapter.initialize(spool)


@pytest.mark.parametrize("status", [410, 200])
def test_sse_cursor_gap_stops_without_skipping(pilot, status):
    _, adapter, spool, _ = pilot

    def expire(req):
        return httpx.Response(
            status,
            headers={"Content-Type": "text/event-stream"},
            text='event: error\ndata: {"error":{"code":"event_cursor_expired"}}\n\n',
        )

    adapter.stream = AgentEvents(
        httpx.Client(transport=httpx.MockTransport(expire)), "http://localhost/events"
    )
    with pytest.raises(RuntimeError, match="EXPIRED"):
        adapter.poll(json.dumps(spool.scan_cursors()))
    assert not adapter.health().ready and spool.scan_cursors() == {"instance": 10}


@pytest.mark.parametrize(
    "case,expected",
    [
        ("ok", "SENT"),
        ("timeout", "SENT"),
        ("restart", "SENT"),
        ("mismatch", "AMBIGUOUS"),
        ("needs_review", "AMBIGUOUS"),
        ("renamed", "FAILED"),
        ("refused", "FAILED"),
    ],
)
def test_agent_send_verifies_message_and_recovers_by_key(pilot, case, expected):
    hub, _, spool, settings = pilot
    hub.scopes.append("send")
    adapter = AgentWechatTransport(
        settings.agent_wechat, enable_send=True, transport=httpx.MockTransport(hub)
    )
    adapter.initialize(spool)
    adapter.stream.connected.set()
    adapter.configure_authorized_groups({GROUP: "旧群名" if case == "renamed" else "联赛群"})
    task = OutboxTask(
        id=uuid4(),
        target_type="GROUP",
        target_id=GROUP,
        text="出价有效",
        priority=500,
        scheduled_at=datetime.now(UTC),
    )
    hub.messages["local-id"] = {
        "id": "local-id",
        "accountId": "local",
        "direction": "outgoing",
        "threadId": GROUP,
        "serverId": "confirmed",
        "body": "错误正文" if case == "mismatch" else task.text,
        "type": 1,
    }
    hub.timeout = case == "timeout"
    hub.state = {"needs_review": "needs_review", "refused": "failed"}.get(case, "accepted")
    if case == "restart":
        from unittest.mock import Mock

        api = Mock()
        api.heartbeat.return_value = {"enabledGroups": [{"wechatGroupId": GROUP, "displayName": "联赛群"}]}
        api.claim_outbox.return_value = [task]
        runtime = BridgeRuntime(settings=settings, spool=spool, api=api, transport=adapter, enable_send=True)
        assert runtime.doctor().passed
        spool.remember_outbox(task)
        spool.mark_outbox_in_flight(task.id)
        assert runtime.send_once() == 1
        assert api.ack_outbox.call_args.args[1].readback_message_id == "confirmed"
    else:
        result = adapter.send(task)
        assert result.status == SendStatus(expected)
    sends = [req for req in hub.requests if req.method == "POST"]
    assert len(sends) == int(case not in ("restart", "renamed"))
    if sends:
        assert sends[0].headers["Idempotency-Key"] == str(task.id)
    if case in ("timeout", "restart"):
        assert hub.requests[-2].url.params["key"] == str(task.id)
    adapter.close()


def test_recheck_spooled_command_after_outage_or_permission_change(pilot):
    hub, adapter, _, _ = pilot
    hub.add("120")
    hub.add("暂停拍卖 A1", "admin", "admin", server_id="second")
    group, private = adapter._decode(hub.events)
    assert adapter.filter_pending([group, private]) == [group, private]
    private = private.model_copy(update={"sent_at": datetime.now(UTC) - timedelta(minutes=5)})
    adapter.configure_authorized_groups({})
    assert adapter.filter_pending([group, private]) == []
