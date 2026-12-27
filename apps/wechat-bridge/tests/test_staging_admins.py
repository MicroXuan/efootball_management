import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest

from efm_wechat_bridge.agent_wechat import AgentWechatTransport
from efm_wechat_bridge.api_client import EfmBridgeClient
from efm_wechat_bridge.spool import BridgeSpool
from efm_wechat_bridge.config import AgentSettings
from efm_wechat_bridge.models import OutboxTask
from efm_wechat_bridge.runtime import BridgeRuntime
from efm_wechat_bridge.shared import SharedConfig
from efm_wechat_bridge.private_admins import APPLICATION_REPLY, PrivateAdmins
from test_agent_wechat import Daemon, GROUP, TOKEN
from test_shared import ENV, config


def setup_route(monkeypatch, route="staging", *, dual=False, silent=True):
    monkeypatch.setenv("EFM_AGENT_WECHAT_TOKEN", TOKEN)
    hub = Daemon()
    clock = [1]
    adapter = AgentWechatTransport(
        AgentSettings(account_id="local", own_username="robot", group_ids=[GROUP],
                      private_ids=["dust"], private_route=route, bid_order="event_cursor"),
        transport=httpx.MockTransport(hub))
    if dual or route == "staging":
        adapter.private_admins = PrivateAdmins("robot", route=route,
                                              default_route="production" if dual else "staging", shared_requests=dual,
                                              clock=lambda: clock[0])
    runtime = SimpleNamespace(transport=adapter, logger=Mock())

    def sync(contacts):
        BridgeRuntime._apply_authorized_groups(runtime, {
            "enabledGroups": [{"wechatGroupId": GROUP, "displayName": "联赛群"}],
            "supportsSilentAdminRequest": silent,
            "privateAdminContacts": contacts, "privateReplyContactIds": ["new"],
        })

    sync([])
    return hub, adapter, sync, clock


def grant(offset=-10):
    return [{"wechatContactId": "new", "boundAt": (datetime.now(UTC) + timedelta(seconds=offset)).isoformat()}]


def reply(text):
    return OutboxTask(id=uuid4(), target_type="PRIVATE", target_id="new", text=text,
                      priority=0, scheduled_at=datetime.now(UTC))


def test_requests_are_exact_throttled_and_never_change_bid_order(monkeypatch):
    hub, adapter, sync, clock = setup_route(monkeypatch)
    for i, text in enumerate(("你好", "正式 帮助", "绑定 123456", "报分 M1 1:0", "体验 帮助我", "体验 帮助", "帮助")):
        hub.add(text, "new", "new", server_id=str(10 + i))
    hub.add("120", server_id="21")
    hub.add("帮助", "other", "wrong", server_id="22")
    hub.add("121", server_id="23")
    hub.add("体验 帮助", "dust", "dust", server_id="24")
    events = adapter.filter_pending(adapter._decode(hub.events))
    assert [(x.message_id, x.text) for x in events] == [
        ("15", "帮助"), ("21", "120"), ("23", "121"), ("24", "帮助")]
    assert "new" not in adapter._recent
    assert adapter._authorized(reply(APPLICATION_REPLY))
    assert not adapter._authorized(reply("授权菜单"))
    assert adapter._reply_text(reply(APPLICATION_REPLY)).startswith("🟠【体验】")
    clock[0] += 91
    assert not adapter._authorized(reply(APPLICATION_REPLY))
    sync([])
    hub.add("帮助", "new", "new", server_id="25")
    assert adapter._decode(hub.events[-1:])[0].text == "帮助"


@pytest.mark.parametrize("new_grants", [None, [], "rebound", [{"wechatContactId": "new"}], "expired"])
def test_recheck_pending_and_outgoing_after_sync(monkeypatch, new_grants):
    hub, adapter, sync, clock = setup_route(monkeypatch)
    sync(grant())
    for i, text in enumerate(("当前设置", "体验 拍卖列表", "正式 帮助", "绑定 123456", "切换正式环境", "闲聊")):
        hub.add(text, "new", "new", server_id=str(10 + i))
    events = adapter._decode(hub.events)
    assert [x.text for x in adapter.filter_pending(events)] == ["当前设置", "拍卖列表"]
    assert adapter._authorized(reply("授权菜单"))
    if new_grants == "expired":
        clock[0] += 16
    else:
        sync(grant(1) if new_grants == "rebound" else new_grants)
    assert not adapter.filter_pending(events)
    assert not adapter._authorized(reply("授权菜单"))
    assert not adapter._decode(hub.events)


def test_production_ignores_new_private_threads_even_with_snapshot(monkeypatch):
    hub, adapter, sync, _ = setup_route(monkeypatch, "production")
    sync(grant())
    hub.add("帮助", "new", "new")
    assert not adapter._decode(hub.events)
    assert not hub.requests
    assert not adapter._authorized(reply(APPLICATION_REPLY))
    hub.add("当前设置", "dust", "dust")
    assert adapter._decode(hub.events)[0].text == "当前设置"


