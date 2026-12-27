from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
import json
import sqlite3
from uuid import uuid4

import httpx
import pytest

from efm_wechat_bridge.agent_wechat import AgentWechatTransport
from efm_wechat_bridge.config import AgentSettings
from efm_wechat_bridge.models import OutboxTask
from efm_wechat_bridge.private_sessions import Decision, IDLE_SECONDS, PrivateSessions
from test_agent_wechat import Daemon, GROUP, TOKEN


@pytest.fixture
def session(tmp_path):
    clock = [100_000]
    router = PrivateSessions(tmp_path / "session.db", frozenset({"a", "b"}), clock=lambda: clock[0])
    return router, clock


def test_default_switch_override_and_admin_isolation(session):
    router, clock = session
    def issue(n, body, user="a"):
        return router.decide(user, str(n), n, body)
    assert issue(1, "赛程").route == "production"
    assert issue(2, "体验：赛程") == Decision("staging", "赛程")
    assert "正式" in issue(3, "当前环境").notice
    assert "已切换至体验" in issue(4, "切换体验环境").notice
    assert issue(5, "正式 拍卖列表") == Decision("production", "拍卖列表")
    assert issue(6, "报分 m2 2:1") == Decision("staging", "报分 M2 2:1")
    assert issue(7, "转会 p8 t1 t2 50 原因：正式") == Decision("staging", "转会 P8 T1 T2 50 原因：正式")
    assert issue(8, "体验 正式 暂停拍卖 A1") == Decision()
    assert issue(9, "正式 切换正式环境") == Decision()
    assert issue(10, "暂停拍卖 A1").route == "staging"
    assert issue(11, "赛程", "b").route == "production"
    assert issue(12, "切换体验环境", "stranger") == Decision()
    assert "已切换至正式" in issue(13, "切换正式环境").notice
    assert issue(14, "赛程").route == "production"


def test_expiration_persists_and_never_defaults_back_to_production(session, tmp_path):
    router, clock = session
    router.decide("a", "1", 1, "切换体验环境")
    clock[0] += IDLE_SECONDS - 1
    assert router.decide("a", "2", 2, "联赛").route == "staging"
    clock[0] += 5
    router = PrivateSessions(tmp_path / "session.db", router.admins, clock=lambda: clock[0])
    assert router.decide("a", "3", 3, "拍卖列表").route == "staging"
    clock[0] += IDLE_SECONDS
    assert "过期" in router.decide("a", "4", 4, "暂停拍卖 A1").notice
    assert router.decide("a", "5", 5, "体验赛程").route == "staging"
    assert router.decide("a", "6", 6, "正式：当前设置").route == "production"
    assert router.decide("a", "7", 7, "报分 M1 1:2").route is None
    router.decide("a", "8", 8, "切换正式环境")
    assert router.decide("a", "9", 9, "赛程").route == "production"


def test_single_notice_and_deterministic_replay_for_two_readers(session):
    router, _ = session
    with ThreadPoolExecutor(max_workers=2) as workers:
        results = list(workers.map(lambda _: router.decide("a", "m", 1, "切换体验环境"), range(2)))
    assert sum(bool(r.notice) for r in results) == 1
    assert router.decide("a", "n", 2, "赛程").route == "staging"
    router.decide("a", "o", 3, "切换正式环境")
    assert router.decide("a", "n", 2, "赛程").route == "staging"
    assert router.decide("a", "p", 1, "切换体验环境") == Decision()
    assert router.decide("a", "q", 4, "赛程").route == "production"


def test_stale_or_failed_switch_does_not_let_bare_commands_escape(session, monkeypatch):
    router, _ = session
    router.decide("a", "old", 10, "切换体验环境", stale=True)
    assert not router.decide("a", "bare", 11, "暂停拍卖 A1").route
    with monkeypatch.context() as patch:
        def fail():
            raise sqlite3.OperationalError()
        patch.setattr(router, "_connect", fail)
        with pytest.raises(sqlite3.Error):
            router.decide("b", "old", 10, "切换体验环境")
    assert not router.decide("b", "bare", 11, "暂停拍卖 A1").route


def test_confirmation_bound_to_admin_route_and_switch(session):
    router, clock = session
    router.decide("a", "m1", 1, "切换体验环境")
    task = OutboxTask(id=uuid4(), target_type="PRIVATE", target_id="a", priority=1,
                      text="录分预览（尚未提交）\n确认 ABCDEF123456\n放弃：取消 ABCDEF123456",
                      scheduled_at=datetime.fromtimestamp(clock[0], UTC))
    router.remember_preview("staging", task)
    command = "确认 abcdef123456"
    assert not router.decide("a", "m2", 2, "正式 " + command).route
    assert not router.decide("b", "m3", 3, "体验 " + command).route
    assert router.decide("a", "m4", 4, command).route == "staging"
    clock[0] += 1
    router.decide("a", "m5", 5, "切换正式环境")
    assert not router.allow_pending("a", "staging", command)
    router.remember_preview("staging", task)
    assert "未执行" in router.decide("a", "m6", 6, "体验 " + command).notice
    router.decide("a", "m7", 7, "切换体验环境")
    assert not router.decide("a", "m8", 8, command).route


@pytest.mark.parametrize("first", ["staging", "production"])
def test_real_adapter_routes_one_copy_and_leaves_group_bids_untouched(session, first, monkeypatch):
    router, _ = session
    monkeypatch.setenv("EFM_AGENT_WECHAT_TOKEN", TOKEN)
    hub = Daemon()
    hub.scopes.append("send")
    sent = []
    def daemon(request):
        if request.url.path.endswith("/sends"):
            payload = json.loads(request.content)
            sent.append(payload)
            hub.messages["local-id"] = dict(id="local-id", accountId="local", direction="outgoing",
                threadId="a", serverId="confirmed", body=payload["text"], type=1)
            return httpx.Response(202, json=dict(hub(request).json(), destination="a"))
        return hub(request)
    for i, cmd in enumerate(["切换体验环境", "当前设置", "正式 赛程", "体验 帮助"]):
        hub.add(cmd, "a", "a", server_id=str(900+i))
    hub.add("120", GROUP, "a", server_id="910")
    hub.add("切换正式环境", GROUP, "a", server_id="911")
    hub.add("拍卖列表", "a", "a", server_id="912")
    hub.add("切换正式环境", "b", "not-b", server_id="913", origin="history")
    routes = {}
    adapters = []
    try:
        for route in [first, "staging" if first == "production" else "production"]:
            settings = AgentSettings(account_id="local", own_username="robot", private_ids=["a", "b"],
                                     private_route=route, group_ids=[GROUP] if route=="production" else [],
                                     bid_order="event_cursor")
            adapter = AgentWechatTransport(settings, enable_send=True, transport=httpx.MockTransport(daemon))
            adapters.append(adapter)
            adapter.sessions = router
            adapter.stream.connected.set()
            adapter.configure_authorized_groups({GROUP: "联赛群"})
            events = adapter.filter_pending(adapter._decode(hub.events))
            routes[route] = [m.text for m in events]
            if route == "production":
                assert events[-1].conversation_type == "GROUP" and int(events[-1].sequence) == 15
    finally:
        for adapter in adapters:
            adapter.close()
    assert routes == {"production": ["赛程", "120"], "staging": ["当前设置", "帮助", "拍卖列表"]}
    assert len(sent) == 1 and sent[0]["threadId"] == "a" and "已切换至体验" in sent[0]["text"]
