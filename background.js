const API_URL = "https://api.saidao.cc/saidao/";
const SAIDAO_ORIGIN = "https://saidao.cc";
const ALARM_NAME = "saidao_check_live";
const DEFAULT_INTERVAL_MINUTES = 0.5; // 30 秒
const BADGE_COLOR_LIVE = "#e53935";
const BADGE_COLOR_ERROR = "#f59e0b";
const DEFAULT_ICON_PATH = "icon.png";
const MAX_NOTIFICATION_URL_CACHE = 100;
const FETCH_TIMEOUT_MS = 15000;
const AVATAR_TIMEOUT_MS = 4000;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

const DEFAULT_STORAGE = {
  authToken: "",
  fp: "",
  authUpdatedAt: null,
  authSource: null, // "auto" | "manual" | null
  monitorMode: "all", // "all" | "selected"
  selectedIds: [],
  checkIntervalMinutes: DEFAULT_INTERVAL_MINUTES,
  lastRooms: [],
  prevLiveIds: [],
  hasBaseline: false,
  notificationUrls: {},
  lastStatus: {
    state: "unconfigured", // "ok" | "unconfigured" | "auth_error" | "error"
    message: "尚未配置鉴权信息",
    httpStatus: null,
    checkedAt: null,
    monitoredLiveCount: 0,
    totalLiveCount: 0,
    totalCount: 0,
  },
};

let activeCheckPromise = null;
let autoCaptureDebounceTimer = null;

// ---------------- 工具函数 ----------------

function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return SAIDAO_ORIGIN;
  const trimmed = rawUrl.trim();
  if (!trimmed) return SAIDAO_ORIGIN;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (trimmed.startsWith("/")) return `${SAIDAO_ORIGIN}${trimmed}`;
  return `${SAIDAO_ORIGIN}/${trimmed}`;
}

function normalizeAvatar(rawAvatar) {
  if (!rawAvatar || typeof rawAvatar !== "string") return "";
  const trimmed = rawAvatar.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (trimmed.startsWith("/")) return `${SAIDAO_ORIGIN}${trimmed}`;
  return "";
}

function getRoomKey(raw) {
  if (raw.id !== undefined && raw.id !== null && String(raw.id).trim() !== "") {
    return String(raw.id);
  }
  if (raw.uid !== undefined && raw.uid !== null && String(raw.uid).trim() !== "") {
    return `uid:${String(raw.uid)}`;
  }
  return `name:${String(raw.name || "unknown")}_${String(raw.channel || "")}`;
}

function normalizeRoom(raw) {
  return {
    key: getRoomKey(raw),
    id: raw.id ?? null,
    uid: raw.uid ?? null,
    name: String(raw.name || "未命名主播"),
    channel: String(raw.channel || ""),
    startTime: raw.startTime ?? "",
    status: Number(raw.status) || 0,
    isLive: Number(raw.status) > 0,
    avatar: normalizeAvatar(raw.avatar),
    url: normalizeUrl(raw.url),
    notShow: Boolean(raw.notShow),
    tag: String(raw.tag || ""),
  };
}

function isRoomMonitored(room, monitorMode, selectedSet) {
  if (monitorMode !== "selected") return true;
  return selectedSet.has(room.key);
}

async function getStorageState() {
  const data = await chrome.storage.local.get(DEFAULT_STORAGE);
  return {
    ...DEFAULT_STORAGE,
    ...data,
    selectedIds: Array.isArray(data.selectedIds) ? data.selectedIds : [],
    lastRooms: Array.isArray(data.lastRooms) ? data.lastRooms : [],
    prevLiveIds: Array.isArray(data.prevLiveIds) ? data.prevLiveIds : [],
    notificationUrls:
      data.notificationUrls && typeof data.notificationUrls === "object"
        ? data.notificationUrls
        : {},
    lastStatus: {
      ...DEFAULT_STORAGE.lastStatus,
      ...(data.lastStatus || {}),
    },
  };
}

// ---------------- 角标管理 ----------------