def test_requires_opt_in_and_no_conflicting_production_contacts(config):
    assert not SharedConfig.model_validate(config).staging_admin_requests
    config["staging_admin_requests"] = True
    config["production"]["private_ids"] = ["other"]
    with pytest.raises(ValueError, match="STAGING_ADMIN_ROUTING_CONFLICT"):
        SharedConfig.model_validate(config).settings(ENV)


def test_slow_unapproved_lookups_do_not_block_rest_of_bid_batch(monkeypatch):
    hub, adapter, _, _ = setup_route(monkeypatch)
    hub.add("帮助", "unknown", "unknown")
    hub.add("帮助", "another", "another")
    hub.add("120")
    original = adapter._get
    ticks = iter([0, 0.26])
    monkeypatch.setattr("efm_wechat_bridge.agent_wechat.time", SimpleNamespace(monotonic=lambda: next(ticks)))

    def slow(path, **params):
        if path == "messages/11":
            raise httpx.ReadTimeout("slow")
        assert path != "messages/12"
        return original(path, **params)

    monkeypatch.setattr(adapter, "_get", slow)
    assert [e.text for e in adapter._decode(hub.events)] == ["120"]
    assert adapter.counters["private_discarded"] == 2


def test_application_then_authorization_and_unbind_with_send_readback(monkeypatch):
    hub, adapter, sync, _ = setup_route(monkeypatch)
    hub.add("帮助", "new", "new", server_id="31")
    assert adapter.filter_pending(adapter._decode(hub.events))[0].text == "帮助"
    adapter.enable_send = True
    monkeypatch.setattr(adapter, "health", lambda: SimpleNamespace(sender_available=True))
    sent = []

    def submit(path, *, headers, json):
        assert json["threadId"] == "new"
        sent.append(json["text"])
        hub.messages["out"] = dict(id="out", serverId="32", accountId="local", threadId="new",
                                   direction="outgoing", type=1, body=json["text"])
        return httpx.Response(202, request=httpx.Request("POST", path), json=dict(
            state="accepted", accountId="local", destination="new", serverId="32", localMessageId="out"))

    monkeypatch.setattr(adapter.client, "post", submit)
    assert adapter.send(reply(APPLICATION_REPLY)).readback_message_id == "32"
    sync(grant())
    hub.add("当前设置", "new", "new", server_id="33")
    assert adapter.filter_pending(adapter._decode(hub.events[-1:]))[0].text == "当前设置"
    assert adapter.send(reply("设置")).readback_message_id == "32"
    sync([])
    assert adapter.send(reply("设置")).error_code == "AGENT_SEND_BLOCKED"
    assert sent == ["🟠【体验】\n" + APPLICATION_REPLY, "🟠【体验】\n设置"]


def test_dual_opt_in_routes_guarded_by_config(config):
    cfg = SharedConfig.model_validate(config)
    assert cfg.admin_default("production") is None
    config.update(staging_admin_requests=True)
    assert SharedConfig.model_validate(config).admin_default("staging") == "staging"
    config.update(production_admin_requests=True, shared_admin_ids=["dust"], switching_admin_ids=["dust"])
    cfg = SharedConfig.model_validate(config)
    assert all(cfg.admin_default(r) == "production" for r in cfg.settings(ENV))
    config["production"]["enabled"] = False
    config["switching_admin_ids"] = []
    with pytest.raises(ValueError, match="PRODUCTION_ADMIN_ROUTING_CONFLICT"):
        SharedConfig.model_validate(config).settings(ENV)


@pytest.mark.parametrize("body,route", [("帮助","production"), ("正式 帮助","production"), ("体验 帮助","staging")])
def test_only_bare_help_registers_twice_but_one_route_acknowledges(monkeypatch, body, route):
    for name in ("production", "staging"):
        hub, adapter, _, _ = setup_route(monkeypatch, name, dual=True)
        for i, text in enumerate((body, "正式 体验 帮助", "体验 正式 帮助", "当前设置", "绑定 123456", "普通消息")):
            hub.add(text, "new", "new", server_id=str(i+100))
        events = adapter.filter_pending(adapter._decode(hub.events))
        expected = [("100", "帮助", "TEXT")] if name == route else []
        if body == "帮助" and name == "staging":
            expected = [("100", "帮助", "ADMIN_REQUEST")]
        assert [(e.message_id, e.text, e.message_type) for e in events] == expected
        assert adapter._authorized(reply(APPLICATION_REPLY)) == (name == route)
        assert not adapter._authorized(reply("菜单"))
        assert adapter._reply_text(reply(APPLICATION_REPLY)).startswith(
            "🟢【正式】" if name == "production" else "🟠【体验】")


