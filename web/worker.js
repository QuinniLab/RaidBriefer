// 파이썬(Pyodide)을 돌리는 작업자(Web Worker). 화면(boot.js)이 보낸 요청을 app.server 에 넘기고,
// 기록·저장본은 브라우저 저장소(IndexedDB)에 남긴다.
"use strict";

const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.28.3/full/";
const PACKAGES = ["requests", "jinja2", "markupsafe", "click"]; // Pyodide 0.28.3 에 고정된 버전
const DB_NAME = "raidbriefer.web.files"; // 홈페이지와 같은 출처여도 겹치지 않는 이름
const LOCK_NAME = "raidbriefer.web.files";
const ROOT = "/rb";
const FOLDERS = ["user_data", "cache"]; // 새로고침 뒤에도 남길 폴더 (user_data 먼저 저장)
const WATCH_MS = 1000; // 윈도 앱의 로그 확인 간격과 같음. 가려진 탭에서도 작업자 타이머는 늦어지지 않음
const version = self.location.search; // boot.js 가 작업자 주소에 붙인 묶음 번호
importScripts(`./logs.js${version}`);

let py = null;
let bridge = null;
let db = null;
let locks = null;
let loaded = true; // 저장소를 읽었는지. 못 읽었으면 절대 쓰지 않음 (빈 기록으로 덮지 않게)
const known = new Map(); // 경로 → {stamp, data, mtime}: 저장소와 같다고 아는 상태
const unsaved = new Set(); // 저장에 실패해 되돌린 파일. 그 파일이 다시 저장될 때까지 SAVE-02

const request = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = resolve;
  tx.onerror = tx.onabort = () => reject(tx.error);
});

async function openDb() {
  const open = indexedDB.open(DB_NAME, 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore("files"); // 경로 → {data, mtime}
    open.result.createObjectStore("stamps"); // 경로 → 저장할 때마다 새 값 (바뀐 것만 다시 읽으려고)
  };
  return request(open);
}

// 저장소 → 가상 파일. 처음에는 전부, 그 뒤에는 다른 탭이 바꾼 것만.
// 무엇이 저장돼 있는지는 files 로 판단한다 (stamps 는 바뀐 것을 빨리 찾는 용도라, 없으면 다시 읽음)
async function pull() {
  if (!db) return false;
  const tx = db.transaction(["files", "stamps"]);
  const files = tx.objectStore("files");
  const stamps = tx.objectStore("stamps");
  const [paths, stampKeys, stampValues] = await Promise.all(
    [request(files.getAllKeys()), request(stamps.getAllKeys()), request(stamps.getAll())]);
  const stampOf = new Map(stampKeys.map((path, i) => [path, stampValues[i]]));
  const changed = paths.filter((path) => stampOf.get(path) === undefined || known.get(path)?.stamp !== stampOf.get(path));
  const read = await Promise.all(changed.map((path) => request(files.get(path))));
  let unreadable = null;
  changed.forEach((path, i) => {
    const file = read[i];
    if (!(file?.data instanceof Uint8Array)) {
      // 기록이 안 읽히면 덮지 않게 저장을 멈춤. 받은 데이터(cache)는 다시 받으면 되므로 넘어감
      if (path.startsWith(`${ROOT}/user_data/`)) unreadable = path;
      return;
    }
    const mtime = Number.isFinite(file.mtime) ? file.mtime : 0;
    writeFile(path, file.data, mtime);
    known.set(path, { stamp: stampOf.get(path), data: file.data, mtime });
  });
  const present = new Set(paths);
  let removed = false;
  for (const path of [...known.keys()]) {
    if (present.has(path)) continue;
    if (py.FS.analyzePath(path).exists) py.FS.unlink(path);
    known.delete(path);
    removed = true;
  }
  if (unreadable) throw new Error(`저장된 기록을 읽지 못함: ${unreadable}`);
  return changed.length > 0 || removed;
}

function writeFile(path, data, mtime) {
  py.FS.mkdirTree(path.slice(0, path.lastIndexOf("/")));
  py.FS.writeFile(path, data);
  py.FS.utime(path, mtime, mtime);
}

// 폴더의 파일 내용 (경로 → {data, mtime})
function snapshot(folder, out = new Map()) {
  if (!py.FS.analyzePath(folder).exists) return out;
  for (const name of py.FS.readdir(folder)) {
    if (name === "." || name === ".." || name.endsWith(".tmp")) continue;
    const path = `${folder}/${name}`;
    const stat = py.FS.stat(path);
    if (py.FS.isDir(stat.mode)) snapshot(path, out);
    else out.set(path, { data: py.FS.readFile(path), mtime: stat.mtime.getTime() });
  }
  return out;
}

