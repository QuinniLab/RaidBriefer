"""브라우저(Pyodide) 안에서 app.server 를 돌리는 연결 코드. 웹에서만 불러온다 (윈도 앱은 이 파일을 쓰지 않음).

app/ 의 코드는 그대로 두고, 브라우저에서 안 되는 것만 여기서 바꿔 끼운다.
- 뒤에서 도는 일(스레드): 브라우저에는 스레드가 없어서 요청에 답한 뒤에 하나씩 부른다 (_start_thread)
- 데이터 받기: 일꾼(worker.js)이 미리 받아 둔 것을 쓰고, 없으면 그 자리에서 받는다 (_get)
- 게임 폴더: web/logs.js 가 고른 Logs 를 가상 폴더에 비추고, 화면 타이머가 watch_step 을 부른다 (판단 규칙은 app/ 그대로)
"""

import json
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

assert sys.platform == "emscripten", "web/bridge.py 는 브라우저에서만 씀"  # i18n-ok 개발용 오류

import requests
from js import XMLHttpRequest, location, navigator

from app import alerts, editor, game_state, i18n, map_views, map_watch, paths, progress, quest_log, raid_pick, report_log, settings, shot_watch, tarkov_api

# github.com/.../raw/ 주소는 다른 사이트(브라우저)에서 못 받아서 원본 파일 주소로 바꿈
_SPT_FROM = "https://github.com/SP-Tushonka/server-csharp/raw/refs/heads/"
_SPT_TO = "https://raw.githubusercontent.com/SP-Tushonka/server-csharp/refs/heads/"
# 끝나지 않는 반복(색인 다시 확인)과 exe 자동 업데이트 정리는 웹에서 시작하지 않음
_SKIP = {"_index_worker", "_cleanup_background"}

_fetched = {}  # 주소 → (상태 번호, 내용) 또는 (0, b"") = 받기 실패. worker.js 가 미리 넣음
_jobs = []  # 요청에 답한 뒤에 할 일 [(Thread, [받아 둘 주소])]
DOWNLOAD_SECONDS = 60  # 그 자리에서 받기의 전체 제한 시간 (worker.js 의 미리 받기와 같음)


def _real_url(url: str) -> str:
    return _SPT_TO + url[len(_SPT_FROM):] if url.startswith(_SPT_FROM) else url


def put(url: str, status: int, body) -> None:
    """worker.js 가 받아 온 것 (body: Uint8Array 또는 None)"""
    _fetched[url] = (status, body.to_bytes() if body is not None else b"")


def _download(url: str) -> tuple[int, bytes]:
    """그 자리에서 받기 (미리 받아 두지 않은 지도 그림 등). 일꾼 안이라 기다리는 요청을 쓸 수 있음"""
    request = XMLHttpRequest.new()
    request.open("GET", url, False)
    request.responseType = "arraybuffer"
    request.timeout = DOWNLOAD_SECONDS * 1000  # 넘으면 send 가 오류 → 통신 오류로 처리
    request.send()
    data = request.response
    return int(request.status), data.to_bytes() if data is not None else b""


def _get(url, headers=None, timeout=None, stream=False, **_):
    """requests.get 대신. 화면·저장 동작이 윈도와 같게 진짜 Response 를 만들어 돌려준다.
    다른 사이트의 ETag 는 읽을 수 없고 If-None-Match 도 못 보내서, 내용 지문을 ETag 로 쓴다"""
    url = _real_url(url)
    try:
        status, body = _fetched.pop(url) if url in _fetched else _download(url)
    except Exception as error:
        raise requests.ConnectionError(url) from error
    if not status:
        raise requests.ConnectionError(url)
    response = requests.Response()
    response.status_code, response.url, response._content = status, url, body
    response._content_consumed = True
    response.encoding = "utf-8"
    if status == 200 and url.startswith(tarkov_api.BASE_URL):
        import hashlib
        etag = '"' + hashlib.sha1(body).hexdigest() + '"'
        response.headers["ETag"] = etag
        if (headers or {}).get("If-None-Match") == etag:
            response.status_code, response._content = 304, b""
    return response


def _map_download(url: str) -> bytes:
    response = _get(url)
    response.raise_for_status()
    return response.content


def _data_urls(dev: str) -> list[str]:
    return [f"{tarkov_api.BASE_URL}/{dev}/{name}" for name in tarkov_api.DATA_FILES]


