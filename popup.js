const STORAGE_DEFAULTS = {
  authToken: "",
  fp: "",
  authUpdatedAt: null,
  authSource: null,
  monitorMode: "all",
  selectedIds: [],
  checkIntervalMinutes: 0.5,
  lastRooms: [],
  lastStatus: {
    state: "unconfigured",
    message: "尚未配置鉴权信息",
    httpStatus: null,
    checkedAt: null,
    monitoredLiveCount: 0,
    totalLiveCount: 0,
    totalCount: 0,
  },
};

let uiState = {
  ...STORAGE_DEFAULTS,
  searchQuery: "",
  statusFilter: "all", // "all" | "live" | "offline"
  settingsOpen: false,
  userToggledSettings: false,
  isChecking: false,
};

// ---------------- DOM 引用 ----------------
const el = {
  livePill: document.getElementById("live-pill"),
  liveCountText: document.getElementById("live-count-text"),
  totalLiveText: document.getElementById("total-live-text"),
  lastCheckText: document.getElementById("last-check-text"),
  btnCheck: document.getElementById("btn-check"),
  btnSettings: document.getElementById("btn-settings"),
  authDot: document.getElementById("auth-dot"),

  statusBanner: document.getElementById("status-banner"),
  statusBadge: document.getElementById("status-badge"),
  statusMessage: document.getElementById("status-message"),
  btnBannerSync: document.getElementById("btn-banner-sync"),

  settingsPanel: document.getElementById("settings-panel"),
  authMetaText: document.getElementById("auth-meta-text"),
  btnSyncAuth: document.getElementById("btn-sync-auth"),
  btnToggleToken: document.getElementById("btn-toggle-token"),
  inputAuth: document.getElementById("input-auth"),
  inputFp: document.getElementById("input-fp"),
  selectInterval: document.getElementById("select-interval"),
  btnSaveSettings: document.getElementById("btn-save-settings"),
  btnTestNotify: document.getElementById("btn-test-notify"),
  settingsFeedback: document.getElementById("settings-feedback"),

  modeAll: document.getElementById("mode-all"),
  modeSelected: document.getElementById("mode-selected"),
  selectedCountBadge: document.getElementById("selected-count-badge"),
  searchInput: document.getElementById("search-input"),
  btnClearSearch: document.getElementById("btn-clear-search"),
  pillBtns: Array.from(document.querySelectorAll(".pill-btn")),
  bulkBar: document.getElementById("bulk-bar"),
  btnSelectVisible: document.getElementById("btn-select-visible"),
  btnClearSelected: document.getElementById("btn-clear-selected"),

  streamerList: document.getElementById("streamer-list"),
};

// ---------------- 工具函数 ----------------

function formatClockTime(ts) {
  if (!ts) return "尚未检查";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "尚未检查";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatStartTime(raw) {
  if (!raw) return "";
  if (typeof raw === "number") {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")} 开播`;
    }
  }
  const str = String(raw).trim();
  if (!str) return "";
  // 匹配 YYYY-MM-DD HH:mm:ss 中的 HH:mm
  const match = str.match(/(\d{1,2}:\d{2})(?::\d{2})?/);
  if (match) return `${match[1]} 开播`;
  return str;
}

function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(res || { ok: false });
      }
    });
  });
}

let feedbackTimer = null;
function showSettingsFeedback(text, isOk = true) {
  if (feedbackTimer) clearTimeout(feedbackTimer);
  el.settingsFeedback.textContent = text;
  el.settingsFeedback.className = `settings-feedback ${isOk ? "is-ok" : "is-err"}`;
  feedbackTimer = setTimeout(() => {
    el.settingsFeedback.classList.add("hidden");
  }, 4000);
}

// ---------------- 数据筛选与渲染 ----------------

