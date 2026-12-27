import json
import threading
import tomllib
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

from efm_wechat_bridge import cli, shared
from efm_wechat_bridge.agent_wechat import AgentWechatTransport
from efm_wechat_bridge.api_client import EfmBridgeClient
from efm_wechat_bridge.models import OutboxTask
from test_agent_wechat import BRIDGE, GROUP, TOKEN, Daemon

TEMPLATE = Path(__file__).parents[1] / "deploy/agent-wechat/shared.example.toml"
SECOND = "other@chatroom"
ENV = {
    "EFM_AGENT_WECHAT_TOKEN": TOKEN,
    "EFM_AGENT_STAGING_BRIDGE_TOKEN": BRIDGE,
    "EFM_AGENT_PRODUCTION_BRIDGE_TOKEN": "z" * 40,
}


@pytest.fixture
def config(tmp_path):
    data = tomllib.loads(TEMPLATE.read_text())
    data.update(account_id="local", own_username="robot", state_dir=tmp_path)
    for name, group in (("staging", GROUP), ("production", SECOND)):
        data[name].update(enabled=True, group_ids=[group], device_id=str(uuid4()), bid_order="event_cursor")
    return data


def test_offline_standby(capsys):
    assert shared.main([str(TEMPLATE), "check"]) == 0
    assert json.loads(capsys.readouterr().out) == {"enabled": [], "standby": True}
    assert shared.main([str(TEMPLATE), "run"]) == 2


@pytest.mark.parametrize("field", ["group_ids", "private_ids", "device_id", "api_url"])
def test_prevent_overlap_even_when_one_disabled(config, field):
    if field == "private_ids":
        config["staging"][field] = ["admin"]
    config["production"][field] = config["staging"][field]
    config["production"]["enabled"] = False
    with pytest.raises(ValueError):
        shared.SharedConfig.model_validate(config).settings(ENV)


def test_swapped_apis_and_shared_secrets_rejected(config):
    a, b = config["staging"], config["production"]
    settings = shared.SharedConfig.model_validate(config)
    for token in (BRIDGE, TOKEN, ""):
        with pytest.raises(ValueError, match="INDEPENDENT"):
            settings.settings(dict(ENV, EFM_AGENT_PRODUCTION_BRIDGE_TOKEN=token))
    a["api_url"], b["api_url"] = b["api_url"], a["api_url"]
    with pytest.raises(ValueError, match="DESTINATION"):
        shared.SharedConfig.model_validate(config).settings(ENV)


def test_staging_needs_no_production_credentials(config):
    config["production"].update(enabled=False, device_id="", group_ids=[])
    routes = shared.SharedConfig.model_validate(config).settings({
        "EFM_AGENT_WECHAT_TOKEN": TOKEN, "EFM_AGENT_STAGING_BRIDGE_TOKEN": BRIDGE,
    })
    assert list(routes) == ["staging"]


def test_same_login_and_same_group_title_isolate_bids_members_and_replies(config, monkeypatch):
    hub = Daemon()
    hub.scopes.append("send")
    hub.add("120")
    hub.add("230", SECOND, server_id="222")
    hub.add("300", "outside@chatroom", server_id="333")
    monkeypatch.setenv("EFM_AGENT_WECHAT_TOKEN", TOKEN)
    routes = shared.SharedConfig.model_validate(config).settings(ENV)
    posted, uploads, members, streams = [], [], [], []

    def daemon(req):
        path = req.url.path
        if path.endswith("/groups/" + SECOND):
            return httpx.Response(200, json={"id": SECOND, "isInGroup": True, "name": "联赛群"})
        if path.endswith(f"/groups/{SECOND}/members/member"):
            return httpx.Response(200, json={"groupId": SECOND, "member": {"username": "member"}})
        if path.endswith("/sends"):
            data = json.loads(req.content)
            target = data["threadId"]
            posted.append((target, req.headers["Idempotency-Key"]))
            hub.messages["local-id"] = {
                "id": "local-id", "accountId": "local", "direction": "outgoing", "threadId": target,
                "serverId": "confirmed", "body": data["text"], "type": 1,
            }
            return httpx.Response(202, json=dict(hub(req).json(), destination=target))
        response = hub(req)
        if path.endswith("/events/stream"):
            streams.append(hub.stream)
        return response

    def api(req):
        name, = [name for name, route in routes.items() if route.api_url.host == req.url.host]
        assert req.headers["Authorization"] == "Bridge " + ENV[f"EFM_AGENT_{name.upper()}_BRIDGE_TOKEN"]
        data = json.loads(req.content)
        if req.url.path.endswith("/agent-wechat/heartbeat"):
            assert [g["wechatGroupId"] for g in data["observedGroups"]] == config[name]["group_ids"]
            # Even a server returning both groups cannot expand the local allowlist.
            return httpx.Response(200, json={"enabledGroups": [
                {"wechatGroupId": g, "displayName": "联赛群"} for g in (GROUP, SECOND)
            ]})
        if req.url.path.endswith("/observed-members"):
            members.extend((name, m["wechatGroupId"]) for m in data["items"])
            return httpx.Response(200, json={"processed": len(data["items"])})
        msg, = data["messages"]
        uploads.append((name, msg["conversationId"], msg["text"]))
        return httpx.Response(200, json={"results": [{"messageId": msg["messageId"], "status": "ACCEPTED"}]})

    monkeypatch.setattr(cli, "AgentWechatTransport", lambda *a, **kw: AgentWechatTransport(
        *a, transport=httpx.MockTransport(daemon), **kw))
    monkeypatch.setattr(cli, "EfmBridgeClient", lambda s: EfmBridgeClient(s, transport=httpx.MockTransport(api)))
    lock = threading.Lock()
    runtimes = {}
    task = OutboxTask(id=uuid4(), target_type="GROUP", target_id=GROUP, text="出价有效",
                      priority=500, scheduled_at=datetime.now(UTC))
    try:
        for name, settings in routes.items():
            runtimes[name] = cli.build_agent_runtime(settings, enable_send=True, send_lock=lock, route=name)
        for name, group, other in (("staging", GROUP, SECOND), ("production", SECOND, GROUP)):
            runtime = runtimes[name]
            assert runtime.doctor().passed
            assert runtime.receive_upload_once() == 1
            assert runtime.upload_members_once() == 1
            assert runtime.transport.send(task.model_copy(update={"target_id": other})).error_code == "AGENT_SEND_BLOCKED"
            assert runtime.transport.send(task.model_copy(update={"target_id": group})).status.value == "SENT"
        assert uploads == [("staging", GROUP, "120"), ("production", SECOND, "230")]
        assert members == [("staging", GROUP), ("production", SECOND)]
        assert [target for target, _ in posted] == [GROUP, SECOND]
        assert posted[0][1] != posted[1][1]
    finally:
        for stream in streams:
            stream.close()
        for runtime in runtimes.values():
            runtime.transport.close()
            runtime.api.close()


