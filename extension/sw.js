// Live Text for Video — service worker
//
// 负责三件事：
//   1. capture          截取当前可见标签页（带限流排队与配额退避重试，绕开跨域 canvas 污染）
//   2. ocr / ping       把图片交给本机 OCR 后端（Native Messaging，带请求级超时防死锁）
//   3. get-frame-offset 在扩展隔离通道中中转跨源 iframe 到顶层视口的坐标偏移（防止页面 JS 伪造或探测）
//
// 使用带空闲自动回收的 connectNative 常驻连接，避免每次识别都冷启动进程和重新加载 Vision 模型
// （实测热连接可将单次 OCR 延迟从 ~580ms 降至 ~210ms）。

const HOST_NAME = 'com.livetext.videoocr';
const DEFAULT_LANGS = ['auto'];
const IDLE_DISCONNECT_MS = 45_000;
const PING_TIMEOUT_MS = 4_000;
const OCR_TIMEOUT_MS = 15_000;

let nativePort = null;
let portServedOnce = false;
let idleTimer = null;
let inFlight = null;
let inFlightTimer = null;
const pendingQueue = [];

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function clearInFlightTimer() {
  if (inFlightTimer !== null) {
    clearTimeout(inFlightTimer);
    inFlightTimer = null;
  }
}

function disconnectCurrentPort() {
  clearIdleTimer();
  const p = nativePort;
  nativePort = null;
  portServedOnce = false;
  if (p) {
    try {
      p.disconnect();
    } catch (_) {}
  }
}

function scheduleIdleDisconnect() {
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!inFlight && pendingQueue.length === 0 && nativePort) {
      disconnectCurrentPort();
    }
  }, IDLE_DISCONNECT_MS);
}

function failAllPending(errorMessage) {
  clearInFlightTimer();
  const err = { ok: false, error: '本机 OCR 后端未连接：' + errorMessage };
  if (inFlight) {
    const cur = inFlight;
    inFlight = null;
    try {
      cur.sendResponse(err);
    } catch (_) {}
  }
  while (pendingQueue.length > 0) {
    const item = pendingQueue.shift();
    try {
      item.sendResponse(err);
    } catch (_) {}
  }
}

function startInFlightTimer(item) {
  clearInFlightTimer();
  const timeoutMs = item.timeoutMs || OCR_TIMEOUT_MS;
  inFlightTimer = setTimeout(() => {
    inFlightTimer = null;
    if (inFlight !== item) return;
    inFlight = null;
    // 强制断开可能卡死的子进程，防止全浏览器队列永久死锁
    disconnectCurrentPort();
    try {
      item.sendResponse({
        ok: false,
        error: item.payload && item.payload.ping
          ? '本机 OCR 引擎响应超时'
          : '本机 OCR 识别超时，已自动重置引擎，请重试',
      });
    } catch (_) {}
    if (pendingQueue.length > 0) {
      pumpQueue();
    }
  }, timeoutMs);
}

function ensureNativePort() {
  if (nativePort) return nativePort;
  const port = chrome.runtime.connectNative(HOST_NAME);
  nativePort = port;
  portServedOnce = false;

  port.onMessage.addListener((resp) => {
    if (nativePort !== port) return;
    portServedOnce = true;
    clearInFlightTimer();
    const cur = inFlight;
    inFlight = null;
    if (cur) {
      try {
        cur.sendResponse(resp || { ok: false, error: '后端返回为空' });
      } catch (_) {}
    }
    if (pendingQueue.length > 0) {
      pumpQueue();
    } else {
      scheduleIdleDisconnect();
    }
  });

  port.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError
      ? chrome.runtime.lastError.message
      : '连接已断开';
    if (nativePort !== port) return;
    const wasWarm = portServedOnce;
    nativePort = null;
    portServedOnce = false;
    clearIdleTimer();
    clearInFlightTimer();

    // 若已服务过的常驻进程被外部意外关闭，对当前请求自动冷启重试一次
    if (inFlight && wasWarm && !inFlight.retried) {
      inFlight.retried = true;
      pendingQueue.unshift(inFlight);
      inFlight = null;
      pumpQueue();
      return;
    }

    // 热连接中途异常断开且已重试过：仅失败当前请求并继续消费后续队列，不误杀其他标签页请求；
    // 冷启动即连接失败（如未运行 install.sh）才批量失败全部排队请求。
    if (wasWarm && inFlight) {
      const cur = inFlight;
      inFlight = null;
      try {
        cur.sendResponse({ ok: false, error: '本机 OCR 后端异常断开：' + errMsg });
      } catch (_) {}
      if (pendingQueue.length > 0) {
        pumpQueue();
      }
      return;
    }

    failAllPending(errMsg);
  });

  return port;
}