async function updateBadge(statusState, monitoredLiveCount, statusMessage) {
  try {
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: "#ffffff" });
    }

    if (
      statusState === "auth_error" ||
      statusState === "error" ||
      statusState === "unconfigured"
    ) {
      await chrome.action.setBadgeText({ text: "!" });
      await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR_ERROR });
      await chrome.action.setTitle({
        title: `赛道网开播提醒 - ${statusMessage || "接口异常或鉴权失效"}`,
      });
      return;
    }

    if (monitoredLiveCount > 0) {
      const text = monitoredLiveCount > 99 ? "99+" : String(monitoredLiveCount);
      await chrome.action.setBadgeText({ text });
      await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR_LIVE });
      await chrome.action.setTitle({
        title: `赛道网开播提醒 - ${monitoredLiveCount} 位监控主播正在直播`,
      });
    } else {
      await chrome.action.setBadgeText({ text: "" });
      await chrome.action.setTitle({
        title: "赛道网开播提醒 - 当前无监控主播开播",
      });
    }
  } catch (err) {
    console.error("[Saidao] 更新角标失败:", err);
  }
}

async function recalculateBadgeFromCache() {
  const state = await getStorageState();
  const { lastStatus, lastRooms, monitorMode, selectedIds } = state;
  if (lastStatus.state !== "ok") {
    await updateBadge(lastStatus.state, 0, lastStatus.message);
    return lastStatus;
  }

  const selectedSet = new Set(selectedIds);
  const liveRooms = lastRooms.filter((r) => !r.notShow && r.isLive);
  const monitoredLiveCount = liveRooms.filter((r) =>
    isRoomMonitored(r, monitorMode, selectedSet)
  ).length;

  const updatedStatus = {
    ...lastStatus,
    monitoredLiveCount,
    totalLiveCount: liveRooms.length,
    totalCount: lastRooms.filter((r) => !r.notShow).length,
  };

  await chrome.storage.local.set({ lastStatus: updatedStatus });
  await updateBadge("ok", monitoredLiveCount, updatedStatus.message);
  return updatedStatus;
}

// ---------------- 头像拉取与系统通知 ----------------

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const chunks = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(""));
}

