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

  // ---------- 게임 폴더 연결 (읽기 전용). 화면 쪽 모양은 app/static/topbar.js ----------
  const FORGOTTEN_KEY = "raidbriefer.web.forgotten"; // 끊었는데 손잡이를 못 지웠을 때의 표시
  const FOLDER_DB = "raidbriefer.web.folder"; // 고른 폴더 손잡이만 (기록 저장소와 따로)
  const link = {
    state: typeof window.showDirectoryPicker === "function" ? "off" : "unsupported",
    error: "", done: 0, total: 0, since: 0, diskReads: 0,
  };
  let folder = null;
  function setLink(changes) {
    Object.assign(link, changes);
    window.dispatchEvent(new CustomEvent("rb-link"));
  }

  function folderStore(mode, work) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(FOLDER_DB, 1);
      open.onupgradeneeded = () => open.result.createObjectStore("handles");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        try {
          const tx = open.result.transaction("handles", mode);
          const req = work(tx.objectStore("handles"));
          tx.oncomplete = () => { open.result.close(); resolve(req.result); };
          tx.onerror = tx.onabort = () => { open.result.close(); reject(tx.error); };
        } catch (error) {
          open.result.close();
          reject(error); // 바로 난 오류도 알림 (안 그러면 끝없이 기다림)
        }
      };
    });
  }

  function command(type, handle) {
    return new Promise((resolve) => {
      const id = ++nextId;
      waiting.set(id, resolve);
      worker.postMessage({ type, id, handle });
    });
  }

  async function connect(handle) {
    setLink({ state: "reading", error: "", done: 0, total: 0, since: Date.now() });
    const { result, diskReads } = await command("link", handle);
    if (result === "ok") {
      folder = handle;
      try {
        await folderStore("readwrite", (s) => s.put(handle, "game"));
        localStorage.removeItem(FORGOTTEN_KEY);
      } catch (error) {
        console.error(error); // 다음에 다시 골라야 할 뿐
      }
      setLink({ state: "on", diskReads });
    } else {
      setLink({ state: folder ? "permission" : "off", error: result });
    }
  }

  window.rbLink = {
    view: () => ({ ...link }),
    // [자동 전환 켜기]: 반드시 버튼을 누른 그 순간에 불러야 폴더 고르기 창이 뜸
    async pick() {
      if (link.state === "reading" || link.state === "unsupported") return;
      let handle;
      try {
        handle = await window.showDirectoryPicker({ id: "raidbriefer-game", mode: "read" });
      } catch (error) {
        if (error.name !== "AbortError") setLink({ error: "denied" }); // 취소는 그대로
        return;
      }
      await connect(handle);
    },
    async reconnect() {
      if (link.state !== "permission" || !folder) return;
      let granted = "denied";
      try {
        granted = await folder.requestPermission({ mode: "read" });
      } catch (error) {
        console.error(error);
      }
      if (granted !== "granted") return setLink({ error: "denied" });
      await connect(folder);
    },
    async disconnect() {
      await command("unlink");
      try {
        await folderStore("readwrite", (s) => s.delete("game"));
      } catch (error) {
        console.error(error);
        try {
          localStorage.setItem(FORGOTTEN_KEY, "1"); // 저장본이 남아도 다음에 연결하지 않게
        } catch (again) {
          console.error(again);
          return setLink({ state: "permission", error: "forget" }); // 끊겼다고 말하지 않음
        }
      }
      folder = null;
      setLink({ state: typeof window.showDirectoryPicker === "function" ? "off" : "unsupported", error: "" });
    },
    lobby: () => command("lobby"),
  };

  // 지난번에 고른 폴더: 허락이 남아 있으면 화면을 그리기 전에 연결, 아니면 [다시 연결]
  async function restoreFolder() {
    if (link.state === "unsupported") return;
    try {
      if (localStorage.getItem(FORGOTTEN_KEY)) return;
      const handle = await folderStore("readonly", (s) => s.get("game"));
      if (!handle) return;
      folder = handle;
      if (await handle.queryPermission({ mode: "read" }) !== "granted") return setLink({ state: "permission" });
      await connect(handle);
    } catch (error) {
      console.error(error);
    }
  }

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
    await restoreFolder();
    clearTimeout(watchdog);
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
      showApp().catch(failed);
    } else if (data.type === "failed") {
      failed();
    } else if (data.type === "reading") {
      if (byId("boot-title")) { // 화면을 그리기 전: 로딩 화면에 숫자
        watch();
        byId("boot-title").textContent = texts.reading;
        byId("boot-note").textContent = data.total ? `${data.done} / ${data.total}` : "";
      }
      setLink({ done: data.done, total: data.total });
    } else if (data.type === "changed") {
      window.dispatchEvent(new CustomEvent("rb-log-changed"));
    } else if (data.type === "lost") {
      setLink({ state: folder ? "permission" : "off", error: data.reason === "NotAllowedError" ? "" : "failed" });
    } else if (data.type === "done") {
      const resolve = waiting.get(data.id);
      waiting.delete(data.id);
      resolve?.(data);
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