function pumpQueue() {
  if (inFlight || pendingQueue.length === 0) return;
  clearIdleTimer();

  let port;
  try {
    port = ensureNativePort();
  } catch (e) {
    failAllPending(e && e.message ? e.message : String(e));
    return;
  }

  inFlight = pendingQueue.shift();
  startInFlightTimer(inFlight);
  try {
    port.postMessage(inFlight.payload);
  } catch (e) {
    const wasWarm = portServedOnce;
    clearInFlightTimer();
    disconnectCurrentPort();
    if (wasWarm && !inFlight.retried) {
      inFlight.retried = true;
      pendingQueue.unshift(inFlight);
      inFlight = null;
      pumpQueue();
    } else {
      failAllPending(e && e.message ? e.message : String(e));
    }
  }
}

// ---------- captureVisibleTab 节流队列（规避 MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND=2 配额报错） ----------

const CAPTURE_WINDOW_MS = 1080;
const MAX_CAPTURES_PER_WINDOW = 2;
const captureTimestamps = [];
const captureQueue = [];
let captureRunning = false;
let captureDelayTimer = null;

function pruneCaptureTimestamps(now) {
  while (captureTimestamps.length > 0 && now - captureTimestamps[0] >= CAPTURE_WINDOW_MS) {
    captureTimestamps.shift();
  }
}

function pumpCaptureQueue() {
  if (captureRunning || captureQueue.length === 0) return;
  if (captureDelayTimer !== null) return;

  const now = Date.now();
  pruneCaptureTimestamps(now);
  if (captureTimestamps.length >= MAX_CAPTURES_PER_WINDOW) {
    const waitMs = Math.max(20, captureTimestamps[0] + CAPTURE_WINDOW_MS - now);
    captureDelayTimer = setTimeout(() => {
      captureDelayTimer = null;
      pumpCaptureQueue();
    }, waitMs);
    return;
  }

  const item = captureQueue.shift();
  captureRunning = true;

  const finish = () => {
    captureRunning = false;
    pumpCaptureQueue();
  };

  const runActualCapture = (windowId) => {
    captureTimestamps.push(Date.now());
    // content.js 裁剪后会立即按 0.92 质量编码 JPEG，此处直接用 quality:95 JPEG
    // 可避免 4K/5K 视口无损 PNG 编解码与 5~15MB IPC 传输开销。
    chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 95 }, (dataUrl) => {
      const err = chrome.runtime.lastError;
      if (err) {
        const msg = err.message || String(err);
        if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(msg) && item.retries < 1) {
          item.retries += 1;
          captureQueue.unshift(item);
          captureRunning = false;
          captureDelayTimer = setTimeout(() => {
            captureDelayTimer = null;
            pumpCaptureQueue();
          }, 600);
          return;
        }
        try {
          item.sendResponse({ ok: false, error: msg });
        } catch (_) {}
        finish();
        return;
      }
      try {
        item.sendResponse({ ok: true, dataUrl });
      } catch (_) {}
      finish();
    });
  };

  // 若经过排队等待，先复核发起抓帧的标签页是否仍处于激活态，避免截到用户刚切过去的其它页面
  if (item.tabId != null) {
    chrome.tabs.get(item.tabId, (freshTab) => {
      if (chrome.runtime.lastError || !freshTab || !freshTab.active) {
        try {
          item.sendResponse({
            ok: false,
            error: '为避免切换当前标签页，后台标签页无法截图；请切回此标签页后再识别',
          });
        } catch (_) {}
        finish();
        return;
      }
      runActualCapture(freshTab.windowId);
    });
  } else {
    runActualCapture(item.windowId);
  }
}

// ---------- 跨源 iframe 坐标偏移中转（走扩展隔离通道，杜绝页面 JS 伪造与指纹探测） ----------