@pytest.mark.parametrize("prod,trial", [(False, True), (True, False), (True, True)])
def test_grants_cannot_cross_routes_and_bids_survive_revocation(monkeypatch, prod, trial):
    for name, approved in (("production", prod), ("staging", trial)):
        hub, adapter, sync, _ = setup_route(monkeypatch, name, dual=True)
        sync(grant() if approved else [])
        for i, text in enumerate(("当前设置", "体验 报分 M1 2:1", "正式 暂停拍卖 A1", "体验 正式 当前设置",
                                  "正式 体验 暂停拍卖 A1", "切换体验环境", "体验 确认 123456abcdef")):
            hub.add(text, "new", "new", server_id=str(i+100))
        hub.add("120", server_id="201")
        hub.add("121", server_id="202")
        items = adapter._decode(hub.events)
        expected = ["100", "102"] if name == "production" else ["101","106"]
        assert [x.message_id for x in adapter.filter_pending(items)] == (expected if approved else []) + ["201","202"]
        assert adapter._authorized(reply("设置")) == approved
        prefix = "体验" if name == "staging" else "正式"
        assert adapter._reply_text(reply("确认 123456abcdef")).endswith(f"\n{prefix} 确认 123456abcdef")
        sync([])
        assert [x.text for x in adapter.filter_pending(items)] == ["120", "121"]
        assert not adapter._authorized(reply("设置"))


def test_silent_help_does_not_authorize_replies_or_swallow_explicit_requests(monkeypatch):
    hub, adapter, sync, _ = setup_route(monkeypatch, dual=True)
    hub.add("帮助", "new", "new", server_id="31")
    hub.add("帮助", "new", "new", server_id="32")
    first = adapter._decode(hub.events)
    assert [e.message_id for e in first] == ["31"]
    assert adapter.filter_pending(first) == first
    assert "new" not in adapter._recent
    assert not adapter._authorized(reply(APPLICATION_REPLY))
    hub.add("体验 帮助", "new", "new", server_id="33")
    explicit = adapter._decode(hub.events[-1:])
    assert [e.message_type for e in explicit] == ["TEXT"]
    assert adapter._authorized(reply(APPLICATION_REPLY))
    sync(None)
    assert not adapter.filter_pending(first)


def test_old_server_never_receives_second_text_help(monkeypatch):
    hub, adapter, _, _ = setup_route(monkeypatch, dual=True, silent=False)
    hub.add("帮助", "new", "new", server_id="31")
    hub.add("体验 帮助", "new", "new", server_id="32")
    assert [(e.message_id, e.message_type) for e in adapter._decode(hub.events)] == [("32", "TEXT")]


def test_already_granted_contact_never_gets_two_help_menus(monkeypatch):
    for name in ("production", "staging"):
        hub, adapter, sync, _ = setup_route(monkeypatch, name, dual=True)
        sync(grant())
        hub.add("帮助", "new", "new", server_id="51")
        hub.add("体验 帮助", "new", "new", server_id="52")
        result = adapter.filter_pending(adapter._decode(hub.events))
        assert [(e.message_id, e.message_type) for e in result] == (
            [("51", "TEXT")] if name == "production" else [("52", "TEXT")])


def test_shared_contact_keeps_current_environment_as_only_responder(monkeypatch, tmp_path):
    from efm_wechat_bridge.private_sessions import PrivateSessions
    sessions = PrivateSessions(tmp_path / "switch.db", frozenset({"dust"}))
    sessions.decide("dust", "switch", 1, "切换体验环境")
    for name in ("production", "staging"):
        hub, adapter, _, _ = setup_route(monkeypatch, name, dual=True)
        adapter.sessions = sessions
        hub.add("帮助", "dust", "dust", server_id="61")
        events = adapter.filter_pending(adapter._decode(hub.events))
        assert [e.message_type for e in events] == (["TEXT"] if name == "staging" else ["ADMIN_REQUEST"])


def test_silent_request_survives_spool_and_wire_without_becoming_plain_text(monkeypatch, tmp_path, config):
    hub, adapter, sync, _ = setup_route(monkeypatch, dual=True)
    hub.add("帮助", "new", "new", server_id="701")
    hub.add("帮助", "dust", "dust", server_id="702")
    hub.add("帮助", GROUP, "new", server_id="703")
    spool = BridgeSpool(tmp_path / "silent.db")
    for event in adapter._decode(hub.events):
        spool.append_inbound(event, sort_key=event.sequence)
    pending = spool.pending_inbound(limit=10)
    delivered = adapter.filter_pending(pending)
    assert len(delivered) == 3
    sent = []

    def receive(req):
        sent.extend(json.loads(req.content)["messages"])
        return httpx.Response(200, json={"results": []})

    settings = SharedConfig.model_validate(config).settings(ENV)["staging"]
    with EfmBridgeClient(settings, transport=httpx.MockTransport(receive)) as api:
        api.upload_messages(delivered)
    assert [(m["messageId"], m["messageType"]) for m in sent] == [
        ("701", "ADMIN_REQUEST"), ("702", "ADMIN_REQUEST"), ("703", "TEXT")]
    sync(grant())
    assert [e.message_id for e in adapter.filter_pending(pending)] == ["702", "703"]
    assert not adapter._authorized(reply("授权菜单"))
