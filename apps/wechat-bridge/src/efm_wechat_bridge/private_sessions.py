"""Opt-in, per-admin private routing shared by both readers of the same Agent log."""
from __future__ import annotations

import hashlib
import re
import sqlite3
import threading
import time
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path

from .commands import PRIVATE_COMMAND, normalize_command
from .models import OutboxTask

IDLE_SECONDS = 30 * 60
SWITCH = {"切换体验环境": "staging", "切换正式环境": "production"}
LABEL = {"staging": "🟠【体验】", "production": "🟢【正式】"}
LOCKED = "体验模式已过期，未切回正式。请发送「切换体验环境」或「切换正式环境」。"
BLOCKED = "确认码与当前环境或本次会话不匹配，未执行。请在目标环境重新预览。"
PREFIX = re.compile(r"^(体验|正式)\s*[:：]?\s*")
CONFIRM = re.compile(r"确认\s+([a-f0-9]{12})", re.I)
PREVIEW = re.compile(r"^确认 ([A-Fa-f0-9]{12})$", re.M)


class SessionNotice(OutboxTask):
    """Local control reply. Never a CloudBase outbox task."""


@dataclass(frozen=True)
class Decision:
    route: str | None = None
    text: str = ""
    notice: str = ""


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


class PrivateSessions:
    def __init__(self, path: Path, admins: frozenset[str], *, clock=time.time):
        self.admins = admins
        self._path = path
        self._clock = clock
        self._lock = threading.Lock()
        self._unsafe: set[str] = set()
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS modes (
                    admin TEXT PRIMARY KEY, mode TEXT NOT NULL, touched REAL NOT NULL,
                    switched REAL NOT NULL, last_cursor INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS decisions (
                    admin TEXT, message TEXT, destination TEXT, created REAL NOT NULL,
                    PRIMARY KEY(admin, message));
                CREATE TABLE IF NOT EXISTS previews (
                    admin TEXT, digest TEXT, destination TEXT, created REAL NOT NULL,
                    PRIMARY KEY(admin, digest, destination));
            """)

    def _connect(self):
        # Never silently recreate the database and default a previous session to production.
        return sqlite3.connect(self._path.as_uri() + "?mode=rw", uri=True, timeout=0.25)

    @contextmanager
    def _transaction(self, admin):
        with self._lock:
            try:
                with closing(self._connect()) as db, db:
                    yield db
            except sqlite3.Error:
                # A missed switch must not let the next bare command go to production.
                self._unsafe.add(admin)
                raise

    def decide(self, sender: str, message: str, index: int, body: str, *, stale=False) -> Decision:
        if sender not in self.admins:
            return Decision()
        body = body.strip()
        prefix = PREFIX.match(body)
        override = None
        if prefix:
            override = "staging" if prefix[1] == "体验" else "production"
            body = body[prefix.end():]
        control = body in SWITCH or body == "当前环境"
        if stale and body not in SWITCH:
            return Decision()
        if control and override and body in SWITCH:
            return Decision()  # A one-off prefix must not change the default.
        text = normalize_command("帮助" if body == "幫助" else body)
        if not control and (len(text) > 2000 or not PRIVATE_COMMAND.fullmatch(text)):
            return Decision()
        admin = _digest(sender)
        with self._transaction(admin) as db:
            now = self._clock()
            db.execute("DELETE FROM decisions WHERE created < ?", (now - 180,))
            db.execute("DELETE FROM previews WHERE created < ?", (now - 180,))
            old = db.execute("SELECT destination FROM decisions WHERE admin=? AND message=?",
                             (admin, message)).fetchone()
            if old and not stale:
                # The other reader (or a replay) gets the original destination. Notices run once.
                return Decision(old[0], text) if old[0] else Decision()
            mode, touched, switched, last = db.execute(
                "SELECT mode,touched,switched,last_cursor FROM modes WHERE admin=?", (admin,)
            ).fetchone() or ("production", now, 0, -1)
            if old or index <= last:
                return Decision()
            expired = mode == "staging" and not 0 <= now - touched < IDLE_SECONDS
            if expired or stale or admin in self._unsafe:
                self._unsafe.discard(admin)
                mode = "locked"
                db.execute("DELETE FROM previews WHERE admin=?", (admin,))
            if body in SWITCH and not stale:
                mode = SWITCH[body]
                touched = switched = now
                db.execute("DELETE FROM previews WHERE admin=?", (admin,))
            if stale:
                result = Decision()
            elif control:
                if mode == "locked":
                    result = Decision(notice=LOCKED)
                else:
                    action = "已切换至" if body in SWITCH else "当前为"
                    name = "体验环境" if mode == "staging" else "正式环境"
                    tip = ("闲置30分钟后需重新选择环境。" if mode == "staging"
                           else "无前缀命令将发往正式环境。")
                    result = Decision(notice=f"{LABEL[mode]}{action}{name}。{tip}\n"
                                             "发送「当前设置」查看联赛和赛季。单条前缀不会切换环境。")
            elif mode == "locked" and not override:
                result = Decision(notice=LOCKED)
            else:
                destination = override or mode
                confirm = CONFIRM.fullmatch(text)
                if confirm and not db.execute(
                    "SELECT 1 FROM previews WHERE admin=? AND digest=? AND destination=?",
                    (admin, _digest(confirm[1].upper()), destination),
                ).fetchone():
                    result = Decision(notice=LABEL[destination] + BLOCKED)
                else:
                    result = Decision(destination, text)
                    if destination == mode:
                        touched = now
            db.execute("INSERT OR REPLACE INTO modes VALUES(?,?,?,?,?)",
                       (admin, mode, touched, switched, index))
            db.execute("INSERT INTO decisions VALUES(?,?,?,?)", (admin, message, result.route, now))
            return result

    def allow_pending(self, sender: str, route: str, text: str) -> bool:
        # A switch can be in the same batch as an earlier confirmation, or the
        # destination reader may be replaying a pending upload after a restart.
        match = CONFIRM.fullmatch(text)
        if not match:
            return True
        admin = _digest(sender)
        with self._transaction(admin) as db:
            return admin not in self._unsafe and bool(db.execute(
                "SELECT 1 FROM previews WHERE admin=? AND digest=? AND destination=?",
                (admin, _digest(match[1].upper()), route),
            ).fetchone())

    def remember_preview(self, route: str, task: OutboxTask) -> None:
        # Only successful private readbacks grant permission to forward a confirmation.
        match = PREVIEW.search(task.text)
        if not match or "放弃：取消 " + match[1] not in task.text:
            return
        admin = _digest(task.target_id)
        with self._transaction(admin) as db:
            row = db.execute("SELECT switched FROM modes WHERE admin=?", (admin,)).fetchone()
            if row and task.scheduled_at.timestamp() >= row[0]:
                db.execute("INSERT OR IGNORE INTO previews VALUES(?,?,?,?)",
                           (admin, _digest(match[1].upper()), route, self._clock()))