async function fetchAvatarAsDataUrl(avatarUrl) {
  if (!avatarUrl) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AVATAR_TIMEOUT_MS);

  try {
    const res = await fetch(avatarUrl, {
      method: "GET",
      credentials: "omit",
      cache: "force-cache",
      signal: controller.signal,
    });
    if (!res.ok) return null;

    const rawType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    // Chrome 系统通知不支持 svg 位图，仅接受常见位图格式
    if (!rawType.startsWith("image/") || rawType === "image/svg+xml") {
      return null;
    }

    const buf = await res.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > MAX_AVATAR_BYTES) {
      return null;
    }

    const base64 = arrayBufferToBase64(buf);
    return `data:${rawType};base64,${base64}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function createNotificationSafe(notificationId, options) {
  return new Promise((resolve) => {
    try {
      chrome.notifications.create(notificationId, options, (createdId) => {
        if (chrome.runtime.lastError || !createdId) {
          resolve(false);
        } else {
          resolve(true);
        }
      });
    } catch {
      resolve(false);
    }
  });
}

async function rememberNotificationUrl(notificationId, url) {
  const state = await getStorageState();
  const map = { ...state.notificationUrls, [notificationId]: url };
  const keys = Object.keys(map);
  if (keys.length > MAX_NOTIFICATION_URL_CACHE) {
    const removeCount = keys.length - MAX_NOTIFICATION_URL_CACHE;
    for (let i = 0; i < removeCount; i++) {
      delete map[keys[i]];
    }
  }
  await chrome.storage.local.set({ notificationUrls: map });
}

async function notifyStreamerLive(room) {
  const notificationId = `saidao_${room.key}_${Date.now()}_${Math.random()
    .toString(36)
    .slice(2, 7)}`;

  const channelPrefix = room.channel ? `[${room.channel}] ` : "";
  const message = room.tag
    ? `${channelPrefix}${room.tag}`
    : `${channelPrefix}正在直播中，点击直达直播间`;

  const baseOptions = {
    type: "basic",
    title: `${room.name} 开播啦！`,
    message,
    contextMessage: "赛道网开播提醒",
    priority: 2,
  };

  let created = false;

  // 1. 优先尝试 fetch 头像转 dataURL（避免防盗链或通知拉取失败）
  if (room.avatar) {
    const dataUrl = await fetchAvatarAsDataUrl(room.avatar);
    if (dataUrl) {
      created = await createNotificationSafe(notificationId, {
        ...baseOptions,
        iconUrl: dataUrl,
      });
    }

    // 2. 若 SW fetch 因 CORS 受限，尝试直接传入远程头像 URL 让 Chrome 原生拉取
    if (!created) {
      created = await createNotificationSafe(notificationId, {
        ...baseOptions,
        iconUrl: room.avatar,
      });
    }
  }

  // 3. 兜底回退到扩展本地默认图标，确保弹窗必出
  if (!created) {
    created = await createNotificationSafe(notificationId, {
      ...baseOptions,
      iconUrl: chrome.runtime.getURL(DEFAULT_ICON_PATH),
    });
  }

  if (created) {
    await rememberNotificationUrl(notificationId, room.url || SAIDAO_ORIGIN);
  }
  return created;
}

// ---------------- 核心巡检逻辑 ----------------

async function runCheckLiveStatus() {
  const state = await getStorageState();
  const { authToken, fp, monitorMode, selectedIds, prevLiveIds, hasBaseline } = state;
  const now = Date.now();

  if (!authToken || !fp) {
    const message =
      !authToken && !fp
        ? "未配置 authorization 和 fp，请打开赛道网同步或手动填写"
        : !authToken
          ? "缺少 authorization 令牌"
          : "缺少 fp 设备指纹";
    const lastStatus = {
      ...state.lastStatus,
      state: "unconfigured",
      message,
      httpStatus: null,
      checkedAt: now,
    };
    await chrome.storage.local.set({ lastStatus });
    await updateBadge("unconfigured", 0, message);
    return { ok: false, status: lastStatus, rooms: state.lastRooms };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(API_URL, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: {
        accept: "application/json",
        authorization: authToken,
        fp: fp,
      },
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) {
      const message =
        res.status === 401
          ? "鉴权已失效 (HTTP 401)，请点击「自动同步登录态」"
          : "访问被拒绝 (HTTP 403)，请打开赛道网过盾或重新同步登录态";
      const lastStatus = {
        ...state.lastStatus,
        state: "auth_error",
        message,
        httpStatus: res.status,
        checkedAt: now,
      };
      await chrome.storage.local.set({ lastStatus });
      await updateBadge("auth_error", 0, message);
      return { ok: false, status: lastStatus, rooms: state.lastRooms };
    }

    if (!res.ok) {
      const message = `接口请求失败 (HTTP ${res.status})`;
      const lastStatus = {
        ...state.lastStatus,
        state: "error",
        message,
        httpStatus: res.status,
        checkedAt: now,
      };
      await chrome.storage.local.set({ lastStatus });
      await updateBadge("error", 0, message);
      return { ok: false, status: lastStatus, rooms: state.lastRooms };
    }

    let json;
    try {
      json = await res.json();
    } catch {
      const message = "接口返回非 JSON（可能需要打开赛道网刷新 Cloudflare 验证）";
      const lastStatus = {
        ...state.lastStatus,
        state: "auth_error",
        message,
        httpStatus: res.status,
        checkedAt: now,
      };
      await chrome.storage.local.set({ lastStatus });
      await updateBadge("auth_error", 0, message);
      return { ok: false, status: lastStatus, rooms: state.lastRooms };
    }

    if (!json || String(json.code) !== "0" || !Array.isArray(json.data)) {
      const codeStr = json?.code !== undefined ? String(json.code) : "unknown";
      const errDetail = json?.msg || json?.message || "返回数据格式异常";
      const looksLikeAuthError =
        codeStr === "401" ||
        codeStr === "403" ||
        /token|auth|登录|鉴权|过期|未授权/i.test(String(errDetail));

      const nextState = looksLikeAuthError ? "auth_error" : "error";
      const message = `接口异常 (code=${codeStr}): ${errDetail}`;
      const lastStatus = {
        ...state.lastStatus,
        state: nextState,
        message,
        httpStatus: res.status,
        checkedAt: now,
      };
      await chrome.storage.local.set({ lastStatus });
      await updateBadge(nextState, 0, message);
      return { ok: false, status: lastStatus, rooms: state.lastRooms };
    }

    // 过滤 notShow === true 并标准化数据
    const visibleRooms = json.data
      .filter((item) => item && !item.notShow)
      .map(normalizeRoom);

    const liveRooms = visibleRooms.filter((r) => r.isLive);
    const selectedSet = new Set(selectedIds);
    const monitoredLiveRooms = liveRooms.filter((r) =>
      isRoomMonitored(r, monitorMode, selectedSet)
    );

    const prevLiveSet = new Set(prevLiveIds);

    // 首次建立基线不群发通知，之后仅对“未开播 -> 开播”且满足监控条件的主播弹窗
    if (hasBaseline) {
      const newlyLiveRooms = monitoredLiveRooms.filter(
        (room) => !prevLiveSet.has(room.key)
      );
      for (const room of newlyLiveRooms) {
        await notifyStreamerLive(room);
      }
    }

    const lastStatus = {
      state: "ok",
      message: "监控正常",
      httpStatus: res.status,
      checkedAt: now,
      monitoredLiveCount: monitoredLiveRooms.length,
      totalLiveCount: liveRooms.length,
      totalCount: visibleRooms.length,
    };

    await chrome.storage.local.set({
      lastRooms: visibleRooms,
      prevLiveIds: liveRooms.map((r) => r.key),
      hasBaseline: true,
      lastStatus,
    });

    await updateBadge("ok", monitoredLiveRooms.length, lastStatus.message);
    return { ok: true, status: lastStatus, rooms: visibleRooms };
  } catch (err) {
    const isAbort = err && err.name === "AbortError";
    const message = isAbort
      ? "请求超时，请检查网络连接"
      : `网络请求异常: ${err?.message || "未知错误"}`;
    const lastStatus = {
      ...state.lastStatus,
      state: "error",
      message,
      httpStatus: null,
      checkedAt: now,
    };
    await chrome.storage.local.set({ lastStatus });
    await updateBadge("error", 0, message);
    return { ok: false, status: lastStatus, rooms: state.lastRooms };
  } finally {
    clearTimeout(timer);
  }
}

function checkLiveStatus() {
  if (!activeCheckPromise) {
    activeCheckPromise = runCheckLiveStatus().finally(() => {
      activeCheckPromise = null;
    });
  }
  return activeCheckPromise;
}

// ---------------- 定时任务管理 ----------------

async function ensureAlarm(intervalMinutes) {
  const safeInterval = Math.max(
    0.5,
    Number(intervalMinutes) || DEFAULT_INTERVAL_MINUTES
  );
  await chrome.alarms.clear(ALARM_NAME);
  chrome.alarms.create(ALARM_NAME, {
    delayInMinutes: safeInterval,
    periodInMinutes: safeInterval,
  });
}

// ---------------- 自动捕获 authorization 与 fp ----------------

function handleWebRequestHeaders(details) {
  // 忽略扩展自身发出的请求，只捕获浏览器页面访问 api.saidao.cc 时的真实请求头
  if (details.tabId === -1) return;
  if (details.initiator && details.initiator.startsWith("chrome-extension://")) {
    return;
  }

  const headers = details.requestHeaders || [];
  let capturedAuth = "";
  let capturedFp = "";

  for (const h of headers) {
    const name = (h.name || "").toLowerCase();
    if (name === "authorization" && h.value) {
      capturedAuth = h.value.trim();
    } else if (name === "fp" && h.value) {
      capturedFp = h.value.trim();
    }
  }

  if (!capturedAuth && !capturedFp) return;

  getStorageState()
    .then(async (state) => {
      const nextAuth = capturedAuth || state.authToken;
      const nextFp = capturedFp || state.fp;

      const changed = nextAuth !== state.authToken || nextFp !== state.fp;
      const needsRecovery = state.lastStatus.state !== "ok";

      if (!changed && !needsRecovery) return;

      await chrome.storage.local.set({
        authToken: nextAuth,
        fp: nextFp,
        authUpdatedAt: Date.now(),
        authSource: "auto",
      });

      if (nextAuth && nextFp) {
        if (autoCaptureDebounceTimer) {
          clearTimeout(autoCaptureDebounceTimer);
        }
        autoCaptureDebounceTimer = setTimeout(() => {
          autoCaptureDebounceTimer = null;
          checkLiveStatus();
        }, 600);
      }
    })
    .catch((err) => {
      console.error("[Saidao] 自动保存鉴权信息失败:", err);
    });
}

try {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    handleWebRequestHeaders,
    { urls: ["https://api.saidao.cc/*"] },
    ["requestHeaders", "extraHeaders"]
  );
} catch {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    handleWebRequestHeaders,
    { urls: ["https://api.saidao.cc/*"] },
    ["requestHeaders"]
  );
}

// ---------------- 打开 / 刷新赛道网同步登录态 ----------------

async function syncAuthViaTab() {
  const tabs = await chrome.tabs.query({ url: ["https://saidao.cc/*"] });
  if (tabs && tabs.length > 0) {
    const target = tabs[0];
    await chrome.tabs.update(target.id, { active: true });
    if (target.windowId !== undefined) {
      await chrome.windows.update(target.windowId, { focused: true }).catch(() => {});
    }
    await chrome.tabs.reload(target.id);
    return { ok: true, action: "reloaded", tabId: target.id };
  }

  const created = await chrome.tabs.create({ url: `${SAIDAO_ORIGIN}/`, active: true });
  return { ok: true, action: "opened", tabId: created.id };
}

// ---------------- 事件监听 ----------------

chrome.runtime.onInstalled.addListener(async () => {
  const state = await getStorageState();
  await chrome.storage.local.set({
    monitorMode: state.monitorMode,
    selectedIds: state.selectedIds,
    checkIntervalMinutes: state.checkIntervalMinutes,
  });
  await ensureAlarm(state.checkIntervalMinutes);
  await checkLiveStatus();
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await getStorageState();
  await ensureAlarm(state.checkIntervalMinutes);
  await checkLiveStatus();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    checkLiveStatus();
  }
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  try {
    const state = await getStorageState();
    const targetUrl = state.notificationUrls[notificationId] || SAIDAO_ORIGIN;
    await chrome.tabs.create({ url: targetUrl, active: true });
    chrome.notifications.clear(notificationId);
  } catch (err) {
    console.error("[Saidao] 打开直播间失败:", err);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  (async () => {
    switch (message.type) {
      case "CHECK_NOW": {
        const result = await checkLiveStatus();
        sendResponse(result);
        break;
      }

      case "SAVE_SETTINGS": {
        const state = await getStorageState();
        const payload = message.payload || {};
        const updates = {};
        let authChanged = false;

        if (typeof payload.authToken === "string") {
          const nextToken = payload.authToken.trim();
          if (nextToken !== state.authToken) {
            updates.authToken = nextToken;
            authChanged = true;
          }
        }
        if (typeof payload.fp === "string") {
          const nextFp = payload.fp.trim();
          if (nextFp !== state.fp) {
            updates.fp = nextFp;
            authChanged = true;
          }
        }
        if (authChanged) {
          updates.authSource = "manual";
          updates.authUpdatedAt = Date.now();
        }
        if (payload.checkIntervalMinutes !== undefined) {
          const interval = Math.max(0.5, Number(payload.checkIntervalMinutes) || 0.5);
          updates.checkIntervalMinutes = interval;
          await ensureAlarm(interval);
        }

        if (Object.keys(updates).length > 0) {
          await chrome.storage.local.set(updates);
        }
        const result = await checkLiveStatus();
        sendResponse(result);
        break;
      }

      case "UPDATE_MONITOR_CONFIG": {
        const payload = message.payload || {};
        const updates = {};
        if (payload.monitorMode === "all" || payload.monitorMode === "selected") {
          updates.monitorMode = payload.monitorMode;
        }
        if (Array.isArray(payload.selectedIds)) {
          updates.selectedIds = [...new Set(payload.selectedIds.map(String))];
        }
        await chrome.storage.local.set(updates);
        const updatedStatus = await recalculateBadgeFromCache();
        sendResponse({ ok: true, status: updatedStatus });
        break;
      }

      case "SYNC_AUTH": {
        const res = await syncAuthViaTab();
        sendResponse(res);
        break;
      }

      case "TEST_NOTIFICATION": {
        const state = await getStorageState();
        const sample =
          state.lastRooms.find((r) => r.isLive && r.avatar) ||
          state.lastRooms.find((r) => r.avatar) || {
            key: "test",
            name: "测试主播",
            channel: "赛道网",
            tag: "开播提醒弹窗与头像测试（点击可打开赛道网）",
            avatar: "",
            url: SAIDAO_ORIGIN,
          };
        const ok = await notifyStreamerLive(sample);
        sendResponse({ ok });
        break;
      }

      default:
        sendResponse({ ok: false, error: "Unknown message type" });
    }
  })().catch((err) => {
    console.error("[Saidao] 处理消息失败:", err);
    sendResponse({ ok: false, error: err?.message || "Internal error" });
  });

  return true; // 保持异步消息通道
});
