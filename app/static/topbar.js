// 상단바: 게임 상태 + 레이드 시간 + 타르코프 게임 속 시각
// - 서버의 /api/state 를 2초마다 물어봄 (서버가 게임 로그를 지켜보고 있음)
// - 시계는 1초마다 다시 계산

// 웹에서 게임 폴더를 연결하지 않음 = 퀘스트를 직접 고르는 화면 (연결하면 html 에 data-linked)
const isManualOnly = () => IS_WEB && !document.documentElement.hasAttribute("data-linked");

let drawLinkButtons = () => {};  // 웹에서 게임 폴더를 연결했을 때의 버튼 상태 (아래에서 채움)

const topbar = {
  state: { status: "off" },
  endedUntil: 0,
  get: (id) => document.getElementById(id),
};

// 초 → "12:34" 또는 "1:02:03"
function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

// 타르코프 시각: 게임 속 시간은 현실보다 7배 빠르고, 러시아 시간(UTC+3) 기준.
// 레이드를 고를 때 보이는 두 시간대는 서로 12시간 차이.
const TARKOV_DAY_MS = 24 * 60 * 60 * 1000;
function tarkovTime(nowMs, extraHours) {
  const ms = (3 * 3600 * 1000 + nowMs * 7 + extraHours * 3600 * 1000) % TARKOV_DAY_MS;
  const d = new Date(ms);
  const h = d.getUTCHours();
  return {
    text: `${String(h).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`,
    night: h < 6 || h >= 21, // 대략 밤 시간
  };
}

// 서버가 보내는 게임 상태 값 → 사전 이름표 (값 자체는 서버와의 약속이라 그대로)
const STATE_LABEL = { off: "stateOff", lobby: "stateLobby", loading: "stateLoading", raid: "stateRaid", ended: "stateEnded" };
const TOPBAR_ENDED_MS = 30000;

// 시각 하나를 알약 칸에: 낮 ☀ 노랑 / 밤 ☾ 파랑
function drawClock(id, time) {
  const box = topbar.get(id);
  box.className = `clock ${time.night ? "night" : "day"}`;
  box.title = time.night ? t("topbar.clockNight") : t("topbar.clockDay");
  const sym = el("i");
  sym.innerHTML = iconSvg(time.night ? "moon" : "sun", 15); // 낮·밤 그림 (기기마다 같게)
  box.replaceChildren(sym, el("b", "", time.text));
}