def _spt_urls() -> list[str]:
    # 하루가 안 지났으면 update_spt_names 가 받지 않으므로 미리 받지도 않는다
    saved = tarkov_api._read_spt_names()
    now = time.time()

    def due(key):
        at = saved.get(key, 0)
        return not isinstance(at, (int, float)) or at > now or now - at >= tarkov_api.SPT_CHECK_SECONDS

    urls = []
    if due("checked_at"):
        urls += [tarkov_api.SPT_BASE_URL + name for name in ("kr.json", "en.json")]
    if due("location_checked_at"):
        urls.append(tarkov_api.SPT_QUESTS_URL)
    if due("event_checked_at"):
        urls.append(tarkov_api.SPT_QUEST_CONFIG_URL)
    return [_real_url(url) for url in urls]


def _views_saved() -> bool:
    """지도 설정 저장본을 읽을 수 있는지 (파일이 있어도 깨졌으면 없는 것)"""
    try:
        map_views._read_views()
        return True
    except (ValueError, OSError):
        return False


def _needed_now(thread) -> bool:
    """저장본이 없어 앱이 이 일이 끝나기를 잠금으로 기다리게 되는 일. 스레드가 없어 미루면 그대로 멈춘다"""
    name = getattr(getattr(thread, "_target", None), "__name__", "")
    if thread.name == "log-revision":  # 퀘스트 알림 크기 확인은 가벼움 → 바로 (미루면 화면에 한 박자 늦게 반영)
        return True
    if name == "_refresh_worker":
        return not tarkov_api._all_saved(thread._args[0])
    return name == "_refresh_views" and not _views_saved()


def _run_needed_jobs() -> None:
    """미룬 뒤에 저장본이 없어진 일(다른 탭·초기화)은 다음 요청 전에 마저 함"""
    for job in [job for job in _jobs if _needed_now(job[0])]:
        _jobs.remove(job)
        job[0].run()


def _start_thread(thread) -> None:
    """threading.Thread.start 대신. 저장본이 없어 지금 필요한 일은 바로, 나머지는 답한 뒤에"""
    target = getattr(thread, "_target", None)
    name = getattr(target, "__name__", "")
    if name in _SKIP:
        return
    urls = []
    if name == "_refresh_worker":
        urls = _data_urls(thread._args[0])
    elif name == "update_spt_names":
        urls = _spt_urls()
    elif name == "_refresh_views":
        urls = [map_views.VIEWS_URL]
    if _needed_now(thread):
        thread.run()
    else:
        _jobs.append((thread, urls))


def _browser_lang() -> str:
    return "ko" if str(navigator.language or "").lower().startswith("ko") else "en"


threading.Thread.start = _start_thread
requests.get = _get
map_views._download = _map_download
i18n.system_lang = _browser_lang
alerts.DEV = False  # exe 가 아니어도 개발용 정보를 화면에 내지 않음
editor.enabled = lambda: False  # 위치 편집 도구는 웹에 없음
_report_info = alerts.report_info
alerts.report_info = lambda: {**_report_info(), "windows": "web"}  # 브라우저 안에서는 Windows 판을 알 수 없음

from app import server, view_mode  # noqa: E402  (위에서 바꿔 끼운 뒤에 불러옴)

server.app.config["RB_WEB"] = True  # 화면을 웹에 맞춰 그림
_client = server.app.test_client()


@server.app.context_processor
def _web_assets():
    """화면의 정적 파일과 아이콘은 현재 폴더 기준으로, 작업자와 같은 묶음 번호를 붙여 읽는다."""
    def url_for(endpoint, **values):
        path = server.app.url_for(endpoint, **values)
        if endpoint in ("static", "favicon"):
            return f".{path}{location.search}"
        return path

    return {"url_for": url_for}


def boot_urls() -> str:
    """켤 때 미리 받아 둘 주소 (저장본이 없는 것만)"""
    urls = []
    try:
        chosen = tarkov_api.DEV_MODES[settings.load()["last_mode"]]  # 고른 게임 모드의 데이터도 한꺼번에
    except settings.DataReadError:
        chosen = "pve"
    for dev in dict.fromkeys(("pve", chosen)):
        if not tarkov_api._all_saved(dev):
            urls += _data_urls(dev)
    if not _views_saved():
        urls.append(map_views.VIEWS_URL)
    return json.dumps(urls)


def records_changed() -> None:
    """다른 탭이 기록을 바꿔 새로 불러온 뒤: 메모리에 들고 있던 것을 버림"""
    raid_pick._data = None
    report_log._data = None


