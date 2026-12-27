from __future__ import annotations

import os
import re
import tomllib
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, SecretStr, model_validator


class AgentSettings(BaseModel):
    """Local daemon identity and explicit conversation allowlists."""
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    account_id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,128}$")
    own_username: str = Field(pattern=r"^[a-zA-Z0-9_.@:-]{1,256}$")
    group_ids: frozenset[str] = Field(default_factory=frozenset, max_length=500)
    private_ids: frozenset[str] = Field(default_factory=frozenset, max_length=100)
    private_route: Literal["staging", "production"] | None = None
    bid_order: Literal["disabled", "event_cursor"] = "disabled"

    @model_validator(mode="after")
    def check_targets(self) -> "AgentSettings":
        if not self.group_ids and not self.private_ids:
            raise ValueError("at least one pilot conversation is required")
        for name in (*self.group_ids, *self.private_ids):
            if not re.fullmatch(r"[a-zA-Z0-9_.@:-]{1,256}", name) or name in (".", "..", self.own_username):
                raise ValueError("invalid pilot target")
            if name.endswith("@chatroom") != (name in self.group_ids) or self.group_ids & self.private_ids:
                raise ValueError("invalid pilot conversation type")
        return self

    @classmethod
    def observation(cls, path: Path) -> "AgentSettings":
        with path.open("rb") as handle:
            return cls.model_validate(tomllib.load(handle).get("agent_wechat"))


class BridgeSettings(BaseModel):
    """Validated, fail-closed settings for one Bridge process."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    environment: Literal["development", "test", "production"] = "development"
    transport: Literal["windows", "agent_wechat"] = "windows"
    agent_wechat: AgentSettings | None = None
    api_url: HttpUrl
    device_id: UUID
    state_dir: Path
    expected_wechat_version: str = Field(default="4.1.15.13", min_length=1, max_length=64)
    send_enabled: bool = False
    poll_interval_seconds: float = Field(default=2.0, ge=0.5, le=60.0)
    heartbeat_interval_seconds: float = Field(default=20.0, ge=5.0, le=300.0)
    inbound_batch_size: int = Field(default=50, ge=1, le=100)
    outbox_claim_limit: int = Field(default=20, ge=1, le=50)
    request_timeout_seconds: float = Field(default=15.0, ge=1.0, le=60.0)
    bridge_token: SecretStr = Field(alias="EFM_WECHAT_BRIDGE_TOKEN", min_length=32)

    @model_validator(mode="after")
    def require_production_https(self) -> "BridgeSettings":
        if self.environment == "production" and self.api_url.scheme != "https":
            raise ValueError("production API URL must use HTTPS")
        if (self.transport == "agent_wechat") != (self.agent_wechat is not None):
            raise ValueError("use transport=agent_wechat with [agent_wechat]")
        if self.agent_wechat and self.api_url.scheme != "https" and self.api_url.host != "127.0.0.1":
            raise ValueError("agent bridge requires HTTPS outside loopback")
        return self

    @classmethod
    def from_toml(
        cls,
        path: str | Path,
        *,
        environ: Mapping[str, str] | None = None,
    ) -> "BridgeSettings":
        config_path = Path(path)
        with config_path.open("rb") as handle:
            document = tomllib.load(handle)
        raw = document.get("bridge")
        if not isinstance(raw, dict):
            raise ValueError("configuration must contain a [bridge] table")
        forbidden = {"token", "bridge_token", "efm_wechat_bridge_token"}
        present = forbidden.intersection(key.lower() for key in raw)
        if present:
            raise ValueError("[bridge] must not contain a token; use EFM_WECHAT_BRIDGE_TOKEN")

        values: dict[str, Any] = dict(raw)
        state_dir = values.get("state_dir")
        if isinstance(state_dir, str):
            candidate = Path(state_dir).expanduser()
            values["state_dir"] = candidate if candidate.is_absolute() else config_path.parent / candidate
        env = os.environ if environ is None else environ
        if "agent_wechat" in document:
            values["agent_wechat"] = document["agent_wechat"]
        if values.get("transport") == "agent_wechat":
            token = env.get("EFM_AGENT_BRIDGE_TOKEN")
            if not token or token == env.get("EFM_WECHAT_BRIDGE_TOKEN"):
                raise ValueError("set a separate EFM_AGENT_BRIDGE_TOKEN for the pilot device")
            values["outbox_claim_limit"] = 1
        else:
            token = env.get("EFM_WECHAT_BRIDGE_TOKEN")
        if token is not None:
            values["EFM_WECHAT_BRIDGE_TOKEN"] = token
        return cls.model_validate(values)