function drawTopbar() {
  drawLinkButtons();
  const now = Date.now();
  drawClock("clock-a", tarkovTime(now, 0));
  drawClock("clock-b", tarkovTime(now, 12));

  const s = topbar.state;
  topbar.get("data-footer").classList.toggle("data-is-updating", !!s.data_updating);
  topbar.get("data-updating").hidden = !s.data_updating;
  const pill = topbar.get("raid-state");
  const status = s.status === "lobby" && now < topbar.endedUntil ? "ended" : s.status;
  if (pill.dataset.status !== status) pill.dataset.status = status;
  // 서버의 상태 값(코드) → 화면 글자
  const label = t(`topbar.${STATE_LABEL[status] || "stateOff"}`);
  const showMap = s.map_name && (status === "loading" || status === "raid");
  topbar.get("raid-state-text").textContent = showMap ? s.map_name : label;
  pill.title = showMap ? `${label} · ${s.map_name}` : label;
  // 게임 로그를 못 읽는 중: 홈 안내 + 코드 (게임이 켜져 있을 때만 서버가 보냄). 상단바는 알림함 배지로 (2026-11-23 사용자)
  const problem = s.log_problem === "unreadable" || s.log_problem === "no_map" ? s.log_problem : null;
  const banner = document.getElementById("log-banner");
  if (banner && banner.hidden !== !problem) banner.hidden = !problem;
  if (problem) {
    document.getElementById("log-banner-text").textContent = t(problem === "no_map" ? "home.logNoMap" : "home.logUnreadable");
    document.getElementById("log-banner-code").textContent = problem === "no_map" ? "LOG-02" : "LOG-01"; // i18n-ok 코드
  }
  if (typeof drawAlerts === "function") drawAlerts(s);

  // 레이드 밖에서도 같은 칸을 유지하고 시간만 대기 표시로 바꿈
  const inRaid = s.status === "raid" && s.since;
  const time = topbar.get("raid-time");
  const bar = topbar.get("raid-bar");
  time.classList.toggle("idle", !inRaid);
  let urgency = 0;
  bar.hidden = !(inRaid && s.raid_minutes);
  if (inRaid) {
    const elapsed = (now - s.since) / 1000;
    time.title = `${t("topbar.elapsed")} ${formatDuration(elapsed)}`;
    if (s.raid_minutes) {
      const total = s.raid_minutes * 60;
      const left = total - elapsed;
      urgency = left < 2 * 60 ? 3 : left <= 5 * 60 ? 2 : left <= 10 * 60 ? 1 : 0;
      topbar.get("raid-left").textContent = formatDuration(left);
      topbar.get("raid-bar-fill").style.width = `${Math.max(0, Math.min(1, left / total)) * 100}%`;
    } else {
      topbar.get("raid-left").textContent = "?"; // 맵 정보에 제한 시간이 없을 때
    }
  } else {
    time.removeAttribute("title");
    topbar.get("raid-left").textContent = "-- : --";
  }
  // 같은 상태에서는 클래스를 유지해 호흡 애니메이션이 매초 다시 시작하지 않음.
  if (time.dataset.urgency !== String(urgency)) {
    time.dataset.urgency = String(urgency);
    time.classList.toggle("low", urgency > 0);
    time.classList.toggle("low-2", urgency === 2);
    time.classList.toggle("low-3", urgency === 3);
    bar.classList.toggle("low", urgency > 0);
    // 지도 둘레 경고 테두리 (style.css '남은 시간 경고 테두리')가 같은 단계를 씀
    if (urgency) document.documentElement.dataset.raidLow = String(urgency);
    else delete document.documentElement.dataset.raidLow;
  }
  syncRaidGlow(urgency);
  // 경고 테두리가 이번 레이드에서 처음 켜질 때 한 번만 지도 탭으로 (2026-11-25 사용자: 다른 화면을 보다가 놓치지 않게).
  // 그 뒤에는 다른 탭으로 가도 다시 끌고 오지 않음. 설정이 '끔'이면 옮기지 않음. 설정 값을 아직 못 받았으면 받을 때까지 기다림
  const borderMode = document.documentElement.dataset.raidBorder;
  if (urgency && borderMode && topbar.borderMovedFor !== s.since) {
    topbar.borderMovedFor = s.since;
    const editing = typeof mapEditor !== "undefined" && mapEditor.active; // 위치 편집 도구(개발용)는 건드리지 않음
    if (borderMode !== "off" && !editing && currentTab() !== "map") goTab("map");
  }
  // 고정된 높이를 알려줘서, 카드로 이동할 때 상단바 밑에 숨지 않게
  document.documentElement.style.setProperty("--sticky-h", `${topbar.get("sticky-top").offsetHeight + 8}px`);
}

// 지도 둘레 경고 테두리의 숨쉬기 (style.css '남은 시간 경고 테두리'). 단계가 바뀌면 박자만 바꿈:
// 움직임을 새로 시작하지 않고 속도만 바꿔서, 10분 → 5분 → 2분에 끊기지 않고 이어짐 (2026-11-25 사용자)
// 지도 칸(#map-view) 안은 지도를 그릴 때마다 비워지므로, 칸 자체의 ::after 에 움직임을 단다
const RAID_GLOW_MS = [0, 2800, 1800, 1200]; // 상단바 남은 시간과 같은 박자
function syncRaidGlow(urgency) {
  const view = document.getElementById("map-view");
  if (!urgency || reducedMotion() || !view || !view.animate) { // 움직임 줄이기: 깜빡임 없이 고정 (단계는 진하기로만)
    topbar.glow?.cancel();
    topbar.glow = null;
    topbar.glowStage = 0;
    return;
  }
  if (!topbar.glow) {
    const ease = "ease-in-out";
    topbar.glow = view.animate(
      [{ opacity: 0.3, easing: ease }, { opacity: 1, easing: ease }, { opacity: 0.3 }],
      { pseudoElement: "::after", duration: RAID_GLOW_MS[1], iterations: Infinity });
  }
  if (topbar.glowStage !== urgency) { // 새로 만든 움직임은 glowStage 가 0 이라 항상 한 번 맞춤
    topbar.glowStage = urgency;
    topbar.glow.updatePlaybackRate(RAID_GLOW_MS[1] / RAID_GLOW_MS[urgency]);
  }
}

