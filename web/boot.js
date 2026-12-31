// 웹에서 처음 열리는 화면: 파이썬 작업자를 켜고, 준비되면 앱 화면을 그대로 그린다.
// 앱 화면의 fetch("/api/…"), fetch("/map-svg/…") 는 작업자에게 넘긴다 (화면 코드는 윈도 앱과 같음).
(() => {
  "use strict";
  const BOOT = window.RB_BOOT; // build_web.py 가 index.html 에 넣은 글자·파일 목록
  const texts = BOOT.texts[(navigator.language || "").toLowerCase().startsWith("ko") ? "ko" : "en"];
  const byId = (id) => document.getElementById(id);
  document.documentElement.lang = texts.lang;
  byId("boot-back").textContent = texts.backToSite;
  byId("boot-title").textContent = texts.loading;
  byId("boot-note").textContent = texts.firstNote;
  byId("boot-retry").textContent = texts.retry;
  byId("boot-retry").addEventListener("click", () => location.reload());

  // document.open()은 창의 이벤트도 지운다. 설치 제안은 보관하고 새 화면에서도 다시 듣는다.
  function watchInstall() {
    window.addEventListener("beforeinstallprompt", (event) => {
      event.preventDefault();
      window.rbInstallPrompt = event;
      window.dispatchEvent(new CustomEvent("rb-install"));
    });
    window.addEventListener("appinstalled", () => {
      window.rbInstallPrompt = null;
      window.dispatchEvent(new CustomEvent("rb-install"));
    });
  }
  watchInstall();

  let watchdog = null;
  let worker;
  try {
    worker = new Worker(`./worker.js?v=${BOOT.build}`);
  } catch (error) {
    failed();
    return;
  }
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
    error: "", done: 0, total: 0, since: 0, diskReads: 0, requesting: false,
    shots: "off", shotsError: "", // 내 위치(스크린샷 폴더): off / permission / on
    shotsInfo: null, lastShot: null, // 메뉴의 상태 줄: {folder, count, at}, {at, result, drawnAt}
  };
  const LAST_SHOT_KEY = "raidbriefer.web.lastShot"; // 새로고침 뒤에도 마지막 결과를 보여 줌
  try {
    link.lastShot = JSON.parse(localStorage.getItem(LAST_SHOT_KEY));
  } catch (error) { /* 상태 줄만 비어 있음 */ }
  function setLastShot(lastShot) {
    try {
      if (lastShot) localStorage.setItem(LAST_SHOT_KEY, JSON.stringify(lastShot));
      else localStorage.removeItem(LAST_SHOT_KEY);
    } catch (error) { /* 새로고침하면 사라질 뿐 */ }
    setLink({ lastShot });
  }
  const sameShot = (at) => link.lastShot && Math.abs(link.lastShot.at - at) < 1000;
  const wasDrawn = () => ["drawn", "hidden"].includes(link.lastShot.result);
  // 마지막 사진의 결과를 적음. 한 번 지도에 그린 사진은 '못 그린 이유'로 덮지 않음. drawnAt = 마지막으로 그린 사진
  function noteShot(at, result) {
    const drawn = result === "drawn" || result === "hidden";
    if (sameShot(at) && (link.lastShot.result === result || (wasDrawn() && !drawn))) return;
    setLastShot({ at, result, drawnAt: drawn ? at : link.lastShot?.drawnAt });
  }

  const SHOTS_FORGOTTEN_KEY = "raidbriefer.web.shotsForgotten";
  let folder = null;
  let shotsFolder = null;
  const setShots = (shots, shotsError = "") => setLink({ shots, shotsError });
  function setLink(changes) {
    Object.assign(link, changes);
    window.dispatchEvent(new CustomEvent("rb-link"));
  }

  function permissionTitle() {
    if (link.state === "permission") return link.shots === "permission" ? "permissionBoth" : "permissionGame";
    return link.shots === "permission" ? "permissionShots" : "";
  }

  byId("boot-reconnect").textContent = texts.link.reconnect;
  byId("boot-reconnect").addEventListener("click", () => window.rbLink.reconnect());
  byId("boot-hint").textContent = texts.link.permissionBody;
  byId("boot-denied").textContent = texts.link.retryPermission;
  window.addEventListener("rb-link", () => {
    const title = permissionTitle();
    byId("boot-permission").hidden = !title || !byId("boot-retry").hidden;
    if (!title) return;
    byId("boot-folder").textContent = texts.link[title];
    byId("boot-reconnect").disabled = link.requesting;
    byId("boot-denied").hidden = link.error !== "denied" && link.shotsError !== "denied";
  });

  function folderStore(mode, work) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(FOLDER_DB, 1);
      open.onupgradeneeded = () => open.result.createObjectStore("handles");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        try {
          const tx = open.result.transaction("handles", mode);
          const req = work(tx.objectStore("handles"));
          tx.oncomplete = () => {
            open.result.close();
            resolve(Array.isArray(req) ? req.map((item) => item.result) : req.result);
          };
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

  // fresh = 게임 폴더를 새로 고름 → 새 연결 번호 (옛 연결에 저장한 스크린샷 폴더는 되살리지 않음)
  async function connect(handle, fresh = false) {
    setLink({ state: "reading", error: "", done: 0, total: 0, since: Date.now() });
    const { result, diskReads } = await command("link", handle);
    if (result === "ok") {
      folder = handle;
      try {
        await folderStore("readwrite", (s) => {
          if (fresh) s.put(crypto.randomUUID(), "gameId");
          return s.put(handle, "game");
        });
        localStorage.removeItem(FORGOTTEN_KEY);
      } catch (error) {
        console.error(error); // 다음에 다시 골라야 할 뿐
      }
      setLink({ state: "on", diskReads });
    } else {
      setLink({ state: folder ? "permission" : "off", error: result });
    }
  }

  // ---------- 스크린샷 폴더 (게임 폴더와 따로, 파일 이름·시각만) ----------
  async function useShots(handle, fresh = false) {
    const { result } = await command("shots", handle);
    if (result !== "ok") return setShots(link.shots, result);
    shotsFolder = handle;
    if (fresh) setLastShot(null); // 새로 고른 폴더
    try {
      const gameId = await folderStore("readonly", (s) => s.get("gameId")) ?? "";
      await folderStore("readwrite", (s) => s.put({ handle, gameId }, "shots"));
      localStorage.removeItem(SHOTS_FORGOTTEN_KEY);
    } catch (error) {
      console.error(error); // 다음에 다시 골라야 할 뿐
    }
    setShots("on");
  }

  async function hasRead(handle) {
    if (!handle) return false;
    try {
      return await handle.queryPermission({ mode: "read" }) === "granted";
    } catch (error) {
      console.error(error);
      return false;
    }
  }

  async function requestRead(handle) {
    try {
      if (await handle.requestPermission({ mode: "read" }) === "granted") return true;
    } catch (error) {
      // 두 번째 요청에 새 클릭이 필요한 브라우저도 있다.
    }
    // 첫 창에서 두 폴더를 함께 허용했다면 다시 누를 필요가 없다.
    return hasRead(handle);
  }

  // 뒤로 가기로 메모리에 남은 화면을 복원하면 시작 코드가 다시 돌지 않는다.
  async function checkRestoredPage(event) {
    if (!event.persisted || link.requesting) return;
    const game = link.state === "on" && folder;
    const shots = link.shots === "on" && shotsFolder;
    const [gameOk, shotsOk] = await Promise.all([hasRead(game), hasRead(shots)]);
    const changes = {};
    if (game && game === folder && !gameOk) changes.state = "permission";
    if (shots && shots === shotsFolder && !shotsOk) changes.shots = "permission";
    if (Object.keys(changes).length) setLink(changes);
  }
  window.addEventListener("pageshow", checkRestoredPage);

  window.rbLink = {
    // [내 위치 보기 켜기]: 게임 폴더를 연결한 뒤에만 보이는 버튼. 누른 그 순간에 불러야 창이 뜸
    async shotsPick() {
      let handle;
      try {
        handle = await window.showDirectoryPicker({ id: "raidbriefer-shots", mode: "read", startIn: "documents" });
      } catch (error) {
        if (error.name !== "AbortError") setShots(link.shots, "denied");
        return;
      }
      await useShots(handle, true);
    },
    shotsReconnect() {
      return this.reconnect();
    },
    async shotsOff() {
      await command("shotsOff");
      try {
        await folderStore("readwrite", (s) => s.delete("shots"));
      } catch (error) {
        console.error(error);
        try {
          localStorage.setItem(SHOTS_FORGOTTEN_KEY, "1");
        } catch (again) {
          console.error(again);
          return setShots("permission", "forget"); // 껐다고 말하지 않음
        }
      }
      shotsFolder = null;
      setLastShot(null);
      setShots("off");
    },
    // 지도가 위치 표시를 실제로 그림 (app/static/map.js). window 이벤트는 화면을 다시 쓸 때(showApp) 지워져 직접 부름
    shotDrawn(at) {
      if (sameShot(at) && wasDrawn()) return; // 지도를 다시 그릴 때마다 오는 것
      noteShot(at, document.hidden ? "hidden" : "drawn");
    },
    // 위치를 받고도 안 그린 이유 (map.js)
    shotSkipped: (at, why) => noteShot(at, why),
    // 읽은 사진을 그리기 전에 레이드가 끝남 (map.js)
    raidOver() {
      if (link.lastShot?.result === "read") noteShot(link.lastShot.at, "ended");
    },
    async shotsLook() {
      if (link.shots !== "on") return;
      const { result } = await command("shotsLook");
      setLink({ shotsInfo: result });
    },
    view: () => ({ ...link, permissionTitle: permissionTitle() }),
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
      await connect(handle, true);
    },
    async reconnect() {
      if (link.requesting || !permissionTitle()) return;
      const game = link.state === "permission" && folder;
      const shots = link.shots === "permission" && shotsFolder;
      setLink({ requesting: true });
      try {
        // 클릭 직후에 두 허락부터 이어서 묻는다. 로그 읽기나 저장을 기다리면 클릭 효력이 끝난다.
        if (game && !await requestRead(game)) return setLink({ error: "denied" });
        if (shots) {
          if (await requestRead(shots)) await useShots(shots);
          else setShots("permission", "denied");
        }
        // 게임 기록을 읽는 중에도 남은 스크린샷 권한은 다시 요청할 수 있게 한다.
        if (game) return connect(game);
      } finally {
        setLink({ requesting: false });
      }
    },
    async disconnect() {
      if (shotsFolder) await this.shotsOff(); // 게임 폴더를 끊으면 내 위치도 끔
      await command("unlink");
      try {
        await folderStore("readwrite", (s) => {
          s.delete("gameId");
          return s.delete("game");
        });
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
      shotsFolder = null;
      setShots("off"); // 스크린샷 저장본을 못 지웠어도 연결 번호가 없어져 다시 켜지지 않음
      setLink({ state: typeof window.showDirectoryPicker === "function" ? "off" : "unsupported", error: "" });
    },
    lobby: () => command("lobby"),
  };

  // 파이썬 준비와 동시에 저장된 폴더 둘과 연결 번호를 한 번에 읽는다.
  // 작업자는 준비가 끝나야 명령을 처리하지만, 허락 안내와 요청은 바로 할 수 있다.
  async function restoreFolder() {
    if (link.state === "unsupported") return;
    try {
      if (localStorage.getItem(FORGOTTEN_KEY)) return;
      const [game, saved, gameId] = await folderStore("readonly", (s) => [
        s.get("game"), s.get("shots"), s.get("gameId"),
      ]);
      if (!game) return;
      folder = game;
      if (!localStorage.getItem(SHOTS_FORGOTTEN_KEY) && saved?.gameId === (gameId ?? "")) {
        shotsFolder = saved.handle;
      }
      const [gameOk, shotsOk] = await Promise.all([hasRead(game), hasRead(shotsFolder)]);
      setLink({
        state: gameOk ? "reading" : "permission",
        shots: shotsFolder && !shotsOk ? "permission" : "off",
      });
      if (shotsOk) await useShots(shotsFolder);
      if (gameOk) await connect(game);
    } catch (error) {
      console.error(error);
    }
  }

  // 켜는 동안 한 단계(파이썬 → 모듈 → 앱 파일 → 정보)가 이 시간 안에 안 끝나면 '다시 시도'.
  // 작업자 안의 받기(importScripts·Pyodide)는 제한 시간을 걸 수 없어 여기서 지켜본다.
  // 첫 단계 약 6MB 를 0.3Mbps 로 받아도 되는 값
  const STEP_LIMIT_MS = 180000;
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
    byId("boot-permission").hidden = true;
    byId("boot-retry").hidden = false;
  }

  async function showApp() {
    await restoring;
    clearTimeout(watchdog);
    // 새 탭·주소로 다시 방문하면 로그를 따르고, 모드 전환 등 새로고침은 직접 고른 모드를 유지한다.
    const reload = performance.getEntriesByType("navigation")[0]?.type === "reload";
    const res = await call("GET", reload ? "/" : "/?visit=1");
    if (!res.ok) return failed();
    const html = await res.text();
    document.open(); // window 는 그대로라 위의 fetch 연결이 남음
    watchInstall();
    window.addEventListener("pageshow", checkRestoredPage);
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
    } else if (data.type === "tick") {
      window.dispatchEvent(new CustomEvent("rb-tick"));
    } else if (data.type === "shot") {
      if (!(sameShot(data.at) && link.lastShot.result !== "read")) noteShot(data.at, data.result); // 화면이 먼저 적었으면 그대로
    } else if (data.type === "shotsLost") {
      const denied = data.reason === "NotAllowedError";
      setShots(denied ? "permission" : "off", denied ? "" : "no_shots");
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
  worker.postMessage({ type: "boot", wheels: BOOT.wheels });
  const restoring = restoreFolder();
})();
