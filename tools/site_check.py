"""홈페이지용 자료 검사. 다른 파일을 검사하려면 경로를 인자로 전달한다."""

import argparse
import json
import runpy
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MAX_NEWS_LINES = 3  # 임시값
MAX_EN_LINE_LENGTH = 30  # 임시값


def nonempty_text(value):
    return isinstance(value, str) and bool(value.strip())


def check(site, version, releases):
    if not isinstance(site, dict):
        return ["site.json의 최상위 값은 객체여야 합니다."]

    errors = []
    if type(site.get("schema")) is not int or site["schema"] != 1:
        errors.append("schema는 정수 1이어야 합니다.")

    if site.get("version") != version:
        errors.append(f"version은 app/version.py의 {version}과 같아야 합니다.")
    site_version = site.get("version")
    release = releases.get(site_version) if isinstance(site_version, str) else None
    if not isinstance(release, dict):
        errors.append("version이 data/release_notes.json에 없습니다.")
    elif not nonempty_text(site.get("date")) or site["date"] != release.get("date"):
        errors.append("date는 해당 버전의 배포일과 같아야 합니다.")

    download = site.get("download")
    if not isinstance(download, str) or not download.startswith(
        "https://github.com/QuinniLab/RaidBriefer/"
    ):
        errors.append("download는 RaidBriefer GitHub 주소로 시작해야 합니다.")

    webapp = site.get("webapp")
    if "webapp" not in site or (
        webapp is not None
        and not (isinstance(webapp, str) and webapp.startswith("https://quinnilab.dev/"))
    ):
        errors.append("webapp은 null 또는 https://quinnilab.dev/로 시작하는 주소여야 합니다.")

    intro = site.get("intro")
    news = site.get("news")
    for lang in ("en", "ko"):
        if not isinstance(intro, dict) or not nonempty_text(intro.get(lang)):
            errors.append(f"intro.{lang}은 비어 있지 않은 문자열이어야 합니다.")

        lines = news.get(lang) if isinstance(news, dict) else None
        if not isinstance(lines, list) or not 1 <= len(lines) <= MAX_NEWS_LINES:
            errors.append(f"news.{lang}은 1~{MAX_NEWS_LINES}줄이어야 합니다.")
            continue
        for index, line in enumerate(lines, 1):
            if not nonempty_text(line) or line.splitlines() != [line]:
                errors.append(f"news.{lang} {index}번째 줄은 비어 있지 않은 한 줄이어야 합니다.")
            elif lang == "en" and len(line) > MAX_EN_LINE_LENGTH:
                errors.append(
                    f"news.en {index}번째 줄: {len(line)}자 "
                    f"(최대 {MAX_EN_LINE_LENGTH}자)"
                )
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, nargs="?", default=ROOT / "data/site.json")
    args = parser.parse_args()
    try:
        site = json.loads(args.path.read_text(encoding="utf-8"))
        releases = json.loads((ROOT / "data/release_notes.json").read_text(encoding="utf-8"))
        if not isinstance(releases, dict):
            raise ValueError("release_notes.json의 최상위 값은 객체여야 합니다.")
        version = runpy.run_path(str(ROOT / "app/version.py"))["VERSION"]
    except (OSError, ValueError, SyntaxError, KeyError) as exc:
        print(f"site_check: 검사 자료 읽기 실패 ({exc})")
        return 1

    errors = check(site, version, releases)
    for error in errors:
        print(f"site_check: {error}")
    if errors:
        return 1
    print("site_check: 문제 없음")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
