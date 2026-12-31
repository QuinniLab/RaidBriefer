"""웹 버전 묶음 만들기: dist/web/ 에 올리면 되는 정적 파일.

실행:          .venv\\Scripts\\python.exe -X utf8 tools\\build_web.py
로컬에서 보기: .venv\\Scripts\\python.exe -X utf8 tools\\build_web.py --serve
               → http://localhost:8774/RaidBriefer/  (끝내려면 Ctrl+C)

파이썬(Pyodide)은 켤 때 jsDelivr 에서 받고, Flask 등은 여기서 받아 함께 올린다 (버전·지문 고정).
"""

import base64
import gzip
import hashlib
import html
import io
import json
import shutil
import sys
import urllib.request
import zipfile
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
OUT = ROOT / "dist" / "web"
WHEEL_CACHE = ROOT / "build" / "web_wheels"
BASE_PATH = "/RaidBriefer/"
PORT = 8774

# Pyodide 0.28.3 에 없는 것 (있는 것은 web/worker.js 의 PACKAGES). Windows 개발 환경과 같은 버전
PYPI = "https://files.pythonhosted.org/packages/"
WHEELS = {
    "flask-3.1.3-py3-none-any.whl": (
        "7f/9c/34f6962f9b9e9c71f6e5ed806e0d0ff03c9d1b0b2340088a0cf4bce09b18",
        "f4bcbefc124291925f1a26446da31a5178f9483862233b23c0c96a20701f670c"),
    "werkzeug-3.1.9-py3-none-any.whl": (
        "a1/38/df03f564f43cec2684823f3cccae1a652ee7face1cbaa76fb223096e64d7",
        "6392e50c78460ba618e5b21f08a71f59c99ce99cdc6cf6e3dd7e6ccca8754fab"),
    "blinker-1.9.0-py3-none-any.whl": (
        "10/cb/f2ad4230dc2eb1a74edf38f1a38b9b52277f75bef262d8908e60d957e13c",
        "ba0efaa9080b619ff2f3459d1d500c57bddea4a6b424b60a91141db6fd2f08bc"),
    "itsdangerous-2.2.0-py3-none-any.whl": (
        "04/96/92447566d16df59b2a776c0fb82dbc4d9e07cd95062562af01e408583fc4",
        "c6242fc49e35958c8b15141343aa660db5fc54d4f13a1db01a3f5891b98700ef"),
}
# 파이썬이 읽는 파일만 (data/site.json 은 홈페이지용이라 넣지 않음)
APP_FILES = ("app/*.py", "app/i18n/*.json", "app/templates/*.html", "data/corrections.json",
             "data/ko_overrides.json", "data/release_notes.json", "data/story/*.json", "data/guides/*.json")
BOOT_KEYS = ("backToSite", "loading", "firstNote", "loadFailed", "retry", "reading")


def wheel(name: str) -> bytes:
    folder, digest = WHEELS[name]
    path = WHEEL_CACHE / name
    if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        with urllib.request.urlopen(f"{PYPI}{folder}/{name}", timeout=60) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise SystemExit(f"지문이 다름: {name}")
        WHEEL_CACHE.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return path.read_bytes()


def app_zip() -> bytes:
    buffer = io.BytesIO()
    files = sorted({path for pattern in APP_FILES for path in ROOT.glob(pattern)})
    files.append(WEB / "bridge.py")
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in files:
            name = "bridge.py" if path.parent == WEB else path.relative_to(ROOT).as_posix()
            # 같은 내용이면 같은 묶음이 되게 시각은 고정
            info = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, path.read_bytes())
    return buffer.getvalue()


def boot_texts() -> dict:
    out = {}
    for lang in ("ko", "en"):
        words = json.loads((ROOT / "app" / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))["web"]
        out[lang] = {"lang": lang, **{key: words[key] for key in BOOT_KEYS}}
        out[lang]["link"] = {key: words["link"][key] for key in (
            "reconnect", "permissionGame", "permissionShots", "permissionBoth", "permissionBody", "retryPermission")}
    return out


