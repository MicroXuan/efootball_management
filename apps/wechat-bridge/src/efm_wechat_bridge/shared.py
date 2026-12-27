"""One Agent account, independent EFM sessions, disjoint groups and explicitly routed private commands."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import threading
import tomllib
from collections.abc import Mapping
from pathlib import Path
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, HttpUrl, StrictBool

from .cli import build_agent_runtime
from .config import AgentSettings, BridgeSettings
from .private_sessions import PrivateSessions
from .process_lock import bridge_process_lock
from .runtime import BridgeRuntime, StructuredLogger
from .private_admins import PrivateAdmins


# Fail before sending a signed request if a configuration swaps the two services.
API_ORIGINS = {
    "staging": "https://efm-dev-330149-5-1495246258.sh.run.tcloudbase.com/",
    "production": "https://efm-api-production-330440-8-1495246258.sh.run.tcloudbase.com/",
}


class Route(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    enabled: StrictBool
    api_url: HttpUrl
    device_id: UUID | Literal[""]
    group_ids: frozenset[str]
    private_ids: frozenset[str]
    bid_order: Literal["disabled", "event_cursor"]


class SharedConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    account_id: str
    own_username: str
    state_dir: Path
    shared_admin_ids: frozenset[str] = frozenset()
    switching_admin_ids: frozenset[str] = frozenset()
    staging_admin_requests: StrictBool = False
    production_admin_requests: StrictBool = False
    staging: Route
    production: Route

    def settings(self, env: Mapping[str, str]) -> dict[str, BridgeSettings]:
        # Validate the entire routing table before opening any stream, spool or client.
        a, b = self.staging, self.production
        if not self.state_dir.is_absolute():
            raise ValueError("INVALID_ROUTE_DESTINATION")
        if a.group_ids & b.group_ids or a.private_ids & b.private_ids:
            raise ValueError("CONVERSATION_OVERLAP")
        if self.shared_admin_ids and (a.private_ids or b.private_ids):
            raise ValueError("MIXED_PRIVATE_ROUTING")
        if self.switching_admin_ids and (
            not self.switching_admin_ids <= self.shared_admin_ids or not a.enabled or not b.enabled
        ):
            raise ValueError("INVALID_SWITCHING_ADMINS")
        if self.staging_admin_requests and (not a.enabled or b.private_ids):
            raise ValueError("STAGING_ADMIN_ROUTING_CONFLICT")
        if self.production_admin_requests and (not b.enabled or a.private_ids):
            raise ValueError("PRODUCTION_ADMIN_ROUTING_CONFLICT")
        if a.device_id and a.device_id == b.device_id:
            raise ValueError("DEVICE_OVERLAP")
        used = {env.get(key) for key in (
            "EFM_WECHAT_BRIDGE_TOKEN", "EFM_AGENT_WECHAT_TOKEN", "EFM_AGENT_BRIDGE_TOKEN"
        )}
        result = {}
        for name, route in (("production", b), ("staging", a)):
            url = route.api_url
            if str(url) != API_ORIGINS[name]:
                raise ValueError("INVALID_ROUTE_DESTINATION")
            if not route.enabled:
                continue
            if not route.device_id or not route.device_id.int:
                raise ValueError("DEVICE_REQUIRED")
            token = env.get(f"EFM_AGENT_{name.upper()}_BRIDGE_TOKEN")
            if not token or token in used:
                raise ValueError("INDEPENDENT_DEVICE_TOKEN_REQUIRED")
            used.add(token)
            agent = AgentSettings(
                account_id=self.account_id, own_username=self.own_username,
                group_ids=route.group_ids, private_ids=self.shared_admin_ids or route.private_ids,
                private_route=name if self.shared_admin_ids else None, bid_order=route.bid_order,
            )
            result[name] = BridgeSettings(
                environment="production", transport="agent_wechat", agent_wechat=agent,
                api_url=url, device_id=route.device_id, bridge_token=token,
                state_dir=self.state_dir / name, send_enabled=True, outbox_claim_limit=1,
                poll_interval_seconds=0.5, heartbeat_interval_seconds=5,
            )
        if result and not env.get("EFM_AGENT_WECHAT_TOKEN"):
            raise ValueError("AGENT_TOKEN_MISSING")
        return result


    def admin_default(self, name: str) -> str | None:
        if name == "production" and self.production_admin_requests:
            return "production"
        if name == "staging" and self.staging_admin_requests:
            return "production" if self.production_admin_requests else "staging"
        return None


def serve(name, settings, send_lock, stop, sessions=None, admin_default=None, shared_requests=False):
    # A failed heartbeat or an unavailable API must not restart the other route.
    logger = StructuredLogger()
    while not stop.is_set():
        runtime = None
        try:
            runtime = build_agent_runtime(settings, enable_send=True, send_lock=send_lock, route=name)
            runtime.transport.sessions = sessions
            if admin_default:
                runtime.transport.private_admins = PrivateAdmins(
                    settings.agent_wechat.own_username, route=name, default_route=admin_default,
                    shared_requests=shared_requests,
                )
            report = runtime.doctor()
            if report.passed:
                runtime.run_forever(stop)
            else:
                logger.emit("route_preflight_failed", route=name, code=report.errors[0])
        except Exception as exc:
            logger.emit("route_failed", route=name, code=BridgeRuntime._error_code(exc, "STARTUP_FAILED"))
        finally:
            if runtime:
                runtime.transport.close()
                runtime.api.close()
        stop.wait(15)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=Path)
    parser.add_argument("command", choices=["check", "run"])
    args = parser.parse_args(argv)
    try:
        with args.config.open("rb") as source:
            config = SharedConfig.model_validate(tomllib.load(source))
        routes = config.settings(os.environ)
        if args.command == "check":
            print(json.dumps({"enabled": list(routes), "standby": not routes}))
            return 0
        if not routes:
            raise ValueError("NO_ENABLED_ROUTES")
        with bridge_process_lock(config.state_dir / "efm-wechat-bridge.lock"):
            sessions = None
            if config.switching_admin_ids:
                identity = f"{config.account_id}/{config.own_username}"
                namespace = hashlib.sha256(identity.encode()).hexdigest()
                sessions = PrivateSessions(config.state_dir / f"private-{namespace}.sqlite3",
                                           config.switching_admin_ids)
            stop = threading.Event()
            send_lock = threading.Lock()
            for sig in (signal.SIGINT, signal.SIGTERM):
                signal.signal(sig, lambda *_: stop.set())
            shared_requests = config.production_admin_requests and config.staging_admin_requests
            threads = [threading.Thread(target=serve, args=(name, settings, send_lock, stop, sessions,
                                                           config.admin_default(name), shared_requests))
                       for name, settings in routes.items()]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
            return 0
    except (OSError, ValueError, RuntimeError) as exc:
        StructuredLogger().emit("shared_startup_failed", code=BridgeRuntime._error_code(exc, "INVALID_CONFIG"))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
