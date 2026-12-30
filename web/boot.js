// 웹에서 처음 열리는 화면: 파이썬 작업자를 켜고, 준비되면 앱 화면을 그대로 그린다.
// 앱 화면의 fetch("/api/…"), fetch("/map-svg/…") 는 작업자에게 넘긴다 (화면 코드는 윈도 앱과 같음).
(() => {
  "use strict";
  const BOOT = window.RB_BOOT; // build_web.py 가 index.html 에 넣은 글자·파일 목록
  const texts = BOOT.texts[(navigator.language || "").toLowerCase().startsWith("ko") ? "ko" : "en"];
  const byId = (id) => document.getElementById(id);
  document.documentElement.lang = texts.lang;
  byId("boot-title").textContent = texts.loading;
  byId("boot-note").textContent = texts.firstNote;
  byId("boot-retry").textContent = texts.retry;
  byId("boot-retry").addEventListener("click", () => location.reload());

  const base = location.pathname.replace(/[^/]*$/, ""); // 어느 하위 경로에 놓아도 그 자리 기준
  const worker = new Worker(`worker.js?v=${BOOT.build}`);
  const waiting = new Map();
  let nextId = 0;

  function call(method, url, body, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
      const id = ++nextId;
      waiting.set(id, resolve);
      signal?.addEventListener("abort", () => {
        waiting.delete(id);
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
      // 화면이 보여 주는 게임 모드도 같이 (server.py require_page_mode)
      worker.postMessage({ id, method, url, body, mode: document.documentElement.dataset.mode });
    });
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => (typeof input === "string" && /^\/(api|map-svg)\//.test(input)
    ? call(init.method || "GET", input, init.body, init.signal)
    : realFetch(input, init));

  // 켜는 동안 한 단계(파이썬 → 모듈 → 앱 파일 → 정보)가 이 시간 안에 안 끝나면 '다시 시도'.
  // 작업자 안의 받기(importScripts·Pyodide)는 제한 시간을 걸 수 없어 여기서 지켜본다.
  // 첫 단계 약 6MB 를 0.3Mbps 로 받아도 되는 값
  const STEP_LIMIT_MS = 180000;
  let watchdog = null;
  function watch() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      worker.terminate();
      failed();
    }, STEP_LIMIT_MS);
  }

  function failed() {
    clearTimeout(watchdog);
    if (!byId("boot-title")) return;
    byId("boot-title").textContent = texts.loadFailed;
    byId("boot-note").textContent = "";
    byId("boot-bar").hidden = true;
    byId("boot-retry").hidden = false;
  }

  async function showApp() {
    const res = await call("GET", "/");
    if (!res.ok) return failed();
    const html = await res.text();
    document.open(); // window 는 그대로라 위의 fetch 연결이 남음
    document.write(html);
    document.close();
  }

  worker.onerror = failed;
  worker.onmessage = ({ data }) => {
    if (data.type === "progress") {
      watch();
      byId("boot-bar")?.setAttribute("value", String(data.step));
    } else if (data.type === "ready") {
      clearTimeout(watchdog);
      showApp().catch(failed);
    } else if (data.type === "failed") {
      failed();
    } else if (data.type === "reply") {
      const resolve = waiting.get(data.id);
      if (!resolve) return;
      waiting.delete(data.id);
      // 다른 탭에서 게임 모드를 바꿈 → 이 응답은 버리고 새 모드로 다시 (server.py require_page_mode)
      if (data.status === 409 && new TextDecoder().decode(data.body).includes('"mode_changed"')) {
        try { sessionStorage.setItem("raidbriefer-mode-moved", document.documentElement.dataset.mode); } catch (error) { /* 안내만 빠짐 */ }
        location.reload();
        return;
      }
      resolve(new Response(data.body, { status: data.status, headers: { "Content-Type": data.contentType || "" } }));
    }
  };
  watch(); // 작업자 파일 자체가 안 오는 경우까지
  worker.postMessage({ type: "boot", base, wheels: BOOT.wheels });
})();