// 크기·시각이 같아도 내용이 다를 수 있어 내용을 비교한다 (indexedDB.cmp 는 바이트를 그대로 비교)
const differs = (a, b) => !a || !b || a.mtime !== b.mtime || indexedDB.cmp(a.data, b.data) !== 0;

// 탭 사이 잠금(Web Locks)이 없으면 서로 덮어쓸 수 있어 저장하지 않는다
const canWrite = () => Boolean(db) && loaded && Boolean(locks);

// 가상 파일 → 저장소. 바뀐 것만. 기록(user_data)과 받은 데이터(cache)는 따로 저장해서
// 저장 공간이 모자라 데이터를 못 남겨도 기록은 남게
async function push() {
  const ok = { user_data: false, cache: false };
  if (!canWrite()) return ok;
  for (const folder of FOLDERS) {
    const root = `${ROOT}/${folder}`;
    const now = snapshot(root);
    const changed = [...now].filter(([path, file]) => differs(known.get(path), file));
    const gone = [...known.keys()].filter((path) => path.startsWith(root + "/") && !now.has(path));
    if (!changed.length && !gone.length) {
      ok[folder] = true;
      continue;
    }
    let tx = null;
    let finished = null;
    try {
      tx = db.transaction(["files", "stamps"], "readwrite");
      finished = done(tx);
      finished.catch(() => {}); // 아래 await 전에 취소돼도 '처리 안 한 오류'가 남지 않게
      const next = [];
      for (const [path, file] of changed) {
        const stamp = crypto.randomUUID();
        tx.objectStore("files").put(file, path);
        tx.objectStore("stamps").put(stamp, path);
        next.push([path, { stamp, ...file }]);
      }
      for (const path of gone) {
        tx.objectStore("files").delete(path);
        tx.objectStore("stamps").delete(path);
      }
      await finished;
      for (const [path, info] of next) {
        known.set(path, info);
        unsaved.delete(path);
      }
      for (const path of gone) {
        known.delete(path);
        unsaved.delete(path);
      }
      ok[folder] = true;
    } catch (error) {
      console.error(error);
      // put 이 바로 예외를 던지면 앞서 넣은 것은 그대로 저장되므로, 통째로 취소하고 끝날 때까지 기다림
      try {
        tx?.abort();
      } catch {} // 이미 끝났거나 취소된 것
      await finished?.catch(() => {});
    }
  }
  return ok;
}

// 저장하지 못한 변경을 요청 전 상태로 되돌림 (화면에 저장된 것처럼 남지 않게). 되돌린 것이 있으면 true
function revert(before) {
  const now = snapshot(`${ROOT}/user_data`);
  let reverted = false;
  for (const path of new Set([...before.keys(), ...now.keys()])) {
    const old = before.get(path);
    if (!differs(old, now.get(path))) continue;
    if (old) writeFile(path, old.data, old.mtime);
    else py.FS.unlink(path);
    unsaved.add(path);
    reverted = true;
  }
  return reverted;
}

// 파이썬을 한 번에 하나씩, 저장소와 맞춘 상태에서 부른다 (다른 탭과도 겹치지 않게 Web Locks).
// onLost 를 주면: work 가 바꾼 기록을 저장하지 못했을 때 되돌리고 onLost() 를 대신 돌려준다
let chain = Promise.resolve();
function withFiles(work, onLost) {
  const run = async () => {
    const locked = async () => {
      try {
        if (await pull()) bridge.records_changed();
      } catch (error) {
        console.error(error);
        loaded = false;
        bridge.records_changed();
      }
      const before = onLost ? snapshot(`${ROOT}/user_data`) : null;
      let result;
      let lost = false;
      try {
        result = work();
      } finally {
        const saved = await push();
        if (before && !saved.user_data && revert(before)) {
          lost = true;
          bridge.records_changed();
        }
        bridge.storage_state(Boolean(db) && loaded, saved.user_data && saved.cache && !unsaved.size);
      }
      return lost ? onLost() : result;
    };
    if (!locks) return locked();
    // 저장 차단으로 잠금 요청 자체가 거부되면 읽기 전용으로 계속한다. 이미 실행한 일은 반복하지 않는다.
    let started = false;
    try {
      return await locks.request(LOCK_NAME, () => {
        started = true;
        return locked();
      });
    } catch (error) {
      if (started || error.name !== "SecurityError") throw error;
      locks = null;
      return locked();
    }
  };
  const result = chain.then(run);
  chain = result.catch(() => {});
  return result;
}

