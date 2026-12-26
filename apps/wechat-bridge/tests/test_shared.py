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
