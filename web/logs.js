// 고른 게임 폴더의 Logs 를 파이썬이 읽는 가상 폴더에 비춘다 (읽기만, 로그는 PC 밖으로 안 나감). 작업자(worker.js)에서만 씀.
// - 옛 폴더의 파일은 크기·시각만 적어 두고, 파이썬이 읽을 때만 디스크에서 읽는다 (저장한 색인이 있으면 안 읽음)
// - 게임이 쓰는 중일 수 있는 폴더(가장 최근·1시간 안)는 내용을 바로 옮기고, 늘어난 부분만 덧붙인다
"use strict";

const LOG_ROOT = "/rbgame/Logs";
const LOG_FILE = /(application_|backend_|push-notifications).*\.log$/i; // 파이썬이 읽는 로그만
const HOT_MS = 3600 * 1000;
const EIO = 29; // Emscripten 의 입출력 오류 번호

// 고른 폴더 → Logs 손잡이. 게임 폴더(안의 Logs) 또는 Logs 폴더 자체. 없으면 null
async function findLogs(picked) {
  try {
    return await picked.getDirectoryHandle("Logs");
  } catch (error) {
    if (error.name !== "NotFoundError" && error.name !== "TypeMismatchError") throw error;
  }
  if (picked.name.toLowerCase() === "logs") return picked;
  for await (const [name, handle] of picked.entries()) {
    if (handle.kind === "directory" && name.toLowerCase().startsWith("log_")) return picked;
  }
  return null;
}

