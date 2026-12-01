// Live Text for Video — 扩展面板
//
// 三件事：
//   1. 选识别语言
//   2. 开关「暂停时自动识别」
//   3. 开关「自动识别时也高亮文字」（只管自动那条路；手动点小标始终亮框）
// 都存进 chrome.storage.sync，content script 实时读取（改完不用刷新页面）。

// 与 content.js 的 DEFAULT_LANGS 保持一致
const DEFAULT_LANGS = ['auto'];

const radios = Array.from(document.querySelectorAll('input[name="lang"]'));
const autoBox = document.getElementById('auto');
const hintBox = document.getElementById('hint');
const hintLabel = document.getElementById('hint-label');

function syncHintDisabled() {
  const off = !autoBox.checked;
  hintBox.disabled = off;
  if (hintLabel) hintLabel.classList.toggle('disabled', off);
}

chrome.storage.sync.get({ langs: DEFAULT_LANGS, autoRecognize: false, showHint: false }, (v) => {
  const cur = (Array.isArray(v.langs) && v.langs.length ? v.langs : DEFAULT_LANGS).join(',');
  for (const r of radios) r.checked = r.value === cur;
  autoBox.checked = !!v.autoRecognize;
  hintBox.checked = !!v.showHint;
  syncHintDisabled();
});

for (const r of radios) {
  r.addEventListener('change', () => {
    if (r.checked) {
      chrome.storage.sync.set({ langs: r.value.split(',') });
    }
  });
}

autoBox.addEventListener('change', () => {
  syncHintDisabled();
  chrome.storage.sync.set({ autoRecognize: autoBox.checked });
});

hintBox.addEventListener('change', () => {
  chrome.storage.sync.set({ showHint: hintBox.checked });
});

// 显示实际生效的快捷键，并顺带 ping 一下本机 Vision 后端（同时预热常驻进程）
const shortcutKeyEl = document.getElementById('shortcut-key');
if (shortcutKeyEl && chrome.commands && chrome.commands.getAll) {
  chrome.commands.getAll((cmds) => {
    const cmd = (cmds || []).find((c) => c.name === 'toggle-livetext');
    if (cmd && cmd.shortcut) shortcutKeyEl.textContent = cmd.shortcut;
  });
}

const statusEl = document.getElementById('host-status');
const statusTextEl = document.getElementById('host-status-text');
if (statusEl && statusTextEl) {
  chrome.runtime.sendMessage({ type: 'ping' }, (resp) => {
    const lastErr = chrome.runtime.lastError;
    if (lastErr) {
      statusEl.className = 'status err';
      statusTextEl.textContent = '扩展通信异常：' + lastErr.message;
      return;
    }
    // 兼容旧版未实现 ping 的后端：只要没有「未连接」错误即说明 Native Messaging 已打通
    const connected =
      resp && (resp.pong === true || resp.ok === true || !String(resp.error || '').includes('未连接'));
    if (connected) {
      statusEl.className = 'status ok';
      statusTextEl.textContent = '本机 Vision 引擎就绪';
    } else {
      statusEl.className = 'status err';
      statusTextEl.textContent = '本机引擎未连接（请运行 install.sh）';
    }
  });
}