// 첫 기록 읽기 안내: 서버가 확인한 경과 시간만 사용해 끝난 작업이 뒤늦게 뜨지 않게 한다.
const logReadingNotice = (() => {
  const box = document.getElementById("log-reading");
  const count = document.getElementById("log-reading-count");
  const fill = document.getElementById("log-reading-fill");
  let progress = null;
  let raidTransition = false;
  let shownAt = 0;
  let closeTimer = null;

  function render() {
    clearTimeout(closeTimer);
    closeTimer = null;
    // 처음 설정 중에는 덮지 않는다: 설정 2단계 안에서 진행률을 보여 줌 (setup.js, 2026-11-21 사용자)
    if (raidTransition || document.body.classList.contains("in-setup")) {
      cancelWindowMotion(box);
      box.hidden = true;
      return;
    }
    if (progress) {
      // 전체 개수를 아직 모르면 "0 / 0" 대신 숫자를 숨기고 움직이는 막대만 보여 준다
      count.hidden = !(progress.total > 0);
      if (progress.total > 0) count.textContent = t("logReading.folders", { done: progress.done, total: progress.total });
      fill.classList.toggle("determinate", progress.total > 0);
      fill.style.transform = progress.total > 0
        ? "scaleX(" + Math.max(0, Math.min(1, progress.done / progress.total)) + ")" : "";
      if (isWindowClosing(box)) cancelWindowMotion(box);
      // 700ms 이하는 표시하지 않고, 다음 서버 응답에서 여전히 읽는 중인지 확인한다.
      if (box.hidden && progress.elapsed_ms > 700) {
        shownAt = performance.now();
        box.hidden = false;
        animateOpen(box, "notice", 200);
      }
    } else if (!box.hidden) {
      const wait = Math.max(0, 600 - (performance.now() - shownAt));
      closeTimer = setTimeout(() => {
        closeTimer = null;
        if (!progress && !raidTransition) animateClose(box, () => { box.hidden = true; }, "notice");
      }, wait);
    }
  }

  // 설정·상태·탭을 계속 사용할 수 있도록 실제 고정 영역의 높이를 따른다.
  const sticky = document.getElementById("sticky-top");
  const resize = () => box.style.setProperty("--log-reading-top", sticky.getBoundingClientRect().bottom + "px");
  new ResizeObserver(resize).observe(sticky);
  resize();
  window.addEventListener("raid-transition", (event) => {
    raidTransition = event.detail;
    render();
  });
  return {
    update(next) {
      progress = next || null;
      render();
      window.dispatchEvent(new CustomEvent("log-reading", { detail: progress }));
    },
  };
})();

// ---------- 게임 모드 표시 (세 모드 중 지금 모드만 밝게) + 바뀐 뒤 '이동 중' 안내 ----------
const MODE_MOVED_KEY = "raidbriefer-mode-moved";
const MODE_TOAST_MS = 1500;
function drawGameMode(mode) {
  if (!["pve", "pvp", "season"].includes(mode)) return;
  document.documentElement.dataset.mode = mode;  // 색 (style.css :root[data-mode])
  document.querySelectorAll("#mode-strip .mode-chip").forEach((chip) => {
    chip.classList.toggle("current", chip.dataset.mode === mode);
  });
}
drawGameMode(document.documentElement.dataset.mode);
// 웹: 모드를 직접 고름 (상단바 + 처음 설정). 저장하고 그 모드 기록으로 새로 불러옴.
// 게임 폴더를 연결해도 로비에서는 고를 수 있다.
if (IS_WEB) {
  let waitingMode = null;
  const pickMode = async (mode) => {
    // 폴더를 읽는 도중 새로고침하면 연결이 끊긴다. 연결 결과를 받은 뒤 마지막 선택을 적용한다.
    if (window.rbLink?.view().state === "reading") {
      waitingMode = mode;
      return;
    }
    waitingMode = null;
    if (mode === PAGE_MODE) return;
    try {
      const res = await fetch("/api/settings", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ view_mode: mode }),
      });
      if (!res.ok) throw new Error();
    } catch (error) {
      alert(t("common.saveFailedShort"));
      return;
    }
    try { sessionStorage.setItem(MODE_MOVED_KEY, PAGE_MODE); } catch (error) { /* 안내만 빠짐 */ }
    location.reload();
  };
  document.querySelectorAll("[data-pick-mode]").forEach((button) => {
    button.addEventListener("click", () => pickMode(button.dataset.pickMode));
  });
  window.addEventListener("rb-link", () => {
    if (waitingMode) pickMode(waitingMode);
  });
}
(() => {
  let from = null;
  try {
    from = sessionStorage.getItem(MODE_MOVED_KEY);
    sessionStorage.removeItem(MODE_MOVED_KEY);
  } catch (error) { /* 저장소를 못 쓰면 안내 없이 */ }
  // 안내는 새 화면이 실제로 보여 주는 모드로. 새로고침을 기다리는 사이 원래 모드로 돌아왔으면 안내 안 함
  const moved = document.documentElement.dataset.mode;
  if (!["pve", "pvp", "season"].includes(from) || !["pve", "pvp", "season"].includes(moved) || moved === from) return;
  const toast = el("div", "mode-toast", t("topbar.modeMoving", { mode: t(`report.mode_${moved}`) }));
  toast.setAttribute("role", "status");
  document.body.append(toast);
  setTimeout(() => toast.classList.add("hide"), MODE_TOAST_MS);
  setTimeout(() => toast.remove(), MODE_TOAST_MS + 400);
})();

