"""화면이 보여 줄 게임 모드 (PvE·PvP·시즌, docs/notes/game-modes.md 12번).

- 지금 모드: 게임 로그의 서버 주소로 판단한 모드 (map_watch.current_mode)
- 모를 때(게임 꺼짐·방금 켬): 마지막으로 본 모드 (설정 last_mode, 처음엔 PvE) (2026-11-30 사용자)
- 요청 하나 안에서는 모드가 바뀌지 않게, 요청을 시작할 때 한 번 정해 이 파일의 '지금 요청의 모드'에 넣는다.
  데이터·기록을 읽는 함수(tarkov_api·quest_log·progress)는 모드를 따로 받지 않으면 이 값을 쓴다.
  요청 밖(뒤에서 도는 일꾼)은 늘 PvE (지금까지와 같음)
"""

import contextvars
from contextlib import contextmanager

MODES = ("pve", "pvp", "season")  # progress.MODES·quest_log.GAME_MODES 와 같은 이름

_current = contextvars.ContextVar("raidbriefer_view_mode", default="pve")


def get() -> str:
    """지금 요청의 게임 모드 (요청 밖이면 PvE)"""
    return _current.get()


@contextmanager
def using(mode: str):
    """이 안에서는 mode 로 읽는다 (서버 요청·시험용)"""
    if mode not in MODES:
        raise ValueError(f"unknown game mode: {mode!r}")  # i18n-ok 개발용 오류
    token = _current.set(mode)
    try:
        yield mode
    finally:
        _current.reset(token)


def begin(mode: str):
    """요청 시작: 모드를 넣고 되돌릴 표를 돌려준다 (end 로 되돌림)"""
    if mode not in MODES:
        mode = "pve"
    return _current.set(mode)


def end(token) -> None:
    _current.reset(token)


def web_base(config: dict) -> str:
    """웹에서 직접 고를 때의 로그 모드. 아직 로그를 모르면 처음 확인될 때까지 기다림."""
    base = config.get("web_mode_base")
    return base if base in (*MODES, "pending") else ""


def detect(*, web: bool = False, new_visit: bool = False) -> str:
    """보여 줄 모드를 정한다: 로그로 아는 지금 모드, 모르면 마지막으로 본 모드.
    지금 모드가 마지막 모드와 다르면 설정에 기억하고, 이번 판 고르기를 비운다 (모드가 바뀌면 다른 캐릭터)"""
    from app import map_watch, raid_pick, settings
    now = map_watch.current_mode()
    try:
        config = settings.load()
    except settings.DataReadError:
        config = {}  # 설정 파일을 못 읽으면 기본 (설정 오류 안내는 다른 곳에서)
    saved = config.get("last_mode", "pve")
    if saved not in MODES:
        saved = "pve"
    base = web_base(config) if web else ""
    next_base = None
    if base:
        from app import game_state
        status = game_state.get()["status"]
        next_base = ""  # 로그 변경·새 방문·레이드 시작 때는 표시 모드가 같아도 기준을 지운다.
        if new_visit or status in (map_watch.LOADING, map_watch.IN_RAID):
            # 새 방문이나 레이드 시작 때 로그를 아직 모르면 마지막으로 알던 로그 모드로 돌아간다.
            if now not in MODES and base in MODES:
                now = base
        elif now not in MODES or now == base:
            return saved
        elif base == "pending":
            # 고를 때부터 미상이었다면 처음 확인한 로그를 비교 기준으로 삼는다.
            next_base, now = now, saved
    if now not in MODES:
        now = saved
    if now != saved or next_base is not None:
        # 이번 판 고르기를 먼저 비우고, 비운 뒤에만 새 모드를 기억한다 (Codex 119).
        # 어느 쪽이든 실패하면 기억하지 않으므로 다음 요청에서 둘 다 다시 시도 (비우기는 여러 번 해도 같음)
        try:
            if now != saved:
                raid_pick.change(clear=True)
            settings.save({"last_mode": now}, web_mode_base=next_base)
        except Exception:
            pass  # 이번 화면은 지금 모드로
    return now