const FRAME_OFFSET_TIMEOUT_MS = 800;
const MAX_FRAME_DEPTH = 8;
const pendingFrameNonces = new Map();

function makeNonce() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'lt_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '_' + Math.random().toString(36).slice(2);
}

function finishFrameOffsetReq(req, result) {
  if (req.done) return;
  req.done = true;
  if (req.timer !== null) {
    clearTimeout(req.timer);
    req.timer = null;
  }
  if (req.activeNonce) {
    pendingFrameNonces.delete(req.activeNonce);
    req.activeNonce = null;
  }
  try {
    req.sendResponse(result);
  } catch (_) {}
}

function requestNextFrameHop(req) {
  if (req.done) return;
  if (req.boxes.length >= MAX_FRAME_DEPTH) {
    finishFrameOffsetReq(req, { ok: false });
    return;
  }
  const nonce = makeNonce();
  req.activeNonce = nonce;
  pendingFrameNonces.set(nonce, req);

  chrome.tabs.sendMessage(
    req.tabId,
    { type: 'frame-offset-ping-parent', nonce },
    { frameId: req.curFrameId },
    () => {
      if (chrome.runtime.lastError) {
        finishFrameOffsetReq(req, { ok: false });
      }
    }
  );
}

function handleGetFrameOffset(sender, sendResponse) {
  const tab = sender.tab;
  const frameId = sender.frameId;
  if (!tab || tab.id == null || typeof frameId !== 'number') {
    sendResponse({ ok: false });
    return false;
  }
  if (frameId === 0) {
    sendResponse({ ok: true, isTop: true });
    return false;
  }

  const req = {
    tabId: tab.id,
    curFrameId: frameId,
    boxes: [],
    activeNonce: null,
    done: false,
    sendResponse,
    timer: null,
  };
  req.timer = setTimeout(() => {
    finishFrameOffsetReq(req, { ok: false });
  }, FRAME_OFFSET_TIMEOUT_MS);

  requestNextFrameHop(req);
  return true;
}

function handleFrameOffsetReport(msg, sender) {
  const nonce = msg && typeof msg.nonce === 'string' ? msg.nonce : null;
  if (!nonce || !pendingFrameNonces.has(nonce)) return;
  const req = pendingFrameNonces.get(nonce);
  if (!req || req.done) return;

  const tab = sender.tab;
  const reporterFrameId = sender.frameId;
  if (!tab || tab.id !== req.tabId || typeof reporterFrameId !== 'number') return;
  // 上报者必须是父级 frame，不能是当前子 frame 自己
  if (reporterFrameId === req.curFrameId) return;

  const box = msg.box;
  if (
    !box ||
    !Number.isFinite(box.x) ||
    !Number.isFinite(box.y) ||
    !Number.isFinite(box.w) ||
    !Number.isFinite(box.h)
  ) {
    return;
  }

  // 一次性消费该跳 nonce
  pendingFrameNonces.delete(nonce);
  req.activeNonce = null;
  req.boxes.push(box);

  if (reporterFrameId === 0) {
    const vp = msg.viewport || {};
    const topW = Number.isFinite(vp.w) && vp.w > 0 ? vp.w : 0;
    const topH = Number.isFinite(vp.h) && vp.h > 0 ? vp.h : 0;
    let ox = 0;
    let oy = 0;
    let scaleX = 1;
    let scaleY = 1;
    let clipL = 0;
    let clipT = 0;
    let clipR = topW;
    let clipB = topH;
    // req.boxes 顺序为 [最内层 iframe, ..., 最外层 iframe]；从顶层向下按每层缩放因子累加并求交
    for (let i = req.boxes.length - 1; i >= 0; i--) {
      const b = req.boxes[i];
      ox += b.x * scaleX;
      oy += b.y * scaleY;
      const bw = b.w * scaleX;
      const bh = b.h * scaleY;
      clipL = Math.max(clipL, ox);
      clipT = Math.max(clipT, oy);
      clipR = Math.min(clipR, ox + bw);
      clipB = Math.min(clipB, oy + bh);
      const sx = Number.isFinite(b.scaleX) && b.scaleX > 0 ? b.scaleX : 1;
      const sy = Number.isFinite(b.scaleY) && b.scaleY > 0 ? b.scaleY : 1;
      scaleX *= sx;
      scaleY *= sy;
    }
    finishFrameOffsetReq(req, {
      ok: true,
      ox,
      oy,
      scaleX,
      scaleY,
      clipL,
      clipT,
      clipR,
      clipB,
      topW,
      topH,
    });
    return;
  }

  // 多级嵌套 iframe：继续向上追踪父帧
  req.curFrameId = reporterFrameId;
  requestNextFrameHop(req);
}

