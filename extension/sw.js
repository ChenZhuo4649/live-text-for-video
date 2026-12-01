// Live Text for Video — service worker
//
// 只做两件事：
//   1. capture  截取当前可见标签页（拿到的是合成后的干净像素，绕开跨域 canvas 污染）
//   2. ocr      把图片交给本机 OCR 后端（Native Messaging）
//
// 使用带空闲自动回收的 connectNative 常驻连接，避免每次识别都冷启动进程和重新加载 Vision 模型
// （实测热连接可将单次 OCR 延迟从 ~580ms 降至 ~210ms）。

const HOST_NAME = 'com.livetext.videoocr';
const DEFAULT_LANGS = ['auto'];
const IDLE_DISCONNECT_MS = 45_000;

let nativePort = null;
let portServedOnce = false;
let idleTimer = null;
let inFlight = null;
const pendingQueue = [];

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleDisconnect() {
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!inFlight && pendingQueue.length === 0 && nativePort) {
      const p = nativePort;
      nativePort = null;
      portServedOnce = false;
      try {
        p.disconnect();
      } catch (_) {}
    }
  }, IDLE_DISCONNECT_MS);
}

function failAllPending(errorMessage) {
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

function ensureNativePort() {
  if (nativePort) return nativePort;
  const port = chrome.runtime.connectNative(HOST_NAME);
  nativePort = port;
  portServedOnce = false;

  port.onMessage.addListener((resp) => {
    if (nativePort !== port) return;
    portServedOnce = true;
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

    // 若已服务过的常驻进程被外部意外关闭，对当前请求自动冷启重试一次
    if (inFlight && wasWarm && !inFlight.retried) {
      inFlight.retried = true;
      pendingQueue.unshift(inFlight);
      inFlight = null;
      pumpQueue();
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
  try {
    port.postMessage(inFlight.payload);
  } catch (e) {
    const wasWarm = portServedOnce;
    nativePort = null;
    portServedOnce = false;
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

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'toggle-livetext') return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || tab.id == null) return;
    // 优先询问顶层 frame；若顶层无主视频，再通知内嵌 iframe 接管，避免多帧重复触发
    chrome.tabs.sendMessage(tab.id, { type: 'toggle-livetext' }, { frameId: 0 }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.handled) {
        chrome.tabs.sendMessage(tab.id, { type: 'toggle-livetext', iframeOnly: true }, () => {
          void chrome.runtime.lastError;
        });
      }
    });
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'ping') {
    pendingQueue.push({
      payload: { ping: true },
      sendResponse,
      retried: false,
    });
    pumpQueue();
    return true;
  }

  if (msg && msg.type === 'capture') {
    const tab = sender.tab;
    const windowId = tab ? tab.windowId : undefined;

    const doCapture = () => {
      chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        sendResponse({ ok: true, dataUrl });
      });
    };

    // captureVisibleTab 只能截取窗口当前可见的标签页。
    // 不要为了后台自动识别而激活标签页：那会打断用户正在看的页面。
    // 后台标签无法可靠地单独截图，明确失败并让用户切回该标签页再试。
    if (tab && !tab.active) {
      sendResponse({
        ok: false,
        error: '为避免切换当前标签页，后台标签页无法截图；请切回此标签页后再识别',
      });
    } else {
      doCapture();
    }
    return true; // 保持消息通道，等异步回调
  }

  if (msg && msg.type === 'ocr') {
    const langs = Array.isArray(msg.langs) && msg.langs.length ? msg.langs : DEFAULT_LANGS;
    pendingQueue.push({
      payload: { png: msg.png, langs },
      sendResponse,
      retried: false,
    });
    pumpQueue();
    return true;
  }

  return false;
});
