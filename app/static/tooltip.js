// 기본 말풍선과 아이템 설명을 한 곳에서 처리한다. 지도 자체 말풍선은 Leaflet이 관리한다.
const appTip = (() => {
  const tip = el("div", "app-tip");
  tip.setAttribute("aria-hidden", "true");
  const contents = new WeakMap();
  let active = null;

  function hide() {
    active = null;
    tip.remove();
  }

  function show(target) {
    const data = contents.get(target);
    if (!data) return hide();
    active = target;
    tip.replaceChildren(el("b", "", data.heading));
    for (const [label, value] of data.rows) {
      const line = el("div");
      if (label) line.append(el("span", "tip-label", label));
      line.append(el("span", "", value));
      tip.append(line);
    }
    // 모달 창은 본문보다 위에 별도로 그려지므로 그 안에 붙인다.
    const host = target.closest("dialog[open]") || document.body;
    if (tip.parentNode !== host) host.append(tip);
    const rect = target.getBoundingClientRect();
    const top = rect.bottom + 6 + tip.offsetHeight <= innerHeight - 8
      ? rect.bottom + 6 : rect.top - 6 - tip.offsetHeight;
    tip.style.left = Math.max(8, Math.min(rect.left, innerWidth - tip.offsetWidth - 8)) + "px";
    tip.style.top = Math.max(8, Math.min(top, innerHeight - tip.offsetHeight - 8)) + "px";
  }

  function item(target, heading, rows) {
    target.dataset.appTip = "";
    contents.set(target, { heading, rows });
    target.setAttribute("aria-label", [heading, ...rows.map(pair => pair.join(" "))].join(", "));
  }

  // 빈 title은 상위 요소의 기본 말풍선도 막고, 나중에 removeAttribute로 지운 경우와 구분한다.
  function takeTitle(target) {
    const text = target.getAttribute("title");
    const old = contents.get(target);
    // 시계처럼 같은 제목을 반복해서 넣으면 기본 말풍선만 다시 막는다.
    if (text && text === old?.text) {
      target.setAttribute("title", "");
      return;
    }
    if (old?.attribute && target.getAttribute(old.attribute) === old.text) {
      target.removeAttribute(old.attribute);
    }
    if (!text) {
      contents.delete(target);
      delete target.dataset.appTip;
      if (active === target) hide();
      return;
    }
    target.setAttribute("title", "");
    target.dataset.appTip = "";
    const [heading, ...lines] = text.split(/\r?\n/);
    // 기존 이름과 버튼 글자는 그대로 두고, 이름이 없는 아이콘에만 이름을 보충한다.
    const named = target.matches("[aria-label],[aria-labelledby]") || target.textContent.trim() ||
      target.getAttribute("alt") || target.querySelector("img[alt]:not([alt=''])");
    const attribute = named ? "aria-description" : "aria-label";
    const add = !target.hasAttribute(attribute) && target.getAttribute("aria-label") !== text;
    if (add) target.setAttribute(attribute, text);
    contents.set(target, { text, heading, rows: lines.map(line => ["", line]), attribute: add && attribute });
    if (active === target) show(target);
  }

  function scan(node) {
    if (node.nodeType !== 1 || node === tip) return;
    if (node.getAttribute("title")) takeTitle(node);
    node.querySelectorAll("[title]:not([title=''])").forEach(takeTitle);
  }

  scan(document.body);
  new MutationObserver(records => {
    // 같은 시점에 여러 번 바뀐 제목은 마지막 값만 읽는다.
    const changed = new Set();
    for (const record of records) {
      if (record.type !== "attributes") continue;
      const target = record.target;
      // 우리가 기본 말풍선을 끄려고 비운 것과, 앱이 빈 값으로 바꾼 것을 구분한다.
      if (target.getAttribute("title") === "" && record.oldValue === contents.get(target)?.text) continue;
      changed.add(target);
    }
    changed.forEach(takeTitle);
    for (const record of records) {
      if (record.type === "childList") record.addedNodes.forEach(scan);
    }
    if (active && !active.isConnected) hide();
  }).observe(document.body, { subtree: true, childList: true, attributeOldValue: true, attributeFilter: ["title"] });

  function enter(event) {
    const target = event.target.closest?.("[data-app-tip]");
    // 지도 핀의 같은 설명은 이미 Leaflet이 보여 준다.
    if (target && target !== active && !target.matches(".leaflet-marker-icon")) show(target);
  }
  document.addEventListener("pointerover", enter, true);
  document.addEventListener("pointerout", event => {
    if (active && !active.contains(event.relatedTarget)) hide();
  }, true);
  document.addEventListener("focusin", event => {
    if (event.target.matches(":focus-visible")) enter(event);
  });
  for (const type of ["focusout", "pointerdown", "click", "scroll", "close", "keydown"]) {
    document.addEventListener(type, hide, true);
  }
  window.addEventListener("blur", hide);
  window.addEventListener("resize", hide);
  return { item };
})();