def storage_state(loaded: bool, saved: bool) -> None:
    """브라우저 저장소를 못 읽었거나 못 썼으면 앱의 기존 알림(SAVE-01/02)을 켠다"""
    marker = Path("raidbriefer.web.storage")
    for failed, names in ((not loaded, settings._failed_reads), (not saved, settings._failed_writes)):
        if failed:
            names.add(marker)
        else:
            names.discard(marker)


def save_failed_body() -> str:
    """저장 실패 응답 내용. 윈도 앱(server.py 의 SaveWriteError 처리)과 같은 모양"""
    return json.dumps({"error": str(settings.SaveWriteError())})


# ---------- 게임 폴더 연결 ----------
LOGS = Path("/rbgame/Logs")  # web/logs.js 의 LOG_ROOT
_linked = False
_watch = None  # map_watch.watch_steps
_progress = None  # 로그 읽는 중 숫자를 화면에 알리는 함수 (worker.js)

_game_logs_dir = settings.logs_dir
settings.logs_dir = lambda: LOGS if _linked else _game_logs_dir()


# 색인은 파일 이름·크기·수정 시각으로 '안 바뀜'을 판단. 가상 폴더의 만든 시각·파일 번호는 열 때마다 달라서 뺌
_scan_folder_files = quest_log._scan_folder_files


def _stable_scan(folder):
    return tuple([(path, (sig[0], sig[1], 0, 0)) for path, sig in group] for group in _scan_folder_files(folder))


quest_log._scan_folder_files = _stable_scan

_advance = quest_log._advance_log_reading


def _advance_and_tell():
    _advance()
    now = quest_log.log_reading()
    if _progress and now:
        _progress(now["done"], now["total"])


quest_log._advance_log_reading = _advance_and_tell


# 못 읽은 로그가 남아 있으면 조회를 '불완전'으로 → 프레스티지 판단으로 기록을 지우지 않음 (progress.py)
_missing = None  # web/logs.js 의 incomplete
_prestige_status = quest_log.prestige_status


def _web_prestige_status(mode: str = "pve"):
    when, complete = _prestige_status(mode)
    return when, complete and not (_missing and _missing())


quest_log.prestige_status = _web_prestige_status


# 로그를 다 못 읽은 동안(연결 전 포함) 한 체크는 시각을 적어 둠 ("late"). 나중에 더 최근 초기화가 확인돼도
# 그 초기화보다 뒤에 한 체크는 남김. 윈도 앱의 progress.py 는 그대로
_read_progress = progress._read
_set_checks = progress.set_checks
_STAMP = "%Y-%m-%d %H:%M:%S"  # progress 의 초기화 기준과 같은 모양 (글자 비교 = 시각 비교)


def _web_read_progress(prestige=progress._AUTO_PRESTIGE, mode: str = "pve") -> dict:
    saved = settings.read_saved(progress.mode_file(mode), progress._valid_saved)
    data = _read_progress(prestige, mode)
    old = saved.get("prestige")
    if old is None or data.get("prestige") == old:
        return data
    kept = {}  # 초기화로 비워짐 → 그 뒤에 한 체크를 되살림
    for kind, times in saved.get("late", {}).items():
        for key, at in times.items():
            if at >= data["prestige"] and key in saved.get(kind, {}):
                data[kind][key] = saved[kind][key]
                kept.setdefault(kind, {})[key] = at
    if kept:
        data["late"] = kept
    return data


def _web_set_checks(kind: str, changes: dict, *, mode: str | None = None) -> dict:
    mode = progress._mode(mode)
    result = _set_checks(kind, changes, mode=mode)
    if not quest_log.reset_status(mode)[1]:
        with progress._lock:
            data = settings.read_saved(progress.mode_file(mode), progress._valid_saved)
            times = data.setdefault("late", {}).setdefault(kind, {})
            times.update({key: datetime.now().strftime(_STAMP) for key, value in changes.items() if value})
            progress._write(data, mode)
    return result


progress._read = _web_read_progress
progress.set_checks = _web_set_checks


def reread() -> None:
    """못 읽었던 파일이 들어옴 → 색인을 다시 맞춤 (저장해 둔 색인에서 바뀐 폴더만 다시 읽음)"""
    with quest_log._log_cache_lock:
        if quest_log._index_state is not None:
            quest_log._index_state.stop.set()
        quest_log._index_state = None
    server._invalidate_quests_cache()


# ---------- 내 위치 (스크린샷 파일 이름) ----------
SHOTS = Path("/rbgame/Shots")  # web/logs.js 의 SHOT_ROOT (이름·시각만 옮긴 빈 파일)
_shots = False


