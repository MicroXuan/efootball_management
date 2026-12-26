from __future__ import annotations

import argparse
import json
import signal
from hashlib import sha256
from pathlib import Path

import httpx

from .process_lock import bridge_process_lock
from .api_client import EfmBridgeClient
from .config import AgentSettings, BridgeSettings
from .agent_wechat import AgentWechatTransport
from .runtime import BridgeRuntime, StructuredLogger
from .spool import BridgeSpool
from .transport import LiveWechatTransport
from .wechat_gui_sender import WechatGuiSender, WechatautoGuiDriver
from .wechatauto_receiver import WechatautoReceiver
from .windows_session import NativeWindowsProbe, WindowsSessionGuard


def build_agent_runtime(settings: BridgeSettings, *, enable_send: bool, send_lock=None, route=None) -> BridgeRuntime:
    agent = settings.agent_wechat
    if not agent or (enable_send and not settings.send_enabled):
        raise RuntimeError("AGENT_SEND_DISABLED")
    namespace = sha256(f"{settings.device_id}/{agent.account_id}/{agent.own_username}".encode()).hexdigest()
    settings = settings.model_copy(update={"state_dir": settings.state_dir / "agent-wechat" / namespace})
    spool = BridgeSpool(settings.state_dir / "bridge.sqlite3")
    adapter = AgentWechatTransport(agent, enable_send=enable_send, send_lock=send_lock,
                                   device_namespace=settings.device_id if route else None)
    try:
        adapter.initialize(spool)
        return BridgeRuntime(
            settings=settings, spool=spool, api=EfmBridgeClient(settings), transport=adapter,
            enable_send=enable_send, logger=StructuredLogger(log_dir=settings.state_dir / "logs", route=route),
        )
    except Exception:
        adapter.close()
        raise


def build_runtime(config_path: Path, *, enable_send: bool) -> BridgeRuntime:
    settings = BridgeSettings.from_toml(config_path)
    if settings.agent_wechat:
        return build_agent_runtime(settings, enable_send=enable_send)
    probe = NativeWindowsProbe()
    guard = WindowsSessionGuard(probe, expected_version=settings.expected_wechat_version)
    receiver = WechatautoReceiver.from_live(
        enabled_group_ids=(),
        robot_user_id="__resolved_by_sender_id__",
        expected_wechat_version=settings.expected_wechat_version,
    )
    driver = WechatautoGuiDriver.from_live()
    sender = WechatGuiSender(
        session_guard=guard,
        driver=driver,
        expected_titles={},
        dry_run=not enable_send,
    )
    transport = LiveWechatTransport(receiver=receiver, sender=sender, session_guard=guard)
    return BridgeRuntime(
        settings=settings,
        spool=BridgeSpool(settings.state_dir / "bridge.sqlite3"),
        api=EfmBridgeClient(settings),
        transport=transport,
        enable_send=enable_send,
        logger=StructuredLogger(log_dir=settings.state_dir / "logs"),
    )


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="efm-wechat-bridge")
    parser.add_argument("--config", type=Path, default=Path("bridge.toml"))
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("doctor")
    subparsers.add_parser("observe", help="Agent WeChat local sample only, no EFM requests")
    run = subparsers.add_parser("run")
    mode = run.add_mutually_exclusive_group()
    mode.add_argument("--dry-send", action="store_true", default=True)
    mode.add_argument("--enable-send", action="store_true")
    args = parser.parse_args(argv)

    if args.command == "observe":
        adapter = AgentWechatTransport(AgentSettings.observation(args.config))
        try:
            print(json.dumps(adapter.observe()))
        finally:
            adapter.close()
        return 0

    runtime = build_runtime(args.config, enable_send=bool(getattr(args, "enable_send", False)))
    try:
        return _run(runtime, args)
    finally:
        if isinstance(runtime.transport, AgentWechatTransport):
            runtime.transport.close()
            runtime.api.close()


def _run(runtime: BridgeRuntime, args: argparse.Namespace) -> int:
    report = runtime.doctor()
    if args.command == "doctor":
        print(json.dumps(report.model_dump(mode="json"), ensure_ascii=False))
        return 0 if report.passed else 2
    if not report.passed:
        return 2
    if args.enable_send and not runtime.settings.send_enabled:
        return 3
    signal.signal(signal.SIGINT, lambda *_: runtime.request_stop())
    signal.signal(signal.SIGTERM, lambda *_: runtime.request_stop())
    runtime.run_forever()
    return 0


def main(argv: list[str] | None = None) -> int:
    try:
        with bridge_process_lock():
            return _main(argv)
    except (RuntimeError, httpx.HTTPError, ValueError, KeyError, TypeError, OSError) as error:
        StructuredLogger().emit("startup_failed", code=BridgeRuntime._error_code(error, "BRIDGE_STARTUP_FAILED"))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