def build() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)  # 이 도구가 만든 폴더만 (dist 의 exe 묶음은 건드리지 않음)
    OUT.mkdir(parents=True)
    (OUT / "app.zip").write_bytes(app_zip())
    # Pyodide 가 주소 끝의 .whl 이름으로 패키지를 알아보므로 지문은 폴더에 붙인다.
    wheels = []
    for name, (_, digest) in WHEELS.items():
        path = Path("wheels") / digest[:12] / name
        (OUT / path).parent.mkdir(parents=True, exist_ok=True)
        (OUT / path).write_bytes(wheel(name))
        wheels.append("./" + path.as_posix())
    shutil.copytree(ROOT / "app" / "static", OUT / "static")
    # 화면의 아이콘 주소(favicon.ico·svg)는 윈도에서는 서버가 답하는 것 → 같은 이름의 파일로 놓음
    shutil.copyfile(ROOT / "app" / "static" / "icons" / "RaidBriefer.ico", OUT / "favicon.ico")
    shutil.copyfile(ROOT / "app" / "static" / "icons" / "favicon.svg", OUT / "favicon.svg")
    for name in ("LICENSE", "NOTICE.md"):
        shutil.copyfile(ROOT / name, OUT / name)
    # 웹 설치 아이콘은 app/static/icons/favicon.svg 를 크기별 PNG 로 변환한 것
    for name in ("manifest.webmanifest", "icon-192.png", "icon-512.png"):
        shutil.copyfile(WEB / name, OUT / name)
    for name in ("boot.js", "worker.js", "logs.js"):
        text = (WEB / name).read_text(encoding="utf-8")
        (OUT / name).write_text(text, encoding="utf-8", newline="\n")
    # 그림이나 CSS 만 바뀌어도 모든 화면 파일이 새 주소를 쓰도록 완성된 파일 기준으로 계산한다.
    page = (WEB / "index.html").read_text(encoding="utf-8")
    digest = hashlib.sha256(page.encode("utf-8"))
    for path in sorted(OUT.rglob("*")):
        if path.is_file():
            digest.update(path.relative_to(OUT).as_posix().encode("utf-8"))
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    build_id = digest.hexdigest()[:12]
    boot = {"build": build_id, "wheels": wheels, "texts": boot_texts()}
    # 스크립트를 못 읽는 브라우저에서도 돌아갈 수 있게 링크 글자를 미리 넣는다.
    page = page.replace("{{BACK_TO_SITE}}", html.escape(boot["texts"]["en"]["backToSite"]))
    page = page.replace("{{BOOT}}", json.dumps(boot, ensure_ascii=False).replace("<", "\\u003c"))
    # 상대 주소가 틀리면 외부 JS도 못 읽으므로, 주소 보정과 시작 정보가 든 첫 스크립트만 해시로 허용한다.
    page = page.replace("{{BUILD}}", build_id)
    script = page.split("<script>", 1)[1].split("</script>", 1)[0]
    boot_hash = base64.b64encode(hashlib.sha256(script.encode("utf-8")).digest()).decode("ascii")
    (OUT / "index.html").write_text(page.replace("{{BOOT_HASH}}", boot_hash), encoding="utf-8", newline="\n")
    total = sum(path.stat().st_size for path in OUT.rglob("*") if path.is_file())
    print(f"dist/web 만들기 끝: {total / 1e6:.1f} MB, 묶음 번호 {build_id}")


class Handler(SimpleHTTPRequestHandler):
    """dist/web 을 하위 경로에 놓은 것처럼 보여 주는 로컬 시험 서버 (압축·바뀜 확인은 일반 정적 호스팅처럼)"""

    protocol_version = "HTTP/1.1"
    TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
             ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml",
             ".webmanifest": "application/manifest+json",
             ".png": "image/png", ".ico": "image/x-icon", ".md": "text/plain; charset=utf-8"}

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == BASE_PATH.rstrip("/"):
            self.send_response(301)
            self.send_header("Location", BASE_PATH)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        file = None
        if path.startswith(BASE_PATH):
            file = (OUT / (path[len(BASE_PATH):] or "index.html")).resolve()
        if file is None or not file.is_relative_to(OUT.resolve()) or not file.is_file():
            self.send_error(404)
            return
        body = file.read_bytes()
        etag = '"' + hashlib.sha1(body).hexdigest() + '"'
        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        packed = file.suffix in (".html", ".js", ".css", ".json", ".svg") and "gzip" in self.headers.get("Accept-Encoding", "")
        if packed:
            body = gzip.compress(body, 6)
        self.send_response(200)
        self.send_header("Content-Type", self.TYPES.get(file.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("ETag", etag)
        self.send_header("Cache-Control", "no-cache")
        if packed:
            self.send_header("Content-Encoding", "gzip")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        if args and str(args[1] if len(args) > 1 else "").startswith(("4", "5")):
            super().log_message(format, *args)


if __name__ == "__main__":
    build()
    if "--serve" in sys.argv:
        port = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else PORT
        print(f"http://localhost:{port}{BASE_PATH}  (끝내려면 Ctrl+C)", flush=True)
        ThreadingHTTPServer(("127.0.0.1", port), partial(Handler, directory=str(OUT))).serve_forever()