function getFilteredRooms() {
  const query = uiState.searchQuery.trim().toLowerCase();
  const selectedSet = new Set(uiState.selectedIds);

  const visible = (uiState.lastRooms || []).filter((room) => {
    if (!room || room.notShow) return false;
    if (uiState.statusFilter === "live" && !room.isLive) return false;
    if (uiState.statusFilter === "offline" && room.isLive) return false;

    if (query) {
      const hay = `${room.name || ""} ${room.channel || ""} ${room.tag || ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  // 排序：直播中优先 -> 仅监控勾选模式下已勾选优先 -> 按原顺序/名称
  return visible.sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    if (uiState.monitorMode === "selected") {
      const aSel = selectedSet.has(a.key);
      const bSel = selectedSet.has(b.key);
      if (aSel !== bSel) return aSel ? -1 : 1;
    }
    return String(a.name || "").localeCompare(String(b.name || ""), "zh-CN");
  });
}

function renderHeaderAndStatus() {
  const status = uiState.lastStatus || STORAGE_DEFAULTS.lastStatus;
  const selectedSet = new Set(uiState.selectedIds);
  const rooms = (uiState.lastRooms || []).filter((r) => r && !r.notShow);
  const totalLive = rooms.filter((r) => r.isLive).length;
  const monitoredLive = rooms.filter(
    (r) => r.isLive && (uiState.monitorMode !== "selected" || selectedSet.has(r.key))
  ).length;

  // 在线计数与检查时间
  el.liveCountText.textContent = `${monitoredLive} 直播中`;
  el.livePill.classList.toggle("is-zero", monitoredLive === 0);
  el.totalLiveText.textContent = `全站在线 ${totalLive} / ${rooms.length}`;
  el.lastCheckText.textContent = status.checkedAt
    ? `检查于 ${formatClockTime(status.checkedAt)}`
    : "尚未检查";

  // 鉴权状态条 & 设置按钮指示点
  const hasAuth = Boolean(uiState.authToken && uiState.fp);
  let bannerClass = "is-ok";
  let badgeText = "鉴权正常";
  let msgText = status.message || "监控正常运行中";
  let dotClass = "is-ok";
  let actionText = "打开赛道网";

  if (!hasAuth || status.state === "unconfigured") {
    bannerClass = "is-warn";
    badgeText = "未配置";
    msgText = status.message || "未配置鉴权，请同步登录态或手动填写";
    dotClass = "is-warn";
    actionText = "自动同步";
  } else if (status.state === "auth_error") {
    bannerClass = "is-err";
    badgeText = status.httpStatus ? `${status.httpStatus} 失效` : "鉴权失效";
    msgText = status.message || "登录态已过期，请重新同步";
    dotClass = "is-err";
    actionText = "重新同步";
  } else if (status.state === "error") {
    bannerClass = "is-err";
    badgeText = "接口异常";
    msgText = status.message || "请求接口失败";
    dotClass = "is-err";
    actionText = "同步/重试";
  } else {
    const sourceLabel =
      uiState.authSource === "auto"
        ? "自动捕获"
        : uiState.authSource === "manual"
          ? "手动配置"
          : "已配置";
    const intervalLabel =
      uiState.checkIntervalMinutes < 1
        ? `${Math.round(uiState.checkIntervalMinutes * 60)}秒`
        : `${uiState.checkIntervalMinutes}分钟`;
    msgText = `${sourceLabel} · 每 ${intervalLabel} 自动巡检`;
  }

  el.statusBanner.className = `status-banner ${bannerClass}`;
  el.statusBadge.textContent = badgeText;
  el.statusMessage.textContent = msgText;
  el.statusMessage.title = msgText;
  el.btnBannerSync.textContent = actionText;
  el.authDot.className = `status-dot ${dotClass}`;

  // 设置面板头部元信息
  if (!hasAuth) {
    el.authMetaText.textContent = "未配置";
  } else {
    const src = uiState.authSource === "auto" ? "自动同步" : "手动保存";
    const timeStr = uiState.authUpdatedAt ? ` · ${formatClockTime(uiState.authUpdatedAt)}` : "";
    el.authMetaText.textContent = `${src}${timeStr}`;
  }

  // 如果未配置且用户没手动关闭设置面板，默认展开方便上手
  if (!uiState.userToggledSettings && (!hasAuth || status.state === "auth_error")) {
    uiState.settingsOpen = true;
  }
  el.settingsPanel.classList.toggle("hidden", !uiState.settingsOpen);
  el.btnSettings.classList.toggle("is-active", uiState.settingsOpen);
}

function renderControls() {
  const isSelectedMode = uiState.monitorMode === "selected";
  el.modeAll.classList.toggle("is-active", !isSelectedMode);
  el.modeSelected.classList.toggle("is-active", isSelectedMode);
  el.selectedCountBadge.textContent = String(uiState.selectedIds.length);
  el.bulkBar.classList.toggle("hidden", !isSelectedMode);
  el.btnClearSearch.classList.toggle("hidden", !uiState.searchQuery);

  for (const btn of el.pillBtns) {
    btn.classList.toggle("is-active", btn.dataset.filter === uiState.statusFilter);
  }
}

function renderStreamerList() {
  const rooms = getFilteredRooms();
  const selectedSet = new Set(uiState.selectedIds);
  const isSelectedMode = uiState.monitorMode === "selected";

  el.streamerList.innerHTML = "";

  if (rooms.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";

    const title = document.createElement("div");
    title.className = "empty-title";
    const desc = document.createElement("div");
    desc.className = "empty-desc";

    if (!uiState.authToken || !uiState.fp) {
      title.textContent = "等待同步登录态";
      desc.textContent = "点击上方「自动同步登录态」打开赛道网，或手动填入 authorization 与 fp 即可拉取主播列表。";
    } else if ((uiState.lastRooms || []).length === 0) {
      title.textContent = "暂无主播数据";
      desc.textContent = "点击右上角「检查」拉取最新主播列表；若提示 401/403，请先打开赛道网刷新登录态。";
    } else {
      title.textContent = "没有匹配的主播";
      desc.textContent = "尝试清空搜索关键字或切换「全部 / 直播中 / 未开播」筛选条件。";
    }

    empty.appendChild(title);
    empty.appendChild(desc);
    el.streamerList.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();

  for (const room of rooms) {
    const isChecked = selectedSet.has(room.key);
    const card = document.createElement("div");
    card.className = "streamer-card";
    if (room.isLive) card.classList.add("is-live");
    if (isSelectedMode && !isChecked) card.classList.add("is-dimmed");

    // 勾选框
    const checkWrap = document.createElement("label");
    checkWrap.className = "check-wrap";
    checkWrap.title = isChecked ? "取消勾选该主播" : "勾选监控该主播";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "streamer-checkbox";
    checkbox.checked = isChecked;
    checkbox.addEventListener("change", () => toggleSelectRoom(room.key, checkbox.checked));
    checkWrap.appendChild(checkbox);

    // 主播头像
    const avatarWrap = document.createElement("div");
    avatarWrap.className = "avatar-wrap";
    avatarWrap.title = `打开 ${room.name} 的直播间`;
    avatarWrap.addEventListener("click", () => openRoomUrl(room.url));

    const img = document.createElement("img");
    img.className = "avatar-img";
    img.src = room.avatar || "icon.png";
    img.alt = room.name;
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => {
      if (!img.src.endsWith("icon.png")) {
        img.src = "icon.png";
      }
    });
    avatarWrap.appendChild(img);

    if (room.isLive) {
      const liveDot = document.createElement("span");
      liveDot.className = "avatar-live-dot";
      avatarWrap.appendChild(liveDot);
    }

    // 主播信息
    const info = document.createElement("div");
    info.className = "streamer-info";
    info.addEventListener("click", () => openRoomUrl(room.url));

    const top = document.createElement("div");
    top.className = "streamer-top";

    const nameSpan = document.createElement("span");
    nameSpan.className = "streamer-name";
    nameSpan.textContent = room.name;
    nameSpan.title = room.name;
    top.appendChild(nameSpan);

    if (room.channel) {
      const channelSpan = document.createElement("span");
      channelSpan.className = "channel-badge";
      channelSpan.textContent = room.channel;
      top.appendChild(channelSpan);
    }

    const stateBadge = document.createElement("span");
    stateBadge.className = `state-badge ${room.isLive ? "is-live" : "is-offline"}`;
    stateBadge.textContent = room.isLive ? "直播中" : "未开播";
    top.appendChild(stateBadge);

    const sub = document.createElement("div");
    sub.className = "streamer-sub";

    const tagSpan = document.createElement("span");
    tagSpan.className = "streamer-tag";
    tagSpan.textContent = room.tag || (room.isLive ? "正在直播" : "暂无直播标题");
    tagSpan.title = room.tag || "";
    sub.appendChild(tagSpan);

    if (room.isLive && room.startTime) {
      const timeText = formatStartTime(room.startTime);
      if (timeText) {
        const timeSpan = document.createElement("span");
        timeSpan.className = "streamer-time";
        timeSpan.textContent = timeText;
        sub.appendChild(timeSpan);
      }
    }

    info.appendChild(top);
    info.appendChild(sub);

    // 跳转按钮
    const openBtn = document.createElement("button");
    openBtn.className = "open-btn";
    openBtn.title = `前往直播间：${room.url}`;
    openBtn.innerHTML = `
      <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
        <polyline points="15 3 21 3 21 9" />
        <line x1="10" y1="14" x2="21" y2="3" />
      </svg>
    `;
    openBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openRoomUrl(room.url);
    });

    card.appendChild(checkWrap);
    card.appendChild(avatarWrap);
    card.appendChild(info);
    card.appendChild(openBtn);
    fragment.appendChild(card);
  }

  el.streamerList.appendChild(fragment);
}

function syncFormInputsFromState() {
  // 仅在输入框未聚焦时同步，避免覆盖用户正在输入的内容
  if (document.activeElement !== el.inputAuth) {
    el.inputAuth.value = uiState.authToken || "";
  }
  if (document.activeElement !== el.inputFp) {
    el.inputFp.value = uiState.fp || "";
  }
  const intervalVal = String(uiState.checkIntervalMinutes || 0.5);
  if (Array.from(el.selectInterval.options).some((opt) => opt.value === intervalVal)) {
    el.selectInterval.value = intervalVal;
  }
}

function renderAll() {
  renderHeaderAndStatus();
  renderControls();
  renderStreamerList();
  syncFormInputsFromState();
}

// ---------------- 交互操作 ----------------

function openRoomUrl(url) {
  if (!url) return;
  chrome.tabs.create({ url, active: true });
}

async function toggleSelectRoom(roomKey, checked) {
  const nextSet = new Set(uiState.selectedIds);
  if (checked) {
    nextSet.add(roomKey);
  } else {
    nextSet.delete(roomKey);
  }
  uiState.selectedIds = Array.from(nextSet);
  renderHeaderAndStatus();
  renderControls();
  renderStreamerList();

  await sendMessage({
    type: "UPDATE_MONITOR_CONFIG",
    payload: { selectedIds: uiState.selectedIds },
  });
}

async function setMonitorMode(mode) {
  if (uiState.monitorMode === mode) return;
  uiState.monitorMode = mode;
  renderHeaderAndStatus();
  renderControls();
  renderStreamerList();

  await sendMessage({
    type: "UPDATE_MONITOR_CONFIG",
    payload: { monitorMode: mode },
  });
}

async function triggerCheckNow() {
  if (uiState.isChecking) return;
  uiState.isChecking = true;
  el.btnCheck.disabled = true;
  el.btnCheck.classList.add("is-spinning");

  try {
    const res = await sendMessage({ type: "CHECK_NOW" });
    if (res && res.status) {
      uiState.lastStatus = res.status;
    }
    if (res && Array.isArray(res.rooms)) {
      uiState.lastRooms = res.rooms;
    }
    renderAll();
  } finally {
    uiState.isChecking = false;
    el.btnCheck.disabled = false;
    el.btnCheck.classList.remove("is-spinning");
  }
}

async function triggerSyncAuth() {
  const res = await sendMessage({ type: "SYNC_AUTH" });
  if (res && res.ok) {
    const hint =
      res.action === "reloaded"
        ? "已切换到赛道网标签页并刷新，加载完成后将自动同步鉴权"
        : "已打开赛道网，登录并加载页面后将自动同步鉴权";
    showSettingsFeedback(hint, true);
  } else {
    showSettingsFeedback("打开赛道网失败，请手动访问 https://saidao.cc", false);
  }
}

// ---------------- 事件绑定 ----------------

el.btnCheck.addEventListener("click", triggerCheckNow);

el.btnSettings.addEventListener("click", () => {
  uiState.userToggledSettings = true;
  uiState.settingsOpen = !uiState.settingsOpen;
  el.settingsPanel.classList.toggle("hidden", !uiState.settingsOpen);
  el.btnSettings.classList.toggle("is-active", uiState.settingsOpen);
});

el.btnBannerSync.addEventListener("click", triggerSyncAuth);
el.btnSyncAuth.addEventListener("click", triggerSyncAuth);

el.btnToggleToken.addEventListener("click", () => {
  const isHidden = el.inputAuth.type === "password";
  el.inputAuth.type = isHidden ? "text" : "password";
  el.btnToggleToken.textContent = isHidden ? "隐藏" : "显示";
});

el.btnSaveSettings.addEventListener("click", async () => {
  const authToken = el.inputAuth.value.trim();
  const fp = el.inputFp.value.trim();
  const checkIntervalMinutes = Number(el.selectInterval.value) || 0.5;

  el.btnSaveSettings.disabled = true;
  el.btnSaveSettings.textContent = "保存并检查中...";

  try {
    const res = await sendMessage({
      type: "SAVE_SETTINGS",
      payload: { authToken, fp, checkIntervalMinutes },
    });

    await loadFromStorage();
    if (res && res.ok) {
      showSettingsFeedback("保存成功，接口验证通过！", true);
    } else {
      const msg = res?.status?.message || res?.error || "已保存，但接口检查未通过";
      showSettingsFeedback(msg, false);
    }
  } finally {
    el.btnSaveSettings.disabled = false;
    el.btnSaveSettings.textContent = "保存并立即检查";
  }
});

el.btnTestNotify.addEventListener("click", async () => {
  el.btnTestNotify.disabled = true;
  try {
    const res = await sendMessage({ type: "TEST_NOTIFICATION" });
    if (res && res.ok) {
      showSettingsFeedback("测试通知已发送，请注意查看系统弹窗", true);
    } else {
      showSettingsFeedback("发送测试通知失败，请确认系统未屏蔽 Chrome 通知", false);
    }
  } finally {
    el.btnTestNotify.disabled = false;
  }
});

el.modeAll.addEventListener("click", () => setMonitorMode("all"));
el.modeSelected.addEventListener("click", () => setMonitorMode("selected"));

el.searchInput.addEventListener("input", () => {
  uiState.searchQuery = el.searchInput.value;
  renderControls();
  renderStreamerList();
});

el.btnClearSearch.addEventListener("click", () => {
  uiState.searchQuery = "";
  el.searchInput.value = "";
  renderControls();
  renderStreamerList();
  el.searchInput.focus();
});

for (const btn of el.pillBtns) {
  btn.addEventListener("click", () => {
    uiState.statusFilter = btn.dataset.filter || "all";
    renderControls();
    renderStreamerList();
  });
}

el.btnSelectVisible.addEventListener("click", async () => {
  const visible = getFilteredRooms();
  const nextSet = new Set(uiState.selectedIds);
  for (const r of visible) {
    nextSet.add(r.key);
  }
  uiState.selectedIds = Array.from(nextSet);
  renderHeaderAndStatus();
  renderControls();
  renderStreamerList();
  await sendMessage({
    type: "UPDATE_MONITOR_CONFIG",
    payload: { selectedIds: uiState.selectedIds },
  });
});

el.btnClearSelected.addEventListener("click", async () => {
  uiState.selectedIds = [];
  renderHeaderAndStatus();
  renderControls();
  renderStreamerList();
  await sendMessage({
    type: "UPDATE_MONITOR_CONFIG",
    payload: { selectedIds: [] },
  });
});

// ---------------- 初始化与实时监听 ----------------

async function loadFromStorage() {
  const data = await chrome.storage.local.get(STORAGE_DEFAULTS);
  uiState = {
    ...uiState,
    ...data,
    selectedIds: Array.isArray(data.selectedIds) ? data.selectedIds : [],
    lastRooms: Array.isArray(data.lastRooms) ? data.lastRooms : [],
    lastStatus: {
      ...STORAGE_DEFAULTS.lastStatus,
      ...(data.lastStatus || {}),
    },
  };
  renderAll();
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  const relevantKeys = [
    "authToken",
    "fp",
    "authUpdatedAt",
    "authSource",
    "monitorMode",
    "selectedIds",
    "checkIntervalMinutes",
    "lastRooms",
    "lastStatus",
  ];
  if (relevantKeys.some((k) => k in changes)) {
    loadFromStorage();
  }
});

(async function init() {
  await loadFromStorage();
  // 如果已配置鉴权且超过 15 秒未检查，打开 Popup 时顺便静默刷新一次
  const checkedAt = uiState.lastStatus?.checkedAt || 0;
  if (uiState.authToken && uiState.fp && Date.now() - checkedAt > 15000) {
    triggerCheckNow();
  }
})();