// 주소들을 한꺼번에 받아 파이썬에 넘김. cache:"no-cache" = 브라우저 저장본은 바뀌었는지 확인한 뒤에만 씀
async function prefetch(urls) {
  return Promise.all(urls.map(async (url) => {
    try {
      const res = await fetch(url, { cache: "no-cache", signal: AbortSignal.timeout(60000) });
      return [url, res.status, new Uint8Array(await res.arrayBuffer())];
    } catch (error) {
      return [url, 0, undefined];
    }
  }));
}
const give = (results) => results.forEach(([url, status, body]) => bridge.put(url, status, body));

// 뒤에서 하던 일(데이터 새로 확인 등)은 화면 요청이 뜸할 때 하나씩
let jobTimer = null;
let jobRunning = false;
function scheduleJobs() {
  if (jobTimer || jobRunning) return;
  jobTimer = setTimeout(async () => {
    jobTimer = null;
    jobRunning = true;
    let again = false;
    try {
      const urls = JSON.parse(bridge.job_urls());
      if (urls) {
        const results = await prefetch(urls);
        await withFiles(() => {
          give(results);
          bridge.run_job();
        });
        again = JSON.parse(bridge.job_urls()) !== null;
      }
    } catch (error) {
      console.error(error);
    }
    jobRunning = false;
    if (again) scheduleJobs();
  }, 300);
}