def test_shared_admins_are_explicit_and_never_mixed_with_individual_routes(config):
    config["shared_admin_ids"] = ["admin"]
    config["production"]["private_ids"] = ["anyone"]
    with pytest.raises(ValueError, match="MIXED_PRIVATE_ROUTING"):
        shared.SharedConfig.model_validate(config).settings(ENV)
    config["production"]["private_ids"] = []
    for invalid in ["robot", GROUP, "bad id", ""]:
        config["shared_admin_ids"] = [invalid]
        with pytest.raises(ValueError):
            shared.SharedConfig.model_validate(config).settings(ENV)


def test_admin_private_commands_and_readback_are_environment_specific(config, monkeypatch):
    monkeypatch.setenv("EFM_AGENT_WECHAT_TOKEN", TOKEN)
    config["shared_admin_ids"] = ["admin"]
    hub = Daemon()
    hub.scopes.append("send")
    for i, value in enumerate(["帮助", "体验 帮助", "体验：赛程2", "正式 拍卖列表", "体验暂停拍卖 A1",
                               "体验 确认 ABCDEF123456", "取消 ABCDEF123456", "体验 正式 暂停拍卖 A1",
                               "转会 p1 t1 t2 50 原因：体验", "体验 报分 m1 2:0", "体验", "120"]):
        hub.add(value, "admin", "admin", server_id=str(500+i))
    hub.add("帮助", "other", "other")
    hub.add("体验 帮助", "other", "other")
    hub.add("体验 帮助", GROUP, "admin")
    hub.add("帮助", "admin", "admin", age=60)
    sent = []

    def daemon(req):
        if req.url.path.endswith("/sends"):
            payload = json.loads(req.content)
            sent.append(payload["text"])
            hub.messages["local-id"] = {
                "id": "local-id", "accountId": "local", "direction": "outgoing", "threadId": "admin",
                "serverId": "confirmed", "body": payload["text"], "type": 1,
            }
        if "/sends" in req.url.path:
            return httpx.Response(200, json=dict(hub(req).json(), destination="admin"))
        return hub(req)

    task = OutboxTask(id=uuid4(), target_type="PRIVATE", target_id="admin", priority=1,
                      text="预览\n确认 ABCDEF123456\n放弃：取消 ABCDEF123456", scheduled_at=datetime.now(UTC))
    routed = {}
    for name, route in shared.SharedConfig.model_validate(config).settings(ENV).items():
        adapter = AgentWechatTransport(route.agent_wechat, enable_send=True, transport=httpx.MockTransport(daemon))
        try:
            events = adapter.filter_pending(adapter._decode(hub.events))
            routed[name] = [event.text for event in events]
            assert all(event.sender_id == "admin" and event.conversation_type == "PRIVATE" for event in events)
            assert not adapter._authorized(task.model_copy(update={"target_id": "other"}))
            assert adapter._reply_text(task.model_copy(update={"target_type": "GROUP"})) == task.text
            monkeypatch.setattr(adapter, "health", lambda: type("Health", (), {"sender_available": True})())
            assert adapter.send(task).status.value == "SENT"
            assert adapter.reconcile(task).status.value == "SENT"
            if name == "staging":
                assert sent[-1].startswith("【体验】")
                assert "体验 确认 ABCDEF123456\n放弃：体验 取消 ABCDEF123456" in sent[-1]
            else:
                assert sent[-1] == "【正式】\n" + task.text
        finally:
            adapter.close()
    assert routed["production"] == ["帮助", "拍卖列表", "取消 ABCDEF123456", "转会 P1 T1 T2 50 原因：体验"]
    assert routed["staging"] == ["帮助", "赛程2", "暂停拍卖 A1", "确认 ABCDEF123456", "报分 M1 2:0"]


def test_private_switching_requires_explicit_shared_admin_and_both_routes(config):
    config["switching_admin_ids"] = ["admin"]
    with pytest.raises(ValueError, match="INVALID_SWITCHING_ADMINS"):
        shared.SharedConfig.model_validate(config).settings(ENV)
    config["shared_admin_ids"] = ["admin"]
    assert len(shared.SharedConfig.model_validate(config).settings(ENV)) == 2
    config["production"]["enabled"] = False
    with pytest.raises(ValueError, match="INVALID_SWITCHING_ADMINS"):
        shared.SharedConfig.model_validate(config).settings(ENV)