let statePollPromise = null;
let statePollTimer = null;
let statePollSequence = 0;
let lastPositionId = null;
function pollState() {
  if (statePollPromise) return statePollPromise;
  clearTimeout(statePollTimer);
  const sequence = ++statePollSequence;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  statePollPromise = (async () => {
    try {
      const res = await fetch("/api/state", { signal: controller.signal });
      if (res.ok) {
        const next = await res.json();
        if (sequence !== statePollSequence || controller.signal.aborted) return false;
        const changed = next.status !== topbar.state.status || next.map_id !== topbar.state.map_id ||
          next.since !== topbar.state.since || !!next.cancelled !== !!topbar.state.cancelled ||
          !!next.transit !== !!topbar.state.transit;
        const questLog = next.quest_rev !== topbar.state.quest_rev; // 퀘스트 알림 로그가 늘어남
        // 게임 모드가 바뀌면(PvE·PvP·시즌 = 다른 캐릭터) 퀘스트·지도·은신처·체크를 모두 그 모드로 다시 불러옴.
        // 웹은 맵을 불러올 때도 직접 고른 모드에서 로그 모드로 돌아갈 수 있음
        // 화면을 받은 모드(PAGE_MODE, app.js)와 비교: 첫 확인 전에 모드가 바뀐 경우도 새로고침 (Codex 127.
        // 안 하면 화면 모드가 옛 모드로 남아 퀘스트·은신처 알림 기준이 계속 멈춤)
        if (next.view_mode && next.view_mode !== PAGE_MODE) {
          // 떠나는 모드를 적어 둠. 새 화면은 자기 모드(data-mode)와 비교해 실제로 다를 때만 안내 (Codex 121)
          try { sessionStorage.setItem(MODE_MOVED_KEY, PAGE_MODE); } catch (error) { /* 안내만 빠짐 */ }
          location.reload();
          return false;
        }
        drawGameMode(next.view_mode);
        if (next.status !== "lobby" || next.cancelled) {
          topbar.endedUntil = 0;
        } else if (topbar.state.status === "raid") {
          topbar.endedUntil = Date.now() + TOPBAR_ENDED_MS;
        }
        topbar.state = next;
        logReadingNotice.update(next.log_reading);
        applyRaidPick(next.pick);  // '이번 판' 고르기 (레이드가 끝나 풀린 것도 여기서 반영)
        if (questLog) window.dispatchEvent(new CustomEvent("quest-log-changed", { detail: next }));
        // 다른 화면(나중에: 맵에 들어가면 자동 전환)이 쓸 수 있게 알림
        if (changed) window.dispatchEvent(new CustomEvent("game-state", { detail: next }));
        // 새 스크린샷 = 새 내 위치 (지도 화면이 받아서 표시). 맵 전환 알림 뒤에 보냄
        // 위치가 없어지면(레이드 끝·30초 지남) null 을 보내 표시를 지움
        const positionId = next.status === "raid" && next.position ? next.position.id : null;
        if (positionId !== lastPositionId) {
          lastPositionId = positionId;
          window.dispatchEvent(new CustomEvent("player-position", { detail: positionId ? next.position : null }));
        }
        return true;
      }
    } catch (error) {
      // 서버가 잠깐 꺼져 있어도 조용히 다음 번에 다시
    }
    return false;
  })().finally(() => {
    clearTimeout(timeout);
    statePollPromise = null;
    drawTopbar();
    statePollTimer = setTimeout(pollState, topbar.state.log_reading ? 250 : 2000);
  });
  return statePollPromise;
}