async function bytes(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function boot(wheels) {
  postMessage({ type: "progress", step: 1 });
  importScripts(PYODIDE + "pyodide.js");
  py = await loadPyodide({ indexURL: PYODIDE });
  postMessage({ type: "progress", step: 2 });
  await py.loadPackage([...PACKAGES, ...wheels.map((path) => new URL(path, self.location).href)],
    { messageCallback: () => {} });
  postMessage({ type: "progress", step: 3 });
  py.FS.mkdirTree(ROOT);
  py.unpackArchive(await bytes(`./app.zip${version}`), "zip", { extractDir: ROOT });
  try {
    db = await openDb();
    await pull();
    locks = navigator.locks;
  } catch (error) {
    console.error(error);
    loaded = false;
  }
  py.runPython(`import sys\nsys.path.insert(0, "${ROOT}")`);
  bridge = py.pyimport("bridge");
  postMessage({ type: "progress", step: 4 });
  const results = await prefetch(JSON.parse(bridge.boot_urls()));
  await withFiles(() => {
    give(results);
  });
}

function call({ method, url, body, mode }) {
  const work = () => {
    // Pyodide 0.28 은 null 을 None 이 아닌 값으로 바꾸므로 본문이 없으면 undefined
    const result = bridge.request(method, url, body ?? undefined, mode ?? "");
    const [status, type, data] = result.toJs();
    result.destroy();
    return { status, contentType: type, body: data };
  };
  // 저장 실패는 윈도 앱과 같은 503 + 안내문 (SaveWriteError). 읽기 요청은 그대로
  const failed = () => ({ status: 503, contentType: "application/json",
    body: new TextEncoder().encode(bridge.save_failed_body()) });
  return withFiles(work, method === "GET" || method === "HEAD" ? null : failed);
}

// ---------- 게임 폴더 지켜보기 (화면이 아니라 이 작업자의 타이머가 주도) ----------
let mirror = null;
let watchTimer = null;
let watchState = "";
let watchChain = Promise.resolve(); // 연결·끊기·확인이 겹치지 않게
const inTurn = (work) => {
  const result = watchChain.then(work);
  watchChain = result.catch(() => {});
  return result;
};

// ---------- 내 위치: 레이드 중에만 스크린샷 폴더의 새 파일 이름을 확인 ----------
let shots = null;

function stopShots() {
  shots?.remove();
  shots = null;
  bridge.shots(false);
}

// 시각 읽기가 늦어도 로그 판단·경고·끄기가 기다리지 않게 기다리지 않고 따로 돌림 (폴더마다 한 번에 하나)
function checkShots() {
  const mine = shots;
  if (!mine || mine.busy || !bridge.in_raid()) return;
  mine.busy = true;
  mine.sync().then(() => {
    const at = mine.newest();
    if (mine !== shots || !at || at === mine.told) return;
    const result = bridge.shot_result(at / 1000);
    if (!result) return; // 그사이 레이드가 끝남
    mine.told = at;
    postMessage({ type: "shot", at, result });
  }).catch((error) => {
    console.error(error);
    if (mine !== shots) return; // 그사이 껐거나 다른 폴더를 고름
    // 권한이 없어졌거나 폴더가 사라짐 → 내 위치만 끄고 로그 감시는 계속
    if (error.name === "NotAllowedError" || error.name === "NotFoundError") {
      stopShots();
      postMessage({ type: "shotsLost", reason: error.name });
    }
  }).finally(() => { mine.busy = false; });
}

async function useShots(picked) {
  const folder = await findShots(picked);
  if (!folder) return "no_shots";
  shots?.remove();
  shots = makeShots(py.FS, folder, (names) => JSON.parse(bridge.shot_names(JSON.stringify(names))));
  bridge.shots(true);
  return "ok";
}

async function step(command) {
  const state = await withFiles(() => bridge.watch_step(command));
  if (state !== watchState) {
    watchState = state;
    postMessage({ type: "changed" }); // 화면이 바로 /api/state 를 다시 물음
  }
  scheduleJobs();
}

function scheduleWatch() {
  clearTimeout(watchTimer);
  watchTimer = setTimeout(() => inTurn(async () => {
    if (!mirror) return;
    try {
      if (await mirror.sync()) await withFiles(() => bridge.reread());
      checkShots();
      await step("");
      // 남은 시간은 화면 타이머 대신 이것으로도 다시 그림 (가려진 탭은 화면 타이머가 60초까지 늘어짐)
      if (bridge.in_raid()) postMessage({ type: "tick" });
    } catch (error) {
      console.error(error);
      // 권한이 없어졌거나 폴더가 사라짐 → 멈추고 화면에 알림
      if (error.name === "NotAllowedError" || error.name === "NotFoundError") {
        await unlink(false);
        postMessage({ type: "lost", reason: error.name });
        return;
      }
    }
    scheduleWatch();
  }), WATCH_MS);
}

async function unlink(forget) {
  clearTimeout(watchTimer);
  const had = mirror;
  mirror = null;
  watchState = "";
  if (had || forget) await withFiles(() => bridge.unlink(forget));
  had?.remove();
  scheduleJobs();
}

async function link(picked) {
  await unlink(false);
  const logs = await findLogs(picked);
  if (!logs) return "no_logs";
  const progress = (done, total) => postMessage({ type: "reading", done, total });
  const next = makeMirror(py.FS, logs);
  try {
    await next.sync(progress);
    await withFiles(() => bridge.link(progress, next.incomplete));
  } catch (error) {
    await withFiles(() => bridge.unlink(false));
    next.remove();
    throw error;
  }
  mirror = next;
  scheduleWatch();
  scheduleJobs();
  return "ok";
}

async function folderCommand(message) {
  if (message.type === "link") {
    try {
      return await link(message.handle);
    } catch (error) {
      console.error(error);
      return error.name === "NotAllowedError" ? "denied" : "failed";
    }
  }
  if (message.type === "shots") {
    try {
      return await useShots(message.handle);
    } catch (error) {
      console.error(error);
      return error.name === "NotAllowedError" ? "denied" : "failed";
    }
  }
  if (message.type === "shotsOff") stopShots();
  else if (message.type === "unlink") await unlink(true);
  else if (mirror) await step("lobby");
  return "ok";
}

let ready = null;
onmessage = async ({ data: message }) => {
  if (message.type === "boot") {
    ready = boot(message.wheels);
    try {
      await ready;
      postMessage({ type: "ready" });
    } catch (error) {
      console.error(error);
      postMessage({ type: "failed" });
    }
    return;
  }
  if (message.type === "shotsLook") {
    // 시각 읽기가 늦어도 다른 일이 기다리지 않게 차례 줄(inTurn) 밖에서
    let result = null;
    try {
      await ready;
      result = shots ? await shots.look() : null;
    } catch (error) {
      console.error(error);
    }
    postMessage({ type: "done", id: message.id, result });
    return;
  }
  if (["link", "unlink", "lobby", "shots", "shotsOff"].includes(message.type)) {
    let result = "failed";
    try {
      await ready;
      result = await inTurn(() => folderCommand(message));
    } catch (error) {
      console.error(error);
    }
    postMessage({ type: "done", id: message.id, result, diskReads: mirror?.stats.diskReads ?? 0 });
    return;
  }
  try {
    await ready;
    const reply = await call(message);
    postMessage({ type: "reply", id: message.id, ...reply }, [reply.body.buffer]);
  } catch (error) {
    console.error(error);
    postMessage({ type: "reply", id: message.id, status: 500, contentType: "", body: new Uint8Array() });
  }
  scheduleJobs();
};