// ---------- 快捷键多 iframe 单帧选举 + 消息入口 ----------

const SHORTCUT_PROBE_WAIT_MS = 120;
const pendingShortcutProbes = new Map();

function electAndToggleIframe(tabId) {
  const probeId = makeNonce();
  const stateObj = {
    tabId,
    candidates: [],
    timer: null,
  };
  stateObj.timer = setTimeout(() => {
    pendingShortcutProbes.delete(probeId);
    if (!stateObj.candidates.length) return;
    // 优先级：已有活跃文字层/识别中 > 当前聚焦 iframe > 视频面积最大
    stateObj.candidates.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      if (a.focused !== b.focused) return a.focused ? -1 : 1;
      return b.area - a.area;
    });
    const winner = stateObj.candidates[0];
    chrome.tabs.sendMessage(tabId, { type: 'toggle-livetext' }, { frameId: winner.frameId }, () => {
      void chrome.runtime.lastError;
    });
  }, SHORTCUT_PROBE_WAIT_MS);
  pendingShortcutProbes.set(probeId, stateObj);

  // 向所有子 iframe 广播只读探测，由各帧上报候选信息，避免多个 iframe 并发暂停与截屏
  chrome.tabs.sendMessage(tabId, { type: 'probe-livetext-target', probeId }, () => {
    void chrome.runtime.lastError;
  });
}

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'toggle-livetext') return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || tab.id == null) return;
    // 优先询问顶层 frame；若顶层无主视频，再经只读探测选出唯一一个最佳 iframe 执行
    chrome.tabs.sendMessage(tab.id, { type: 'toggle-livetext' }, { frameId: 0 }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.handled) {
        electAndToggleIframe(tab.id);
      }
    });
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'ping') {
    pendingQueue.push({
      payload: { ping: true },
      sendResponse,
      retried: false,
      timeoutMs: PING_TIMEOUT_MS,
    });
    pumpQueue();
    return true;
  }

  if (msg.type === 'capture') {
    const tab = sender.tab;
    const windowId = tab ? tab.windowId : undefined;

    // captureVisibleTab 只能截取窗口当前可见的标签页。
    // 不要为了后台自动识别而激活标签页：那会打断用户正在看的页面。
    if (tab && !tab.active) {
      sendResponse({
        ok: false,
        error: '为避免切换当前标签页，后台标签页无法截图；请切回此标签页后再识别',
      });
      return false;
    }

    captureQueue.push({
      tabId: tab ? tab.id : null,
      windowId,
      sendResponse,
      retries: 0,
    });
    pumpCaptureQueue();
    return true; // 保持消息通道，等异步回调
  }

  if (msg.type === 'ocr') {
    const langs = Array.isArray(msg.langs) && msg.langs.length ? msg.langs : DEFAULT_LANGS;
    pendingQueue.push({
      payload: { png: msg.png, langs },
      sendResponse,
      retried: false,
      timeoutMs: OCR_TIMEOUT_MS,
    });
    pumpQueue();
    return true;
  }

  if (msg.type === 'get-frame-offset') {
    return handleGetFrameOffset(sender, sendResponse);
  }

  if (msg.type === 'frame-offset-report') {
    handleFrameOffsetReport(msg, sender);
    return false;
  }

  if (msg.type === 'probe-livetext-result') {
    const probeId = typeof msg.probeId === 'string' ? msg.probeId : null;
    const probe = probeId ? pendingShortcutProbes.get(probeId) : null;
    if (
      probe &&
      sender.tab &&
      sender.tab.id === probe.tabId &&
      typeof sender.frameId === 'number' &&
      sender.frameId !== 0 &&
      Number.isFinite(msg.area) &&
      msg.area > 0
    ) {
      probe.candidates.push({
        frameId: sender.frameId,
        area: msg.area,
        focused: !!msg.focused,
        isActive: !!msg.isActive,
      });
    }
    return false;
  }

  return false;
});