def shots(on: bool) -> None:
    global _shots
    _shots = bool(on)
    if not on:
        with shot_watch._lock:
            shot_watch._latest = None


def shot_names(names: str) -> str:
    """좌표가 든 이름만 (판단은 윈도 앱과 같은 parse_name)"""
    return json.dumps([name for name in json.loads(names) if shot_watch.parse_name(name)])


def shot_result(taken: float):
    """메뉴의 상태 줄용: 레이드 중에 처음 본 사진(수정 시각, 초)을 위치로 쓸 수 있는지.
    판단 기준은 shot_watch._tick 과 같음. 레이드가 아니면 None"""
    state = game_state.get()
    if state["status"] != "raid" or not state["since"]:
        return None
    if taken < state["since"] / 1000 - shot_watch.START_SLACK:
        return "before"
    return "late" if time.time() - taken > shot_watch.SHOW_SECONDS else "read"


def in_raid() -> bool:
    return game_state.get()["status"] == "raid"


def watch_step(command: str = "") -> str:
    """로그를 한 번 확인 (command "lobby" = [로비로]). 화면이 달라질 값을 돌려줌"""
    global _watch
    if not _linked:
        return ""
    try:
        if _watch is None:
            for info in tarkov_api.load("maps")["maps"].values():
                game_state._raid_minutes[info["id"]] = info.get("raidDuration")
            game_state._first_report = True
            _watch = map_watch.watch_steps(game_state._on_change)
            next(_watch)
        else:
            _watch.send(command or None)
    except Exception:
        _watch = None  # 다음 회차에 처음부터 (윈도의 game_state._run 과 같은 다시 시도)
        raise
    report_log.note_mode(map_watch.current_mode())
    # 가려진 탭이 다음 화면 요청 전에 로딩·모드 변경을 지나쳐도 직접 고르기를 끝낸다.
    view_mode.detect(web=True)
    if _shots:
        shot_watch._tick(folders=[SHOTS])  # 윈도의 shot_watch._run 과 같은 한 번
    position = shot_watch.latest()
    state = game_state.get()
    return json.dumps([state["status"], state["map_id"], state["since"], state["transit"], state["cancelled"],
                       state["pooled"], state["log_problem"], map_watch.current_mode(), quest_log.log_rev(),
                       map_watch.notification_problem(), position and position["id"]])


def link(progress, missing) -> None:
    """가상 폴더가 채워진 뒤: 지난 로그를 읽어 색인을 만들고(있으면 새 부분만) 감시를 시작"""
    global _linked, _watch, _progress, _missing
    _linked, _watch, _progress, _missing = True, None, progress, missing
    # 게임 켜짐은 알 수 없음 → 연결한 동안은 켜진 것으로 (끝난 뒤에는 [로비로])
    game_state._note_process(True)
    try:
        quest_log.prestige_status()
        watch_step()
    finally:
        _progress = None
        server._invalidate_quests_cache()


def unlink(forget: bool) -> None:
    """연결 끊기 (forget: 로그로 만든 색인도 지움). 직접 체크한 기록은 그대로"""
    global _linked, _watch, _missing
    _linked, _watch, _missing = False, None, None
    map_watch._set_mode(None)
    map_watch._reset_health()
    map_watch._check_notifications(None)
    game_state._on_change(map_watch.MapState())
    game_state._note_process(False)
    if forget:
        (paths.CACHE_DIR / "log_index.json").unlink(missing_ok=True)
    server._invalidate_quests_cache()


def request(method: str, url: str, body, mode: str = ""):
    """화면의 fetch 하나를 Flask 에 넘긴다 → (상태 번호, 내용 종류, 내용)"""
    _run_needed_jobs()
    response = _client.open(url, method=method, data=body, headers={"X-RB-Mode": mode} if mode else None,
                            content_type="application/json" if body is not None else None,
                            environ_overrides={"REMOTE_ADDR": "127.0.0.1"})
    try:
        return response.status_code, response.headers.get("Content-Type", ""), response.get_data()
    finally:
        response.close()


def job_urls() -> str:
    """다음에 할 뒤 일이 받아야 하는 주소. 할 일이 없으면 null"""
    return json.dumps(_jobs[0][1] if _jobs else None)


def run_job() -> None:
    if _jobs:
        thread, urls = _jobs.pop(0)
        try:
            thread.run()
        finally:
            for url in urls:
                _fetched.pop(url, None)