// ---------- 웹: 게임 폴더 연결 (고르기·읽기는 web/boot.js 의 rbLink) ----------
if (IS_WEB && window.rbLink) {
  const LINK_ERRORS = { no_logs: "errorNoLogs", denied: "errorDenied", failed: "errorFailed", forget: "errorForget" };
  const TITLES = { off: "offTitle", unsupported: "unsupportedTitle", permission: "permissionTitle", reading: "readingTitle", on: "onTitle" };
  const BODIES = { off: "offBody", unsupported: "unsupportedBody", reading: "readingBody" };
  let wasLinked = false;

  // 연결하면 게임 기록을 말하는 문장도 윈도 앱 것으로 (server.py 의 web.original)
  const swapWords = (from) => {
    const merge = (target, over) => Object.entries(over).forEach(([key, value]) => {
      if (value && typeof value === "object") merge(target[key] ||= {}, value);
      else target[key] = value;
    });
    merge(window.I18N, JSON.parse(JSON.stringify(from)));
  };

  const drawLobbyButton = () => {
    const locked = topbar.state.status === "raid" || topbar.state.status === "loading";
    document.getElementById("link-lobby-top").hidden = !(wasLinked && locked);
    document.querySelectorAll("[data-pick-mode]").forEach((button) => { button.disabled = locked; });
    const pill = document.getElementById("raid-state");
    if (wasLinked) {
      pill.setAttribute("role", "button");
      pill.setAttribute("tabindex", "0");
      pill.setAttribute("aria-haspopup", "true");
    } else {
      ["role", "tabindex", "aria-haspopup"].forEach((name) => pill.removeAttribute(name));
      showMenu(false);
    }
  };

  // 게임 상태 알약을 누르면 [로비로]·[연결 끊기]
  const showMenu = (open) => {
    const menu = document.getElementById("link-menu");
    if (open) {
      const box = document.getElementById("raid-state").getBoundingClientRect();
      menu.style.left = `${box.left}px`;
      menu.style.top = `${box.bottom + 4}px`;
    }
    menu.hidden = !open;
    if (open) window.rbLink.shotsLook();  // 상태 줄: 폴더를 지금 한 번 살펴봄
    document.getElementById("raid-state").setAttribute("aria-expanded", String(open));
  };
  const toggleMenu = () => showMenu(wasLinked && document.getElementById("link-menu").hidden);
  document.getElementById("raid-state").addEventListener("click", toggleMenu);
  document.getElementById("raid-state").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    toggleMenu();
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest("#raid-state, #link-menu")) showMenu(false);
  });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") showMenu(false); });
  window.addEventListener("scroll", () => showMenu(false));

  // 홈의 한 줄 칸: [자세히]
  let openDetails = false;
  const drawDetails = () => {
    document.getElementById("web-link-details").hidden = !openDetails;
    const more = document.getElementById("web-link-more");
    more.textContent = t(`web.link.${openDetails ? "less" : "more"}`);
    more.setAttribute("aria-expanded", String(openDetails));
  };
  document.getElementById("web-link-more").addEventListener("click", () => { openDetails = !openDetails; drawDetails(); });

  const drawLink = () => {
    const link = window.rbLink.view();
    const box = document.getElementById("web-link");
    // 허락이 풀렸을 때만 홈의 연결 안내를 모든 탭에서 보이는 자리로 옮긴다.
    const title = link.permissionTitle;
    const state = link.shots === "permission" && link.state !== "permission" ? "shots" : link.state;
    const host = document.getElementById(title ? "web-permission" : "web-link-home");
    if (box.parentElement !== host) host.append(box);
    if (box.dataset.state !== state) openDetails = link.error === "forget";
    box.dataset.state = state;
    box.hidden = state === "on";
    box.querySelectorAll("[data-show]").forEach((node) => { node.hidden = !node.dataset.show.split(" ").includes(state); });
    box.querySelector('[data-link="reconnect"]').disabled = link.requesting;
    document.querySelectorAll('[data-link="disconnect"], [data-link="shotsOff"]').forEach((node) => {
      node.disabled = link.requesting;
    });
    document.getElementById("web-link-title").textContent = t(`web.link.${title || TITLES[state]}`);
    document.getElementById("web-link-body").textContent = BODIES[state] ? t(`web.link.${BODIES[state]}`) : "";
    const error = document.getElementById("web-link-error");
    const reason = state === "shots" ? link.shotsError : link.error;
    error.hidden = !reason;
    if (reason === "denied" && title) error.textContent = t("web.link.retryPermission");
    else if (reason && state === "shots") error.textContent = t(`web.shots.${SHOT_ERRORS[reason] || "errorFailed"}`);
    else if (reason) error.textContent = t(`web.link.${LINK_ERRORS[reason] || "errorFailed"}`);
    logReadingNotice.update(link.state === "reading"
      ? { done: link.done, total: link.total, elapsed_ms: Date.now() - link.since } : null);

    const linked = link.state === "on";
    if (linked !== wasLinked && link.state !== "reading") {
      wasLinked = linked;
      document.documentElement.toggleAttribute("data-linked", linked);
      swapWords(linked ? window.I18N.web.original : window.I18N.web.replace);
      window.dispatchEvent(new CustomEvent("settings-changed"));  // 퀘스트·지도를 다시 불러옴
    }
    drawShots(link);
    drawSetup(link);
    drawLobbyButton();
    drawDetails();
  };

  // 내 위치: 메뉴 안의 버튼 + html data-shots (지도 안내가 봄, map.js)
  const SHOT_ERRORS = { no_shots: "errorNone", denied: "errorDenied", failed: "errorFailed", forget: "errorForget" };
  let lookedShots = false;
  const drawShots = (link) => {
    if (link.shots !== "on") lookedShots = false;
    else if (!lookedShots) {
      lookedShots = true;
      window.rbLink.shotsLook();
    }
    document.querySelectorAll("#link-menu [data-shots]").forEach((node) => {
      node.hidden = !node.dataset.shots.split(" ").includes(link.shots);
    });
    const error = document.getElementById("link-shots-error");
    error.hidden = !link.shotsError;
    if (link.shotsError) error.textContent = t(`web.shots.${SHOT_ERRORS[link.shotsError] || "errorFailed"}`);
    document.getElementById("link-shots-status").textContent = shotsStatus(link);
    if (link.shots === "off") delete document.documentElement.dataset.shots;
    else document.documentElement.dataset.shots = link.shots;
  };

  // 처음 설정 1단계: 폴더 둘의 상태와 버튼. 문장은 연결에 맞춰 (윈도 앱 문장 ↔ web.replace)
  const drawSetup = (link) => {
    const byId = (id) => document.getElementById(id);
    document.querySelectorAll("#setup [data-words]").forEach((node) => { node.innerHTML = t(node.dataset.words); });
    const unsupported = link.state === "unsupported";
    byId("setup-web-unsupported").hidden = !unsupported;
    byId("setup-web-folders").hidden = unsupported;
    byId("setup-permission").hidden = !link.permissionTitle;
    const linked = link.state === "on";
    const reading = link.state === "reading";
    // 2단계에서 연결이 풀리면 [네]·[아니요]가 숨으니 직접 고르는 칸을 바로 엶 (기록 다시 읽기를 안 기다림)
    if (!linked && !reading && !document.querySelector('#setup [data-page="2"]').hidden) showSetupFix(true);
    const next = byId("setup-next-1");
    next.disabled = reading || link.requesting;
    next.textContent = t(unsupported || linked || reading ? "setup.next" : "web.setup.skipNext");
    const status = (id, text, tone = "") => {
      byId(id).textContent = text;
      byId(id).className = `setup-folder-status ${tone}`;
    };
    const button = (id, action, label, hidden) => {
      const node = byId(id);
      node.dataset.link = action;  // 누르면 아래의 data-link 처리
      node.disabled = link.requesting;
      node.textContent = t(label);
      node.parentElement.hidden = hidden;
    };

    const again = link.state === "permission";
    button("setup-game-pick", again ? "reconnect" : "pick", again ? "web.link.reconnect" : "web.setup.pickGame",
      linked || reading);
    if (link.error) status("setup-game-status", t(`web.link.${LINK_ERRORS[link.error] || "errorFailed"}`), "bad");
    else if (reading) {
      status("setup-game-status", link.total > 0
        ? `${t("logReading.title")} · ${t("logReading.folders", { done: link.done, total: link.total })}`
        : t("web.link.readingTitle"));
    } else if (linked) status("setup-game-status", t("web.setup.connected"), "ok");
    else status("setup-game-status", t(again ? "web.link.permissionTitle" : "web.setup.notYet"), again ? "bad" : "");

    const shotsAgain = link.shots === "permission";
    button("setup-shots-pick", shotsAgain ? "shotsReconnect" : "shotsPick",
      shotsAgain ? "web.shots.reconnect" : "web.setup.pickShots", !linked || link.shots === "on");
    if (link.shotsError) status("setup-shots-status", t(`web.shots.${SHOT_ERRORS[link.shotsError] || "errorFailed"}`), "bad");
    else if (!linked) status("setup-shots-status", t("web.setup.gameFirst"));
    else if (link.shots === "on") status("setup-shots-status", t("web.setup.connected"), "ok");
    else status("setup-shots-status", t(shotsAgain ? "web.link.permissionTitle" : "web.setup.notYet"), shotsAgain ? "bad" : "");
  };

  // 내 위치 상태 줄: 켜졌는지, 어느 폴더의 좌표 사진 몇 장인지, 마지막 사진이 어떻게 됐는지
  const shotsStatus = (link) => {
    if (link.shots !== "on") return t(`web.shots.status_${link.shots}`);
    const info = link.shotsInfo;
    if (!info) return t("web.shots.status_checking");
    const head = t("web.shots.status_on", { folder: info.folder, count: info.count });
    if (!info.count) return `${head}\n${t("web.shots.lastNone")}`;
    const last = link.lastShot;
    // 레이드 중에 본 것이 폴더의 가장 새 사진보다 옛것이면, 새 사진은 읽은 적이 없는 것
    const read = last && last.at > info.at - 1000;
    const at = new Date(read ? last.at : info.at);
    const day = at.toDateString() === new Date().toDateString() ? "" : `${at.getMonth() + 1}/${at.getDate()} `;
    const time = day + at.toTimeString().slice(0, 8);
    const line = `${head}\n${t("web.shots.last", { time, result: t(`web.shots.result_${read ? last.result : "unread"}`) })}`;
    // 마지막 사진을 못 그렸어도 그리기 자체는 됐는지 알 수 있게
    if (!last?.drawnAt || (read && last.drawnAt === last.at)) return line;
    return `${line}\n${t("web.shots.lastDrawn", { time: new Date(last.drawnAt).toTimeString().slice(0, 8) })}`;
  };

  // 켤 때 이미 연결돼 있으면 다른 화면 코드가 그리기 전에 표시
  if (window.rbLink.view().state === "on") {
    wasLinked = true;
    document.documentElement.setAttribute("data-linked", "");
    swapWords(window.I18N.web.original);
  }
  window.addEventListener("rb-link", drawLink);
  // 작업자 타이머가 알려 주면 바로 확인 (가려진 탭은 화면 타이머가 늦어짐)
  window.addEventListener("rb-log-changed", () => Promise.resolve(statePollPromise).then(pollState));
  drawLinkButtons = drawLobbyButton;  // 상단바를 그릴 때마다 (로비에서 모드만 알게 되는 때도)
  window.addEventListener("rb-tick", drawTopbar);  // 남은 시간 경고가 가려진 탭에서도 제때
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-link]");
    if (!button) return;
    const action = button.dataset.link;
    if (action !== "copy" && !action.startsWith("shots")) showMenu(false); // 내 위치는 결과를 메뉴에서 봄
    if (action === "copy") {
      try {
        await navigator.clipboard.writeText(button.previousElementSibling.textContent);
        button.textContent = t("web.link.copied");
      } catch (error) { /* 복사가 막히면 경로를 직접 고름 */ }
      return;
    }
    await window.rbLink[action]();
  });
  drawLink();
}

pollState();
setInterval(drawTopbar, 1000);