async function eachLimited(items, limit, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

// ---------- 스크린샷 폴더: 파일 이름·수정 시각만 비춘다 (그림 내용은 읽지 않음) ----------
const SHOT_ROOT = "/rbgame/Shots";
const SHOT_KEEP_MS = 120000; // 이보다 오래된 것은 가상 폴더에 두지 않음 (위치로 보여 주는 것은 30초, shot_watch.py)

// 고른 폴더 → Screenshots 손잡이. 그 폴더 자체이거나 바로 위(문서의 'Escape from Tarkov'). 없으면 null
async function findShots(picked) {
  try {
    return await picked.getDirectoryHandle("Screenshots");
  } catch (error) {
    if (error.name !== "NotFoundError" && error.name !== "TypeMismatchError") throw error;
  }
  return picked.name.toLowerCase() === "screenshots" ? picked : null;
}

// wanted(이름 목록) = 좌표가 든 이름만 (파이썬 shot_watch.parse_name). 스크린샷이 수천 장이어도
// 시각은 처음 본 이름과 지금 옮겨 둔(최근) 것만 물어본다
function makeShots(FS, folder, wanted) {
  const seen = new Set();
  const placed = new Map(); // 파일 이름 → 수정 시각
  let closed = false; // 껐거나 폴더를 바꿈 → 늦게 끝난 읽기는 아무것도 남기지 않음

  FS.mkdirTree(SHOT_ROOT);
  for (const name of FS.readdir(SHOT_ROOT)) {
    if (name !== "." && name !== "..") FS.unlink(`${SHOT_ROOT}/${name}`);
  }

  function drop(name) {
    FS.unlink(`${SHOT_ROOT}/${name}`);
    placed.delete(name);
  }

  async function sync() {
    const present = new Set();
    const look = []; // 시각을 볼 것
    for await (const [name, handle] of folder.entries()) {
      if (handle.kind !== "file") continue;
      present.add(name);
      // 옮겨 둔 것은 매번: 지웠다가 같은 이름으로 다시 생기면 시각이 바뀜
      if (!seen.has(name) || placed.has(name)) look.push([name, handle]);
    }
    if (closed) return;
    const unknown = look.map(([name]) => name).filter((name) => !placed.has(name));
    const good = new Set([...placed.keys(), ...(unknown.length ? wanted(unknown) : [])]);
    await eachLimited(look, 16, async ([name, handle]) => {
      if (closed) return;
      if (good.has(name)) {
        let file;
        try {
          file = await handle.getFile(); // 수정 시각을 알려고. 내용은 읽지 않음
        } catch (error) {
          if (error.name === "NotAllowedError") throw error;
          return; // 쓰는 중이거나 그사이 지워짐 → 다음 회차에 다시
        }
        if (closed) return;
        if (file.lastModified < Date.now() - SHOT_KEEP_MS) {
          if (placed.has(name)) drop(name);
        } else if (placed.get(name) !== file.lastModified) {
          const path = `${SHOT_ROOT}/${name}`;
          FS.writeFile(path, new Uint8Array(0));
          FS.utime(path, file.lastModified, file.lastModified);
          placed.set(name, file.lastModified);
        }
      }
      seen.add(name);
    });
    if (closed) return;
    for (const name of [...seen]) {
      if (!present.has(name)) seen.delete(name); // 다시 생기면 새 파일로
    }
    for (const [name, mtime] of [...placed]) {
      if (!present.has(name) || mtime < Date.now() - SHOT_KEEP_MS) drop(name);
    }
  }

  // 메뉴의 상태 줄: 좌표 사진이 몇 장이고 가장 새 것이 언제 것인지 (sync 의 기억은 안 건드림)
  async function look() {
    const files = new Map();
    for await (const [name, handle] of folder.entries()) {
      if (handle.kind === "file") files.set(name, handle);
    }
    const names = files.size ? wanted([...files.keys()]) : [];
    // 이름 앞이 '날짜[시-분]' → 가장 늦은 분에 찍힌 것만 시각을 물어봄
    const minute = names.reduce((max, name) => (name.slice(0, 17) > max ? name.slice(0, 17) : max), "");
    let at = 0;
    for (const name of names.filter((name) => name.startsWith(minute))) {
      at = Math.max(at, (await files.get(name).getFile()).lastModified);
    }
    return { folder: folder.name, count: names.length, at };
  }

  return {
    sync,
    look,
    newest: () => Math.max(0, ...placed.values()), // 방금 sync 로 옮겨 둔 것 가운데 가장 새 시각
    remove() {
      closed = true;
      [...placed.keys()].forEach(drop);
    },
  };
}

function makeMirror(FS, logs) {
  const folders = new Map(); // 폴더 이름 → {handle, files: 파일 이름 → {size, mtime, lazy, ops}}
  const stats = { diskReads: 0 }; // 파이썬이 옛 파일을 실제로 읽은 횟수 (시험에서 확인)
  let first = true;
  let busy = false; // 옮기는 중 (일부만 옮겨진 상태)

  function removeTree(path) {
    if (!FS.analyzePath(path).exists) return;
    for (const name of FS.readdir(path)) {
      if (name === "." || name === "..") continue;
      const child = `${path}/${name}`;
      if (FS.isDir(FS.stat(child).mode)) removeTree(child);
      else FS.unlink(child);
    }
    FS.rmdir(path);
  }

  // 파이썬이 읽을 때 디스크에서 읽는 파일. 그사이 파일이 바뀌면 입출력 오류 → 앱은 다음에 다시 읽음
  function putLazy(path, file, onFail) {
    FS.writeFile(path, new Uint8Array(0));
    const node = FS.lookupPath(path).node;
    const ops = node.stream_ops;
    node.usedBytes = file.size;
    node.stream_ops = {
      ...ops,
      read(stream, buffer, offset, length, position) {
        const end = Math.min(file.size, position + length);
        if (end <= position) return 0;
        let bytes;
        try {
          bytes = new FileReaderSync().readAsArrayBuffer(file.slice(position, end));
        } catch (error) {
          onFail(); // 다음 회차에 파일을 다시 가져옴
          throw new FS.ErrnoError(EIO);
        }
        stats.diskReads += 1;
        buffer.set(new Int8Array(bytes), offset);
        return bytes.byteLength;
      },
    };
    return ops;
  }

  async function putFile(path, file, known, hot, onFail) {
    if (!known && !hot) {
      putLazy(path, file, onFail);
      FS.utime(path, file.lastModified, file.lastModified);
      return { size: file.size, mtime: file.lastModified, lazy: true };
    }
    const data = new Uint8Array(await file.arrayBuffer());
    // 이어 쓴 것: 옮겨 둔 부분 전체가 그대로여야 함 (같은 이름으로 교체되거나 중간이 바뀔 수 있음).
    // indexedDB.cmp 는 바이트를 그대로 비교해 빠름
    const grown = known && !known.lazy && data.length > known.size && (!known.size || indexedDB.cmp(
      FS.lookupPath(path).node.contents.subarray(0, known.size), data.subarray(0, known.size)) === 0);
    if (grown) {
      const stream = FS.open(path, "r+");
      try {
        FS.write(stream, data, known.size, data.length - known.size, known.size);
      } finally {
        FS.close(stream);
      }
    } else {
      // 이어 쓴 것이 아니면 새 파일로 (파일 번호가 바뀌어야 파이썬이 처음부터 다시 읽음)
      if (known) FS.unlink(path);
      FS.writeFile(path, data);
    }
    FS.utime(path, file.lastModified, file.lastModified);
    return { size: file.size, mtime: file.lastModified, lazy: false };
  }

  // 폴더 하나의 파일 정보 읽기 (내용은 안 읽음)
  async function listFiles(folder) {
    const files = new Map();
    for await (const [name, handle] of folder.handle.entries()) {
      if (handle.kind !== "file" || !LOG_FILE.test(name)) continue;
      try {
        files.set(name, await handle.getFile());
      } catch (error) {
        if (error.name === "NotAllowedError") throw error;
        files.set(name, null); // 잠깐 못 읽음 → 있던 것은 그대로 두고 다음에
      }
    }
    return files;
  }

  const newestOf = (folder) => Math.max(0, ...[...folder.files.values()].map((f) => f.mtime));

  // 바뀐 것만 옮김. 처음 한 번은 전부, 그 뒤에는 새 폴더·가장 최근 폴더·1시간 안에 쓰인 폴더만
  async function sync(onProgress) {
    busy = true;
    try {
      return await copy(onProgress);
    } finally {
      busy = false;
    }
  }

  // 전에 못 읽었던 파일을 이번에 처음 옮겼으면 true (그 폴더를 빼고 읽었을 수 있음)
  async function copy(onProgress) {
    let recovered = false;
    const present = new Map();
    for await (const [name, handle] of logs.entries()) {
      if (handle.kind === "directory" && name.toLowerCase().startsWith("log_")) present.set(name, handle);
    }
    FS.mkdirTree(LOG_ROOT);
    let rootChanged = first;
    for (const name of [...folders.keys()]) {
      if (present.has(name)) continue;
      removeTree(`${LOG_ROOT}/${name}`);
      folders.delete(name);
      rootChanged = true;
    }
    const newest = Math.max(0, ...[...folders.values()].map(newestOf));
    const hotSince = Date.now() - HOT_MS;
    const targets = [];
    for (const [name, handle] of present) {
      const folder = folders.get(name);
      if (!folder) targets.push([name, { handle, files: new Map() }]);
      else if (folder.retry || !folder.files.size || newestOf(folder) >= Math.min(newest, hotSince)) targets.push([name, folder]);
    }
    const listed = [];
    let done = 0;
    await eachLimited(targets, 16, async ([name, folder]) => {
      try {
        listed.push([name, folder, await listFiles(folder)]);
      } catch (error) {
        if (error.name !== "NotFoundError") throw error; // 그사이 지워진 폴더
      }
      if (first) onProgress?.(++done, targets.length);
    });
    const latest = Math.max(0, ...listed.flatMap(([, , files]) => [...files.values()].map((f) => f?.lastModified || 0)));
    for (const [name, folder, files] of listed) {
      const root = `${LOG_ROOT}/${name}`;
      const mine = Math.max(0, ...[...files.values()].map((f) => f?.lastModified || 0));
      const hot = !first || mine >= latest || mine >= hotSince;
      let changed = false;
      const retried = folder.retry;
      folder.retry = false; // 이번에도 못 읽으면 다시 켬
      if (!folders.has(name)) {
        FS.mkdirTree(root);
        folders.set(name, folder);
        rootChanged = changed = true;
      }
      for (const fileName of [...folder.files.keys()]) {
        if (files.has(fileName)) continue;
        FS.unlink(`${root}/${fileName}`);
        folder.files.delete(fileName);
        changed = true;
      }
      for (const [fileName, file] of files) {
        const known = folder.files.get(fileName);
        if (!file) {
          folder.retry = true;
          continue;
        }
        if (known && known.size === file.size && known.mtime === file.lastModified) continue;
        try {
          const onFail = () => {
            folder.retry = true;
            const entry = folder.files.get(fileName);
            if (entry) entry.mtime = -1;
          };
          folder.files.set(fileName, await putFile(`${root}/${fileName}`, file, known, hot, onFail));
          changed = true;
          if (retried && !known) recovered = true;
        } catch (error) {
          if (error.name === "NotAllowedError") throw error;
          // 읽는 사이에 바뀜 → 다음 회차에 다시 (반쯤 만든 새 파일은 지움)
          folder.retry = true;
          if (!FS.analyzePath(`${root}/${fileName}`).exists) folder.files.delete(fileName);
          else if (!known) FS.unlink(`${root}/${fileName}`);
        }
      }
      // 폴더 시각은 안의 파일 시각으로: 새로 열어도 같아야 저장한 색인을 다시 쓸 수 있음
      if (changed) FS.utime(root, newestOf(folder), newestOf(folder));
    }
    if (rootChanged) FS.utime(LOG_ROOT, Date.now(), Date.now());
    first = false;
    return recovered;
  }

  // 아직 다 옮기지 못함 → 파이썬이 기록을 지우는 판단을 하지 않음 (bridge.py)
  const incomplete = () => busy || [...folders.values()].some((folder) => folder.retry);

  return { sync, stats, incomplete, remove: () => removeTree(LOG_ROOT) };
}
