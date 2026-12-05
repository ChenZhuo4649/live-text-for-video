// Live Text for Video — content script
//
// 流程：video 暂停 → 右下角浮出小标 → 点击 → 抓帧 → 本机 Vision OCR
//       → 在画面原位叠一层「文字透明但可选中」的文本层 → 直接拖选复制

(() => {
  if (window.__livetextInjected) return;
  window.__livetextInjected = true;

  const BTN_SIZE = 34;
  // 避让网站自己的底部控制栏：B 站 / YouTube 的控制条都压在画面底部，
  // 只内缩十几像素会让小标混进它们的图标里，所以底部留更多空间。
  const GAP_RIGHT = 20;
  const GAP_BOTTOM = 46;
  const MIN_CONF = 0; // 置信度过滤阈值，0 表示不过滤
  const DEFAULT_BTN_TITLE = '提取画面文字（实况文本）';
  const MAX_OCR_EDGE_PX = 2560; // 高分屏抓帧上限，防止 4K/5K 截图阻塞编码和传输
  // 默认交给 Vision 自动检测语言 —— 最接近 Safari 实况文本的行为。
  // 实测同一张日文画面：['zh-Hans','en-US'] 只出 11 行，['auto'] 出 44 行。
  // （中日语言包互斥，手动指定时一次只能用一种，所以默认自动判断更稳）
  const DEFAULT_LANGS = ['auto'];
  // 语言从扩展面板里选，存在 chrome.storage.sync。
  // 为什么必须手动切：中日语言包互斥 —— 同时给出会让中文被日化成繁体/日文汉字
  // （师→姉、试→試、这→汶），而且耗时翻近一倍。
  let LANGS = DEFAULT_LANGS.slice();

  // 「暂停即自动识别」开关，同样存在 chrome.storage.sync（扩展面板里切换）
  let AUTO_ON_PAUSE = false;

  // 「自动识别时也高亮文字」开关（默认关）。
  // ⚠️ 它**只管「暂停自动识别」那条路**。手动点右下角小标永远会亮框 ——
  //    那是用户明确的「我要看」动作，不该被这个开关连坐（见 onBtnClick）。
  let SHOW_HINT = false;

  try {
    chrome.storage.sync.get(
      { langs: DEFAULT_LANGS, autoRecognize: false, showHint: false },
      (v) => {
        if (v && Array.isArray(v.langs) && v.langs.length) LANGS = v.langs;
        if (v) AUTO_ON_PAUSE = !!v.autoRecognize;
        if (v) SHOW_HINT = !!v.showHint;
      }
    );
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      if (changes.langs && Array.isArray(changes.langs.newValue) && changes.langs.newValue.length) {
        LANGS = changes.langs.newValue;
        // 切换识别语言时，若当前正停在已识别的暂停画面，直接用新语言刷新文字层，免去手动二次点击
        if (state === 'active') {
          const canRerun =
            !document.hidden &&
            isUsable(activeVideo) &&
            activeVideo.paused &&
            btn &&
            btn.classList.contains('lt-show');
          clearLayer();
          if (canRerun) {
            runRecognize({ showHint: true });
          }
        }
      }
      if (changes.autoRecognize) {
        AUTO_ON_PAUSE = !!changes.autoRecognize.newValue;
        if (
          AUTO_ON_PAUSE &&
          wantBtn &&
          state === 'idle' &&
          isUsable(activeVideo) &&
          activeVideo.paused &&
          !isVideoEnded(activeVideo)
        ) {
          scheduleAutoRecognize(activeVideo);
        }
      }
      if (changes.showHint) {
        SHOW_HINT = !!changes.showHint.newValue;
      }
    });
  } catch (e) {
    // 扩展上下文失效时静默忽略
  }

  // 图标：**用 <img> 内嵌 data-URI 的 SVG**，而不是内联 <svg>。
  //
  // 为什么（实测，2026-10-01 NicoNico）：一开始是内联 <svg> + stroke="currentColor"，
  // 在 NicoNico 上无论怎么加 !important，图标都画不出来（诊断显示
  // display=block / color=#fff / 尺寸正常，但**视觉上是空的**）—— 站点那条规则压得太深。
  //
  // <img> 内部的 SVG 是**独立的文档**，站点的 CSS **进不去**，
  // 颜色/描边全部在 data-URI 里写死 ⇒ 从根上免疫，不用再跟站点斗优先级。
  const ICON_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" ' +
    'fill="none" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/>' +
    '<path d="M8 9h8M8 12h6M8 15h4"/></svg>';
  const ICON =
    '<img alt="" width="17" height="17" draggable="false" src="data:image/svg+xml,' +
    encodeURIComponent(ICON_SVG) +
    '">';

  let btn = null;
  let toastEl = null;
  let toastTimer = null;
  let layer = null;
  let layerVideo = null; // 这层文字是为哪个视频生成的（见 dropStaleLayer）
  let state = 'idle'; // idle | busy | active
  let activeVideo = null;
  let lastCropStats = null; // 最近一次裁剪图的「体检结果」（亮度等），出错时一起打出来
  let resizeObserver = null; // 观察视频元素尺寸变化（全屏 / 播放器缩放）
  let wantBtn = false; // 小标「应不应该显示」（与「当前能不能挂上去」区分开，见 syncBtnMount）
  let errorTimer = null; // 错误红点自动消失的定时器，避免连续出错时互相覆盖
  let shortcutPendingVideo = null; // 快捷键在播放态触发暂停时，等待 pause 事件落定后再识别，避免竞态

  // 识别任务是**异步**的，中途主视频可能换人、同一个视频也可能「播放→再暂停」重启一轮。
  // 所以给它一套令牌：
  //   taskToken  —— 「当前有效」的世代号。任何会让进行中任务作废的事件都 +1，
  //                 于是该事件**之前**出发的任务手里的号码就过期了。
  //   busyToken  —— 正占着 state='busy' 的那趟任务的号码；-1 表示没人占。
  //                 有了它，过期任务才敢交接 busy —— 不会把后来者刚拿到的锁误抹掉。
  //   hiddenCount—— 有几趟任务正在把小标藏起来（防止互相抢着恢复显示）。
  let taskToken = 0;
  let busyToken = -1;
  let hiddenCount = 0;

  // ---------- 基础工具 ----------

  function sendMsg(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { ok: false, error: '无响应' });
          }
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('截图解码失败'));
      img.src = src;
    });
  }

  // 等两帧让 visibility:hidden 完成绘制；附加 150ms 超时兜底，
  // 避免后台标签页或离屏跨源 iframe 暂停 rAF 时将 hiddenCount/busy 永久挂死。
  const nextFrame = () =>
    new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 150);
      requestAnimationFrame(() => requestAnimationFrame(done));
    });

  // 小标 / 文字层该往哪儿挂。
  //
  // 平时挂 document.body —— 两者都是 position:fixed + 视口坐标，挂在哪儿视觉位置都一样。
  //
  // 全屏时必须挂 document.fullscreenElement：浏览器把全屏元素提到 top layer，
  // 挂在它**外面**的节点会被 ::backdrop 压在下面，根本看不见。
  // （播放器容器全屏时挂容器是正常的，容器自己的子节点照常渲染。）
  //
  // 唯一的死局：**全屏元素就是 <video> 自己**。
  //   ① video 的子节点是「兜底内容」，只要有视频源就不渲染（这是 HTML 规范行为）；
  //   ② 全屏时 video 已经进了 top layer，它的兄弟节点被 backdrop 盖住。
  //   ⇒ 这种情况下**没有任何能显示覆盖层的地方**，返回 null 让调用方明确处理，
  //     而不是像以前那样「挂进 video 里，然后用户发现小标莫名其妙不见了」。
  function mountRoot() {
    const fs = document.fullscreenElement || document.webkitFullscreenElement || null;
    if (fs) {
      const tag = fs.tagName;
      if (tag === 'VIDEO' || tag === 'AUDIO') return null;
      return fs;
    }
    return document.body || document.documentElement;
  }

  function isUsable(v) {
    return !!v && v.isConnected && v.videoWidth > 0 && v.videoHeight > 0;
  }

  // 区分「严格自然播完（v.ended）」与「末尾 0.5s 临界态」：
  //   - isStrictlyEnded：真播完 ⇒ 清理文字层并收起小标
  //   - isVideoEnded：含末尾 0.5s 临界态 ⇒ 仅抑制「暂停自动识别」，但仍保留手动小标（支持定格末帧与有限时长直播流）
  function isStrictlyEnded(v) {
    return !!v && !!v.ended;
  }

  function isVideoEnded(v) {
    if (!v) return false;
    if (v.ended) return true;
    return Number.isFinite(v.duration) && v.duration > 1 && v.currentTime >= v.duration - 0.5;
  }

  // 检查元素或其祖先链在视觉上是否完全不可见（opacity≈0 / visibility:hidden / display:none）。
  // 注意：进入全屏（Top Layer）后，fullscreenElement 之外的祖先节点不影响顶层渲染（如祖先 opacity），
  // 因此沿链向上检查时在到达 fullscreenElement 后即停止。
  function isVisuallyTransparent(el, minOpacity = 0.05) {
    if (!el || el.nodeType !== 1) return false;
    const fs = document.fullscreenElement || document.webkitFullscreenElement || null;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden') return true;
      const op = parseFloat(cs.opacity);
      if (!Number.isNaN(op) && op < minOpacity) return true;
      if (fs && cur === fs) break;
      cur = cur.parentElement || (cur.parentNode && cur.parentNode.host) || null;
    }
    return false;
  }

  // 页面上不止一个 <video>：B 站把鼠标移到推荐视频上会自动预览播放，
  // 那个小窗也是 video，鼠标移开时它同样会触发 pause。
  // 所以只对「够大、且在视口内真的可见」的视频出小标，把预览小窗排除掉。
  const MIN_MAIN_VIDEO_AREA = 400 * 225;

  // 可见面积至少占视频元素面积的一半，才算「主视频」。
  //
  // ⚠️ 以前只要「露出一条 ≥ 40px」就算，于是出现过这样的翻车：
  //    YouTube 的播放器被滚到视口上方（实测 rect.top = -630，只剩 68px 露头），
  //    仍被判为主视频 → frameRect 给出负的 y → 裁剪时把页面顶部的导航栏当成了视频画面，
  //    OCR 认出来的是「Youtube P / 搜索 / =」，文字层也被摆到视口外。
  //    加这条比例阈值，「大部分已经不在视口里」的视频就不会再被认为是主视频。
  const MIN_VISIBLE_RATIO = 0.5;

  // 穿透开放 Shadow DOM 判断 ancestor 是否包含 target（原生 contains 无法跨 ShadowRoot）
  function containsDeep(ancestor, target) {
    if (!ancestor || !target) return false;
    for (
      let el = target;
      el;
      el = el.parentElement || (el.parentNode && el.parentNode.host) || null
    ) {
      if (el === ancestor) return true;
    }
    return false;
  }

  // 穿透开放与闭合 Shadow DOM（Chrome 扩展内容脚本可使用 chrome.dom.openOrClosedShadowRoot）
  function getShadowRoot(el) {
    if (!el) return null;
    if (el.shadowRoot) return el.shadowRoot;
    try {
      if (
        typeof chrome !== 'undefined' &&
        chrome.dom &&
        typeof chrome.dom.openOrClosedShadowRoot === 'function'
      ) {
        return chrome.dom.openOrClosedShadowRoot(el);
      }
    } catch (_) {}
    return null;
  }

  function isMainVideo(v) {
    if (!isUsable(v)) return false;
    // 画中画（PiP）状态下页面内原 <video> 区域仅渲染黑色占位符，不应弹小标或自动识别
    if (document.pictureInPictureElement === v) return false;
    // 排除隐藏或近透明的 <video>（既防误识别不可见节点，也阻止恶意页面用透明 video 叠在跨源 iframe 上窃取画面）
    if (isVisuallyTransparent(v, 0.2)) return false;
    // 若页面处于全屏态，全屏元素之外的视频完全被 top layer 遮挡，绝不能判为主视频
    const fs = document.fullscreenElement || document.webkitFullscreenElement || null;
    if (fs && !containsDeep(fs, v)) return false;
    const r = v.getBoundingClientRect();
    if (r.width * r.height < MIN_MAIN_VIDEO_AREA) return false;
    const visW = Math.min(r.right, window.innerWidth) - Math.max(r.left, 0);
    const visH = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
    if (visW <= 40 || visH <= 40) return false;
    return visW * visH >= MIN_VISIBLE_RATIO * r.width * r.height;
  }

  // 把矩形夹进视口（CSS 像素）。
  //
  // 为什么必须夹：截图只截得到**视口内**的像素，所以"能拿去 OCR 的画面"
  // 永远等于「视频可见画面 ∩ 视口」。不夹的话，矩形落到视口外就会得到负坐标，
  // drawImage 拿负的源坐标会画到画布之外，裁出来的图和想要的画面完全不是一回事。
  function clipToViewport(r) {
    const l = Math.max(r.x, 0);
    const t = Math.max(r.y, 0);
    const rr = Math.min(r.x + r.w, window.innerWidth);
    const bb = Math.min(r.y + r.h, window.innerHeight);
    return { x: l, y: t, w: Math.max(0, rr - l), h: Math.max(0, bb - t) };
  }

  // 元素的**内容盒**（扣掉 border + padding）。object-fit 参考的就是这个盒子，
  // 而不是 getBoundingClientRect() 给的边框盒。
  // 当元素或其祖先存在 CSS transform: scale(...) 时，按视觉尺寸与布局尺寸之比折算 border/padding。
  function contentBoxRect(el, borderRect) {
    const cs = getComputedStyle(el);
    const num = (p) => parseFloat(cs.getPropertyValue(p)) || 0;
    const scaleX = el.offsetWidth > 0 ? borderRect.width / el.offsetWidth : 1;
    const scaleY = el.offsetHeight > 0 ? borderRect.height / el.offsetHeight : 1;
    const bl = num('border-left-width') * scaleX;
    const br = num('border-right-width') * scaleX;
    const bt = num('border-top-width') * scaleY;
    const bb = num('border-bottom-width') * scaleY;
    const pl = num('padding-left') * scaleX;
    const pr = num('padding-right') * scaleX;
    const pt = num('padding-top') * scaleY;
    const pb = num('padding-bottom') * scaleY;
    return {
      x: borderRect.left + bl + pl,
      y: borderRect.top + bt + pt,
      w: Math.max(0, borderRect.width - bl - br - pl - pr),
      h: Math.max(0, borderRect.height - bt - bb - pt - pb),
      scaleX,
      scaleY,
    };
  }

  // object-position 某一轴的取值 → 像素偏移。
  // free = 盒子在这根轴上剩下的空间；内容比盒子小则为正，溢出则为负。
  function positionOffset(token, free) {
    switch (token) {
      case 'left':
      case 'top':
        return 0;
      case 'center':
        return free / 2;
      case 'right':
      case 'bottom':
        return free;
    }
    if (token.endsWith('%')) {
      const pct = parseFloat(token);
      if (!Number.isNaN(pct)) return (pct / 100) * free;
    }
    // 绝对长度（px 等）：getComputedStyle 返回的是带单位的计算值，直接当像素用
    const abs = parseFloat(token);
    if (!Number.isNaN(abs)) return abs;
    // 认不出来（calc(...) 之类）就退回居中 —— 宁可近似也别把坐标算崩
    return free / 2;
  }

  /**
   * 视频**实际可见画面**的未裁剪矩形（视口坐标，不含视口裁切）。
   *
   * 这里按 CSS Images Level 3 的规矩完整算一遍：
   *   ① 由 object-fit 定「内容渲染尺寸」
   *   ② 由 object-position 定它落在元素内容盒的哪个位置
   *   ③ 超出元素盒的部分会被裁掉 ⇒ 画面区 = 内容框 ∩ 元素内容盒
   *
   * 拆出 rawFrameRect 的原因：
   *   - 截图时只能截视口内像素，需要再与视口求交（见 frameRect）
   *   - 滚动时视频顶部只露出/滚出几像素，未裁剪画面的宽高比其实完全没变 ——
   *     用 rawFrameRect 做重定位与宽高比校验，才不会一滚 10px 就把文字层误杀。
   */
  function rawFrameRect(v) {
    const rx = v.getBoundingClientRect();
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const box = contentBoxRect(v, rx);
    if (!vw || !vh || box.w <= 0 || box.h <= 0) {
      return { x: rx.left, y: rx.top, w: rx.width, h: rx.height };
    }

    const cs = getComputedStyle(v);
    const fit = (cs.objectFit || 'contain').trim();

    // ① 内容渲染尺寸（尚未裁切）
    let cw;
    let ch;
    const sContain = Math.min(box.w / vw, box.h / vh);
    if (fit === 'fill') {
      cw = box.w; // 撑满盒子，比例失真它也认
      ch = box.h;
    } else if (fit === 'cover') {
      const s = Math.max(box.w / vw, box.h / vh); // 铺满，多出来的被裁
      cw = vw * s;
      ch = vh * s;
    } else if (fit === 'none') {
      cw = vw * box.scaleX; // 原始像素尺寸（同步叠加祖先 CSS 缩放）
      ch = vh * box.scaleY;
    } else if (fit === 'scale-down') {
      const s = Math.min(sContain, Math.min(box.scaleX, box.scaleY)); // contain 与 none 里取更小的那个
      cw = vw * s;
      ch = vh * s;
    } else {
      cw = vw * sContain; // contain，也是初始值
      ch = vh * sContain;
    }

    // ② 落点：object-position 是 "<x> <y>"，只给一个值时另一个轴按 center
    const op = (cs.objectPosition || '50% 50%').trim().split(/\s+/);
    const posX = op[0] || '50%';
    const posY = op.length > 1 ? op[1] : '50%';
    const x = box.x + positionOffset(posX, box.w - cw);
    const y = box.y + positionOffset(posY, box.h - ch);

    // ③ 超出元素内容盒的部分会被裁掉 ⇒ 真正渲染出的画面区是两者相交
    const l = Math.max(x, box.x);
    const t = Math.max(y, box.y);
    const r = Math.min(x + cw, box.x + box.w);
    const b = Math.min(y + ch, box.y + box.h);
    return {
      x: l,
      y: t,
      w: Math.max(0, r - l),
      h: Math.max(0, b - t),
    };
  }

  /** 视频在**当前视口内**实际可见的矩形（供截图裁剪与小标定位使用）。 */
  function frameRect(v) {
    return clipToViewport(rawFrameRect(v));
  }

  // ---------- 跨 frame 坐标换算（支持同源及跨源嵌套 <iframe> 播放器） ----------
  //
  // 安全设计：跨源场景下**绝不**通过 window.postMessage 回传坐标（页面 JS 可拦截伪造或跨源探测）。
  // 子 frame 通过 chrome.runtime 向 sw.js 申请一次性随机 nonce，再将 nonce postMessage 给 window.parent；
  // 父 frame 的 content.js 定位真实 iframe 后，经扩展隔离通道（chrome.runtime.sendMessage）把矩形直接上报给 sw.js，
  // 由 sw.js 校验 frameId/tabId 并逐级累加后返回给子 frame。页面 JS 既无法伪造响应，也无法探测扩展存在。

  function findIframeBySource(srcWin, root = document) {
    const frames = root.querySelectorAll('iframe');
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].contentWindow === srcWin) return frames[i];
    }
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      const sr = getShadowRoot(all[i]);
      if (sr) {
        const hit = findIframeBySource(srcWin, sr);
        if (hit) return hit;
      }
    }
    return null;
  }

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (typeof d.__ltFrameNonce !== 'string' || !d.__ltFrameNonce) return;
    if (!ev.source || ev.source === window) return;
    if (!isContextValid()) return;

    const iframe = findIframeBySource(ev.source);
    if (!iframe || isVisuallyTransparent(iframe, 0.2)) return;

    const box = contentBoxRect(iframe, iframe.getBoundingClientRect());
    try {
      chrome.runtime.sendMessage({
        type: 'frame-offset-report',
        nonce: d.__ltFrameNonce,
        box,
        viewport: { w: window.innerWidth, h: window.innerHeight },
      });
    } catch (_) {}
  });

  function getFrameOffsetToTop() {
    if (window === window.top) {
      return Promise.resolve({
        ok: true,
        ox: 0,
        oy: 0,
        scaleX: 1,
        scaleY: 1,
        clipL: 0,
        clipT: 0,
        clipR: window.innerWidth,
        clipB: window.innerHeight,
        topW: window.innerWidth,
        topH: window.innerHeight,
      });
    }

    // 快速通道：同源嵌套直接沿 frameElement 向上累加（含每级 iframe 缩放因子），0 异步开销
    try {
      let win = window;
      const boxes = [];
      let sameOriginOk = true;
      while (win !== window.top) {
        const fe = win.frameElement;
        if (!fe) {
          sameOriginOk = false;
          break;
        }
        boxes.push(contentBoxRect(fe, fe.getBoundingClientRect()));
        win = win.parent;
      }
      if (sameOriginOk) {
        const topW = window.top.innerWidth;
        const topH = window.top.innerHeight;
        let ox = 0;
        let oy = 0;
        let scaleX = 1;
        let scaleY = 1;
        let clipL = 0;
        let clipT = 0;
        let clipR = topW;
        let clipB = topH;
        for (let i = boxes.length - 1; i >= 0; i--) {
          const b = boxes[i];
          ox += b.x * scaleX;
          oy += b.y * scaleY;
          const bw = b.w * scaleX;
          const bh = b.h * scaleY;
          clipL = Math.max(clipL, ox);
          clipT = Math.max(clipT, oy);
          clipR = Math.min(clipR, ox + bw);
          clipB = Math.min(clipB, oy + bh);
          scaleX *= b.scaleX || 1;
          scaleY *= b.scaleY || 1;
        }
        return Promise.resolve({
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
      }
    } catch (_) {
      // 跨源时回退到 sw.js 隔离中转链路
    }

    return sendMsg({ type: 'get-frame-offset' });
  }

  // ---------- 轻量提示胶囊 ----------

  function showToast(text, { isError = false, duration = 2200 } = {}) {
    const root = mountRoot();
    if (!root || !text) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.id = 'livetext-toast';
      toastEl.setAttribute('role', 'status');
    }
    if (toastEl.parentNode !== root) root.appendChild(toastEl);
    toastEl.textContent = text;
    toastEl.classList.toggle('lt-toast-error', !!isError);

    // 紧贴在按钮上方（若按钮未定位，则贴在视频底部居中）
    const anchorF = isUsable(activeVideo) ? frameRect(activeVideo) : null;
    if (anchorF && anchorF.w > 0 && anchorF.h > 0) {
      const rightEdge = Math.max(12, window.innerWidth - (anchorF.x + anchorF.w - GAP_RIGHT));
      const topY = Math.max(12, anchorF.y + anchorF.h - BTN_SIZE - GAP_BOTTOM - 38);
      toastEl.style.right = rightEdge + 'px';
      toastEl.style.left = 'auto';
      toastEl.style.top = topY + 'px';
    } else {
      toastEl.style.right = '20px';
      toastEl.style.left = 'auto';
      toastEl.style.top = '20px';
    }

    toastEl.classList.add('lt-toast-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (toastEl) toastEl.classList.remove('lt-toast-show');
    }, duration);
  }

  // ---------- 小标 ----------

  function clearBtnError() {
    clearTimeout(errorTimer);
    errorTimer = null;
    if (btn) btn.classList.remove('lt-error');
  }

  function ensureBtn() {
    // ⚠️ 只判 btn 存不存在，**不再要求 isConnected**。
    //    挂载现在是 syncBtnMount 的事，而 video 自身全屏时 btn 暂时无处可挂 ——
    //    若这里要求 isConnected，那种情况下每次 showBtn 都会新建一个按钮，
    //    旧的那个（还挂着 click 监听）就白丢了。
    //    站点把按钮从 DOM 里删掉也不用担心：syncBtnMount 每次都会比对 parentNode 并重新挂。
    if (btn) return btn;
    btn = document.createElement('button');
    btn.id = 'livetext-btn';
    btn.type = 'button';
    btn.title = DEFAULT_BTN_TITLE;
    btn.innerHTML = ICON;
    btn.addEventListener('click', onBtnClick, true);
    // 不在这里 appendChild —— 挂载点可能随时变（进/出全屏），由 syncBtnMount 统一负责
    return btn;
  }

  function placeBtn(f) {
    if (!btn || !f) return;
    btn.style.left = f.x + f.w - BTN_SIZE - GAP_RIGHT + 'px';
    btn.style.top = f.y + f.h - BTN_SIZE - GAP_BOTTOM + 'px';
  }

  // 把小标挂到当前有效的挂载点并定位。
  //
  // 「想不想显示（wantBtn）」和「能不能挂上去（mountRoot()）」是两件事，必须分开记：
  // video 自身全屏时挂不上去，只能暂时藏起来；等用户退出全屏，
  // scheduleRelocate 会再调一次，把它原样放回来。
  // 视频大部分滚出视口时也同理：可见区域放不下小标就暂时藏起来，滚回来再恢复。
  function syncBtnMount() {
    if (!btn || !isUsable(activeVideo)) return;
    const root = mountRoot();
    if (!root) {
      btn.classList.remove('lt-show');
      return;
    }
    const f = frameRect(activeVideo);
    if (f.w < BTN_SIZE + GAP_RIGHT * 2 || f.h < BTN_SIZE + GAP_BOTTOM) {
      btn.classList.remove('lt-show');
      return;
    }
    if (btn.parentNode !== root) root.appendChild(btn);
    placeBtn(f);
    btn.classList.add('lt-show');
  }

  function isContextValid() {
    try {
      return !!(chrome && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  // 统一作废所有在途识别任务并立即释放 busy 锁 ——
  // 旧任务返回时会通过 `token !== taskToken` / `busyToken !== token` 自行退出，绝不会干扰随后启动的新任务。
  function invalidateTasks() {
    taskToken++;
    busyToken = -1;
    if (state === 'busy') state = 'idle';
    if (btn) btn.classList.remove('lt-busy');
  }

  function showBtn(v) {
    if (!isContextValid()) return;
    activeVideo = v;
    wantBtn = true;
    // 主视频确定 / 换人 ⇒ 先前那趟识别（不管跑到哪一步）立刻作废并解锁
    invalidateTasks();
    // 主视频换人了 ⇒ 旧视频留下的文字层立刻撤掉。
    // 必须放在 activeVideo 赋值**之后**：判据就是「层的主人 ≠ 当前主视频」。
    dropStaleLayer();

    // 观察视频元素自身的尺寸变化 —— 全屏切换、网站自己的 CSS 全屏、播放器缩放
    // 都会让它改变尺寸，从而触发重定位。比只监听 window resize 可靠得多。
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(scheduleRelocate);
      resizeObserver.observe(v);
    }

    const b = ensureBtn();
    clearBtnError();
    b.classList.remove('lt-busy', 'lt-active');
    b.title = DEFAULT_BTN_TITLE;
    syncBtnMount();
    state = 'idle';
  }

  function hideBtn() {
    wantBtn = false;
    cancelFallbackPlay();
    clearBtnError();
    if (btn) btn.classList.remove('lt-show', 'lt-busy', 'lt-active');
    if (state !== 'busy') state = 'idle';
  }

  // 保留归一化 OCR 坐标，窗口/播放器布局变化时只重排 DOM，不重复识别。
  //
  // ⚠️ 缓存能复用的**前提**是「未裁剪画面 → 源画面」的映射没变（用未裁剪画面的宽高比判别）。
  //    同时记录截图区域相对于未裁剪画面的归一化子矩形 layerSubRect（正常全可见时是 0,0,1,1；
  //    若识别时视频已被视口裁掉一部分，则为对应的子区域）。
  //    这样页面轻度滚动把视频顶部裁掉几像素时，文字层仍能稳稳跟随画面，不会被误清。
  let layerLines = null;
  let layerAspect = 0;
  let layerSubRect = null; // { rx, ry, rw, rh } 相对于 rawFrameRect 的归一化子区

  const aspectOf = (r) => (r && r.h > 0 ? r.w / r.h : 0);

  function subRectToViewport(raw, sub) {
    if (!sub) return raw;
    return {
      x: raw.x + sub.rx * raw.w,
      y: raw.y + sub.ry * raw.h,
      w: sub.rw * raw.w,
      h: sub.rh * raw.h,
    };
  }

  function clearLayer() {
    cancelFallbackPlay();
    if (layer && layer.isConnected) layer.remove();
    layer = null;
    layerVideo = null;
    layerLines = null;
    layerAspect = 0;
    layerSubRect = null;
    if (btn) {
      btn.classList.remove('lt-active', 'lt-busy');
      if (!btn.classList.contains('lt-error')) btn.title = DEFAULT_BTN_TITLE;
    }
    if (state !== 'busy') state = 'idle';
  }

  // 当主视频被 SPA 路由/弹窗从 DOM 移除（且未触发 emptied）时，回收残留按钮和文字层。
  function cleanupDetachedVideo() {
    if (!activeVideo || isUsable(activeVideo)) return;
    invalidateTasks();
    cancelAutoRecognize();
    clearLayer();
    hideBtn();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    activeVideo = null;
  }

  // 撤掉「孤儿文字层」。
  //
  // 文字层是跟**某一个视频的某一帧**绑定的：它的位置、行高、字号全是按那帧
  // 的 rect 算出来的。所以一旦主视频换人（页面上第二个够大的视频暂停了），
  // 旧层就失去了它的主人，变成孤儿。
  //
  // 光是孤儿还不算最糟 —— 糟在它**没人清理**：
  //   所有清层分支的判据是 `state === 'active'` 或 `activeVideo === v`，
  //   而换主视频时 showBtn() 已经把 state 打回 idle、activeVideo 也指向新视频，
  //   两个条件孤儿层一个都不满足 ⇒ 连「滚动 / 重定位自动清层」这条兜底都救不了它，
  //   它会一直挂在旧画面上（文字还能被选中复制），直到下次识别 renderLayer 把它顶掉。
  //
  // 表现就是撕裂状态：小标已经跑到画面 B，画面 A 上却还浮着一层 A 的文字。
  function dropStaleLayer() {
    if (!layer) return;
    if (layerVideo && layerVideo !== activeVideo) clearLayer();
  }

  // ---------- 抓帧 ----------

  async function cropToBase64(dataUrl, f) {
    const img = await loadImage(dataUrl);
    const dpr = window.devicePixelRatio || 1;
    const maxW = img.naturalWidth;
    const maxH = img.naturalHeight;

    // 适配 macOS 触控板双指捏合缩放（visualViewport.scale > 1）：
    // captureVisibleTab 截取的是 visualViewport 区域，而非 layout viewport。
    const vv = window === window.top && window.visualViewport ? window.visualViewport : null;
    const isPinchZoomed = !!(vv && vv.scale > 1.01 && vv.width > 0 && vv.height > 0);
    const vpOx = isPinchZoomed ? vv.offsetLeft : 0;
    const vpOy = isPinchZoomed ? vv.offsetTop : 0;
    const rx = isPinchZoomed ? maxW / vv.width : dpr;
    const ry = isPinchZoomed ? maxH / vv.height : dpr;

    // 源矩形按截图的实际像素范围夹紧，并把夹紧后**真实裁切到的顶层 CSS 矩形**回传给调用方，
    // 这样即使非叠层滚动条/边缘取整切掉了十几像素，文字层也能 1:1 对齐而不会横向拉伸错位。
    const rawL = Math.round((f.x - vpOx) * rx);
    const rawT = Math.round((f.y - vpOy) * ry);
    const rawR = Math.round((f.x + f.w - vpOx) * rx);
    const rawB = Math.round((f.y + f.h - vpOy) * ry);
    const sx = Math.max(0, Math.min(maxW, rawL));
    const sy = Math.max(0, Math.min(maxH, rawT));
    const ex = Math.max(sx, Math.min(maxW, rawR));
    const ey = Math.max(sy, Math.min(maxH, rawB));
    const sw = ex - sx;
    const sh = ey - sy;
    if (sw < 2 || sh < 2) {
      throw new Error('当前视频画面不在可见截图区域内，请复位缩放或滚动后重试');
    }

    const actualRectTop = {
      x: vpOx + sx / rx,
      y: vpOy + sy / ry,
      w: sw / rx,
      h: sh / ry,
    };

    // 4K/5K 高分屏下按比例封顶，Vision 返回归一化坐标不受影响，且大幅降低编码与 IPC 耗时
    const scale = Math.min(1, MAX_OCR_EDGE_PX / Math.max(sw, sh));
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));

    const c = document.createElement('canvas');
    c.width = dw;
    c.height = dh;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);

    // 用 64x36 降采样小画布做亮度体检：仅占 ~9KB（原图 4K getImageData 约 33MB），极快且不阻塞主线程
    try {
      const tw = 64;
      const th = 36;
      const tc = document.createElement('canvas');
      tc.width = tw;
      tc.height = th;
      const tctx = tc.getContext('2d');
      tctx.drawImage(c, 0, 0, dw, dh, 0, 0, tw, th);
      const data = tctx.getImageData(0, 0, tw, th).data;
      let sum = 0, dark = 0, n = 0, maxL = 0;
      for (let i = 0; i < data.length; i += 4) {
        const l = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
        sum += l;
        n++;
        if (l < 16) dark++;
        if (l > maxL) maxL = l;
      }
      lastCropStats = {
        裁剪尺寸: dw + 'x' + dh,
        平均亮度: Math.round(sum / n),
        近黑占比: Math.round((dark / n) * 100) + '%',
        最亮: Math.round(maxL),
      };
    } catch (e) {
      lastCropStats = { 体检失败: String(e) };
    }
    // 使用高质量 JPEG（0.92）：PoC 实测压缩容忍度极高，相比无损 PNG 体积缩小 10 倍、编码快数倍
    return {
      base64: c.toDataURL('image/jpeg', 0.92).split(',')[1],
      actualRectTop,
    };
  }

  // ---------- 文本层 ----------

  // 「识别完亮一下再淡出」的提示。抽成函数是因为 onBtnClick 也要用它 ——
  // 自动识别出的层「没亮过」时，第一次手动点击要给它补亮。
  // hintTimer 放在模块级：补亮时得重置计时，否则会被上一次的 timer 提前掐掉。
  //
  // instant 专给「补亮」用：那时层里的 span 早就存在了，直接加 class 会走 CSS 过渡，
  // 而实测在 B 站这种重负载页面上 background 过渡被主线程挤得**两秒才刚起色**
  // （rgba(...,0.016)，目标 0.30），3 秒后又要淡出 —— 等于白亮。
  // 临时关掉过渡即可立刻变蓝，下一帧恢复，之后淡出仍有过渡。
  // 正常识别（renderLayer）用不到这个：span 是新建的，首帧就是蓝色，本来就没有过渡。
  let hintTimer = null;
  function applyHint(el, { instant = false } = {}) {
    const spans = instant ? el.querySelectorAll('.lt-t') : [];
    for (const s of spans) s.style.transition = 'none';
    el.classList.add('lt-hint');
    if (spans.length) {
      // 等待两帧确保无过渡的首帧高亮先完成绘制，再恢复淡出过渡
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          for (const s of spans) s.style.transition = '';
        });
      });
    }
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      if (layer === el) el.classList.remove('lt-hint');
    }, 3000);
  }

  // 文本层刻意留在普通 DOM 里（不放进 Shadow DOM）：
  // 这样 Yomitan 这类日语词典扩展能扫描到这些文本节点，从而支持悬停查词。
  // video：这层文字是为哪个视频生成的。显式传进来而不是读 activeVideo ——
  //        识别是异步的，中途主视频可能已经换了人，按 activeVideo 记会把主人记错。
  // keepCacheOnEmpty：重定位复排时若遇短暂全屏提示条把全部文字盖住，保留 OCR 缓存供稍后自动恢复。
  // 返回值：实际渲染出的 .lt-t 条数（若全部被视频上方的可点击控件避让过滤掉，返回 0 且不留空层）。
  function renderLayer(
    lines,
    f,
    { showHint = true, video = null, rawAspect = 0, subRect = null, keepCacheOnEmpty = false } = {}
  ) {
    // 必须先移除旧层，避免旧 .lt-t 干扰后续 elementsFromPoint 命中检测
    if (layer && layer.isConnected) layer.remove();
    layer = null;

    const targetVideo = video || activeVideo;
    const visibleLines = [];
    for (let i = 0; i < lines.length; i++) {
      if (!isLineBlockedByControl(lines[i], f, targetVideo)) {
        visibleLines.push(lines[i]);
      }
    }

    if (!visibleLines.length) {
      if (keepCacheOnEmpty) {
        // 仅暂时挂一个隐藏空壳保留缓存元数据，待短暂过渡浮层消退后再复排
        const rootKeep = mountRoot();
        if (rootKeep) {
          const placeholder = document.createElement('div');
          placeholder.id = 'livetext-layer';
          placeholder.style.left = f.x + 'px';
          placeholder.style.top = f.y + 'px';
          placeholder.style.width = f.w + 'px';
          placeholder.style.height = f.h + 'px';
          placeholder.style.clipPath = 'inset(100%)';
          rootKeep.appendChild(placeholder);
          layer = placeholder;
          layerVideo = targetVideo;
          layerLines = lines;
          layerAspect = rawAspect || aspectOf(f);
          layerSubRect = subRect || { rx: 0, ry: 0, rw: 1, rh: 1 };
        }
        return 0;
      }
      clearLayer();
      return 0;
    }

    // video 元素自身全屏时无处可挂（见 mountRoot 注释）。
    // 与其「OCR 明明成功了，界面却什么都不出现」，不如明确报错让用户知道原因。
    const root = mountRoot();
    if (!root) {
      clearLayer();
      throw new Error('视频元素自身全屏时无法叠加文字层，退出全屏（Esc）后再试');
    }

    const el = document.createElement('div');
    el.id = 'livetext-layer';
    el.style.left = f.x + 'px';
    el.style.top = f.y + 'px';
    el.style.width = f.w + 'px';
    el.style.height = f.h + 'px';

    // 全屏时文字层挂在播放器容器内部，点击/拖选/双击文字块产生的事件
    // 绝不能冒泡给播放器（否则播放器会立刻恢复播放、退出全屏或抢走拖拽焦点，把选区当场清掉）。
    // 这里只 stopPropagation，绝不 preventDefault —— 保留原生拖选、双击选词、右键复制。
    el.addEventListener('click', (ev) => ev.stopPropagation());
    el.addEventListener('dblclick', (ev) => ev.stopPropagation());
    el.addEventListener('mousedown', (ev) => ev.stopPropagation());
    el.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    el.addEventListener('mouseup', (ev) => ev.stopPropagation());

    const pending = [];

    for (const l of visibleLines) {
      const s = document.createElement('span');
      s.className = 'lt-t';

      // 仅将两个 CJK 字符之间的半角空格换成全角，对齐 CJK 排版的同时，
      // 避免污染混排英文/代码里的普通空格（否则复制粘贴到终端会报语法错）。
      const text = l.text.replace(
        /([\u3040-\u30ff\u4e00-\u9fff]) (?=[\u3040-\u30ff\u4e00-\u9fff])/g,
        '$1\u3000'
      );
      s.textContent = text;

      const wPx = l.w * f.w;
      const hPx = l.h * f.h;
      const charCount = Array.from(text).length;
      const isVertical = hPx > wPx * 1.4 && charCount >= 2;

      s.dataset.ltTargetW = wPx.toFixed(1);
      s.style.left = l.x * f.w + 'px';
      // Vision 原点在左下，CSS 原点在左上 —— 这里做一次上下翻转
      s.style.top = (1 - l.y - l.h) * f.h + 'px';
      s.style.height = hPx + 'px';

      if (isVertical) {
        const initSize = Math.max(8, Math.min(wPx * 0.94, hPx / charCount));
        s.style.writingMode = 'vertical-rl';
        s.style.width = wPx + 'px';
        s.style.lineHeight = wPx + 'px';
        s.style.fontSize = initSize.toFixed(2) + 'px';
        pending.push({ node: s, targetSpan: hPx, curSize: initSize, n: charCount, vertical: true });
      } else {
        s.style.lineHeight = hPx + 'px';
        s.style.fontSize = hPx * 0.94 + 'px';
        pending.push({ node: s, targetSpan: wPx, curSize: hPx * 0.94, n: charCount, vertical: false });
      }

      el.appendChild(s);
    }

    root.appendChild(el);
    applyLayerClip(el, f, targetVideo);
    layer = el;
    layerVideo = targetVideo;
    layerLines = lines;
    layerAspect = rawAspect || aspectOf(f);
    layerSubRect = subRect || { rx: 0, ry: 0, rw: 1, rh: 1 };

    // 批量校准渲染跨度（横排校准宽、竖排校准高）：先统一读、再统一写，将 2N 次强制同步回流降为 2 次。
    // 这一步对词典扩展很关键：Yomitan 靠「鼠标坐标 → 字符序号」查词，
    // 若渲染宽度与画面上的实际文字宽度不符，字符序号会随位置累积偏移。
    // 用 letter-spacing 而不是 transform:scaleX —— 后者会干扰命中判定。
    requestAnimationFrame(() => {
      if (layer !== el) return;
      const valid = pending.filter((item) => item.n >= 2 && item.targetSpan > 0 && item.curSize > 0);
      if (!valid.length) return;

      const measureSpan = (item) => {
        const r = item.node.getBoundingClientRect();
        return item.vertical ? r.height : r.width;
      };

      // 阶段 1：批量读取自然跨度（1 次布局）
      const spans0 = valid.map(measureSpan);

      // 阶段 2：批量写入反推字号
      for (let i = 0; i < valid.length; i++) {
        const natural0 = spans0[i];
        if (natural0 <= 0) continue;
        const item = valid[i];
        const want = item.curSize * (item.targetSpan / natural0);
        // 限制调整幅度，避免个别 OCR 误差把字号拉飞
        const clamped = Math.max(item.curSize * 0.6, Math.min(item.curSize * 1.7, want));
        item.node.style.fontSize = clamped.toFixed(2) + 'px';
      }

      // 阶段 3：批量读取调整后的跨度（1 次布局）
      const spans1 = valid.map(measureSpan);

      // 阶段 4：批量写入 letter-spacing 收尾
      for (let i = 0; i < valid.length; i++) {
        const natural1 = spans1[i];
        if (natural1 <= 0) continue;
        const item = valid[i];
        const ls = (item.targetSpan - natural1) / (item.n - 1);
        if (Math.abs(ls) <= 10) item.node.style.letterSpacing = ls.toFixed(2) + 'px';
      }
    });

    // 文字完全透明，用户不知道哪里有字，所以先整体亮一下再淡出。
    // 注：早先用过 transform:scaleX 把文字拉伸到 OCR 给的 bbox 宽度以求高亮精确对齐，
    // 但那会干扰拖选的命中判定（实测会漏掉目标、甚至扫到整页文字），得不偿失，已去掉。
    //
    // 亮不亮由调用方决定（见 runRecognize 的 showHint）：
    //   手动点小标     → 亮（用户就是要看位置）
    //   暂停自动识别   → 按面板开关，默认**不亮**（免得一暂停就闪一片蓝）
    // 同时把「这层亮过没有」记在元素上，onBtnClick 靠它判断第一次点击是补亮还是收起。
    el.dataset.ltHinted = showHint ? '1' : '0';
    if (showHint) applyHint(el);
    return visibleLines.length;
  }

  // ---------- 主流程 ----------

  // 真正干活的识别流程。「手动点小标/快捷键」和「暂停即自动识别」都走这里，
  // 避免两套逻辑各写一遍、以后改一处忘一处。
  // showHint：手动恒为 true；自动按面板开关（默认 false）。
  // auto：true 表示「暂停即自动识别」触发，遇到纯画面（0 行文字）时静默结束不打扰用户。
  async function runRecognize({ showHint = true, auto = false } = {}) {
    if (state === 'busy') return;
    if (!isUsable(activeVideo)) return;
    // 扩展刚重载/更新时旧标签页的上下文会失效，静默收起小标，不弹红框也不报错
    if (!isContextValid()) {
      clearLayer();
      hideBtn();
      return;
    }

    const v = activeVideo;
    // 领票：此刻的 taskToken 代表「当前有效」。之后一旦有人 +1，这张票就作废。
    const token = taskToken;

    // 这趟任务是不是已经被后来的事件顶掉了
    const stale = () => token !== taskToken || state !== 'busy';
    // 交接 busy。只有**还握着令牌**的任务才有权解锁 ——
    // 否则过期任务一句 state='idle' 会把后来者刚起的那趟任务直接打死。
    const releaseBusy = () => {
      if (busyToken !== token) return;
      busyToken = -1;
      if (state === 'busy') state = 'idle';
    };

    state = 'busy';
    busyToken = token;
    clearBtnError();
    btn.classList.add('lt-busy');
    btn.classList.remove('lt-active');

    let raw0 = rawFrameRect(v);
    let f = clipToViewport(raw0);
    let cropRectTop = f;
    let cropFrameInfo = { ox: 0, oy: 0, scaleX: 1, scaleY: 1 };

    // 出错的现场数据，catch 里一起打出来。
    // 为什么要它：content script 的 console **会显示在扩展的「错误」页上**，
    // 所以用户截一张图，就能看到坐标 / dpr / 截图大小 / OCR 原始行数 / 小标样式 —— 不用来回猜。
    // （实测过：光看「画面里没有识别到文字」这一句，完全分不出是"裁错位置"还是"那帧真没字"）
    let capBytes = 0;
    let ocrRawLines = -1;

    try {
      let cap;
      try {
        // 抓帧前把小标与提示胶囊立刻藏起来（用 visibility:hidden 绕开 opacity 过渡，避免残影被拍进画面）
        btn.style.visibility = 'hidden';
        if (toastEl) {
          toastEl.classList.remove('lt-toast-show');
          toastEl.style.visibility = 'hidden';
        }
        hiddenCount++;
        await nextFrame();
        // 等待隐藏小标的两帧期间，用户可能切了全屏或播放器刚完成布局。
        // 在发起截图前重新取坐标，避免用旧窗口尺寸裁剪新布局的截图。
        if (stale()) { releaseBusy(); return; }
        if (!isUsable(v)) throw new Error('视频已离开页面或不可用，请重新尝试');
        raw0 = rawFrameRect(v);
        f = clipToViewport(raw0);

        const topInfo = await getFrameOffsetToTop();
        if (stale()) { releaseBusy(); return; }
        if (!topInfo.ok) throw new Error('无法定位内嵌播放器画面坐标');

        const fScaleX = Number.isFinite(topInfo.scaleX) && topInfo.scaleX > 0 ? topInfo.scaleX : 1;
        const fScaleY = Number.isFinite(topInfo.scaleY) && topInfo.scaleY > 0 ? topInfo.scaleY : 1;
        // 将本帧内矩形按外层 iframe 缩放因子换算为顶层标签页坐标，并与顶层视口求交
        const tl = Math.max(f.x * fScaleX + topInfo.ox, topInfo.clipL);
        const tt = Math.max(f.y * fScaleY + topInfo.oy, topInfo.clipT);
        const tr = Math.min((f.x + f.w) * fScaleX + topInfo.ox, topInfo.clipR);
        const tb = Math.min((f.y + f.h) * fScaleY + topInfo.oy, topInfo.clipB);
        cropRectTop = { x: tl, y: tt, w: Math.max(0, tr - tl), h: Math.max(0, tb - tt) };
        f = {
          x: (tl - topInfo.ox) / fScaleX,
          y: (tt - topInfo.oy) / fScaleY,
          w: cropRectTop.w / fScaleX,
          h: cropRectTop.h / fScaleY,
        };
        cropFrameInfo = { ox: topInfo.ox, oy: topInfo.oy, scaleX: fScaleX, scaleY: fScaleY };

        if (raw0.w <= 0 || raw0.h <= 0 || cropRectTop.w <= 0 || cropRectTop.h <= 0) {
          throw new Error('无法获取当前视频画面区域');
        }
        cap = await sendMsg({ type: 'capture' });
      } finally {
        // 用「有几趟任务正在藏小标」的计数决定什么时候恢复显示，而不是直接置空：
        // 两趟任务重叠时，先结束的那趟会把还没抓完的另一趟的小标提前放出来 ——
        // 那颗小标就会被拍进画面里，而且事后完全看不出它为什么会露出来。
        hiddenCount--;
        if (hiddenCount <= 0) {
          hiddenCount = 0;
          btn.style.visibility = '';
          if (toastEl) toastEl.style.visibility = '';
        }
      }

      // ⚠️ 验票必须放在 !cap.ok 的判断**之前**。
      //    抓帧结果本身就可能带着失败（cap.ok === false）——那一瞬间还没验过票就 throw，
      //    于是「旧任务的失败」会一路写到「新视频的小标」上（实测复现过）。
      if (stale()) { releaseBusy(); return; }
      if (!cap.ok) throw new Error(cap.error);
      capBytes = (cap.dataUrl || "").length;

      const cropped = await cropToBase64(cap.dataUrl, cropRectTop);
      if (stale()) { releaseBusy(); return; }
      // 用实际裁切回推的顶层矩形同步修正本帧矩形 f，防止夹紧边缘时文字层错位拉伸
      if (cropped.actualRectTop) {
        f = {
          x: (cropped.actualRectTop.x - cropFrameInfo.ox) / cropFrameInfo.scaleX,
          y: (cropped.actualRectTop.y - cropFrameInfo.oy) / cropFrameInfo.scaleY,
          w: cropped.actualRectTop.w / cropFrameInfo.scaleX,
          h: cropped.actualRectTop.h / cropFrameInfo.scaleY,
        };
      }

      const res = await sendMsg({ type: 'ocr', png: cropped.base64, langs: LANGS });
      if (stale()) { releaseBusy(); return; }
      if (!res.ok) throw new Error(res.error);
      ocrRawLines = (res.lines || []).length;

      const lines = (res.lines || []).filter((l) => l.conf >= MIN_CONF);
      if (!lines.length) {
        // 识别过程本身正常，只是这一帧画面里没有文字：静默结束，
        // 不抛异常、不写 console.error、也不弹提示胶囊打扰看片。
        state = 'idle';
        releaseBusy();
        btn.classList.remove('lt-busy', 'lt-active');
        btn.title = auto ? DEFAULT_BTN_TITLE : '当前画面未识别到文字';
        console.log(
          '[Live Text] 当前画面未识别到文字，耗时 ' + res.elapsed_ms + 'ms ' +
          JSON.stringify(lastCropStats || {})
        );
        return;
      }

      // 截图/OCR 是异步的；期间播放器可能切入全屏或改变布局。
      // 比较**未裁剪画面**的宽高比：轻度滚动不会影响宽高比，只有 object-fit: cover 切全屏等
      // 真正改变画面裁切映射的情况才作废。
      const raw1 = rawFrameRect(v);
      if (!isUsable(v) || raw1.w <= 0 || raw1.h <= 0) {
        throw new Error('视频画面已变化，请重新识别');
      }
      if (Math.abs(aspectOf(raw1) - aspectOf(raw0)) > 0.01) {
        throw new Error('识别期间画面比例发生了变化，请重新识别');
      }
      const subRect = {
        rx: (f.x - raw0.x) / raw0.w,
        ry: (f.y - raw0.y) / raw0.h,
        rw: f.w / raw0.w,
        rh: f.h / raw0.h,
      };
      if (auto && isVideoEnded(v)) {
        state = 'idle';
        releaseBusy();
        clearLayer();
        hideBtn();
        return;
      }
      const targetRect = subRectToViewport(raw1, subRect);
      const renderedCount = renderLayer(lines, targetRect, {
        showHint,
        video: v,
        rawAspect: aspectOf(raw1),
        subRect,
      });
      if (!renderedCount) {
        // 识别出的文字全部落在视频上方的可点击控件/推荐浮层上，已全部避让：
        // 按「当前画面未识别到文字」静默/正常结束，不留空层也不报错。
        state = 'idle';
        releaseBusy();
        btn.classList.remove('lt-busy', 'lt-active');
        btn.title = auto ? DEFAULT_BTN_TITLE : '当前画面未识别到文字';
        console.log(
          '[Live Text] 当前画面未识别到文字（可点击控件上的 ' + lines.length + ' 处文字已自动避让），耗时 ' +
          res.elapsed_ms + 'ms'
        );
        return;
      }
      state = 'active';
      releaseBusy();
      btn.classList.remove('lt-busy');
      btn.classList.add('lt-active');
      btn.title = '已识别 ' + renderedCount + ' 处文字，鼠标移到画面上拖选即可复制';
      console.log(
        '[Live Text] 识别到 ' + renderedCount + ' 行' +
        (renderedCount < lines.length ? '（已避让控件 ' + (lines.length - renderedCount) + ' 行）' : '') +
        '，耗时 ' + res.elapsed_ms + 'ms'
      );
    } catch (err) {
      // 扩展已重载/更新导致旧页面上下文失效：静默收起，不弹红点也不报错
      if (!isContextValid() || /Extension context invalidated/i.test(String(err))) {
        state = 'idle';
        releaseBusy();
        clearLayer();
        hideBtn();
        return;
      }

      // 过期任务的失败（例如中途用户切走标签页或恢复播放）不算当前故障，
      // 只打普通日志、不污染扩展「错误」页，也不更新界面。
      if (stale()) {
        releaseBusy();
        console.log('[Live Text] 识别任务已过期，忽略后续异常: token=' + token + ' 当前=' + taskToken, err);
        return;
      }

      const msg = err && err.message ? err.message : String(err);

      // 暂停自动识别出错时保持安静（不红点、不弹窗，避免看片时被打扰）
      if (auto) {
        console.log('[Live Text] 自动识别跳过:', msg);
        btn.classList.remove('lt-busy');
        state = 'idle';
        releaseBusy();
        return;
      }

      console.error('[Live Text]', err);

      // ── 现场快照（截图式诊断）──
      const diag = (() => {
        try {
          const br = v ? v.getBoundingClientRect() : null;
          const iconEl = btn ? btn.querySelector('svg, img') : null; // 图标现在是 <img>
          const ss = iconEl ? getComputedStyle(iconEl) : null;
          const bs = btn ? getComputedStyle(btn) : null;
          const r2 = (x) => Math.round(x);
          return {
            视频矩形: br ? r2(br.x) + ',' + r2(br.y) + ' ' + r2(br.width) + 'x' + r2(br.height) : null,
            画面区: v ? r2(f.x) + ',' + r2(f.y) + ' ' + r2(f.w) + 'x' + r2(f.h) : null,
            dpr: window.devicePixelRatio,
            视口: window.innerWidth + 'x' + window.innerHeight,
            全屏元素: document.fullscreenElement ? document.fullscreenElement.tagName : null,
            截图字节: capBytes,
            OCR原始行数: ocrRawLines,
            裁剪体检: lastCropStats,
            小标: btn ? btn.className : null,
            小标色: bs ? bs.color + ' / ' + bs.backgroundColor : null,
            图标: iconEl && ss ? iconEl.tagName + ' ' + r2(iconEl.getBoundingClientRect().width) + 'x' + r2(iconEl.getBoundingClientRect().height) + ' display=' + ss.display + ' color=' + ss.color : null,
          };
        } catch (e) {
          return { 诊断失败: String(e) };
        }
      })();
      // ⚠️ 必须 JSON.stringify 拼进**消息字符串**里：
      //    扩展的「错误」页只把第一个参数字符串化，对象参数会显示成 [object Object]（实测踩过）。
      console.error('[Live Text] 诊断 ' + JSON.stringify(diag));

      btn.classList.remove('lt-busy');
      btn.classList.add('lt-error');
      // 仅通过小标红点与 title 提示，不在画面上弹大号红条遮挡视频
      btn.title = '出错：' + msg + '｜' + JSON.stringify(diag);
      state = 'idle';
      releaseBusy();
      clearTimeout(errorTimer);
      errorTimer = setTimeout(() => {
        errorTimer = null;
        if (btn) btn.classList.remove('lt-error');
      }, 2500);
    }
  }

  async function onBtnClick(ev) {
    ev.preventDefault();
    ev.stopPropagation();

    // 已经出过结果了
    if (state === 'active') {
      // 自动识别出的层可能「没亮过」（开关默认关着）。用户点小标就是想看位置 ——
      // 第一次点击先把它补亮，不重跑 OCR、瞬时生效；再点才是收起。
      if (layer && layer.dataset.ltHinted !== '1') {
        layer.dataset.ltHinted = '1';
        // instant：层里的 span 已存在，不让它走那 0.6s（实测被主线程挤到 2s+）的过渡
        applyHint(layer, { instant: true });
        return;
      }
      clearLayer();
      return;
    }

    // ⚠️ 手动触发恒为 showHint = true，**故意不读 SHOW_HINT**。
    // 那个开关只管「暂停自动识别」；手动点击是用户明确的「我要看」动作。
    await runRecognize();
  }

  // 「暂停即自动识别」的入口。
  // 延后 600ms 再动手：拖动进度条会连续产生 pause/play，等状态稳定下来，
  // 期间若用户又播放了、或已经识别过，就放弃这次。
  let autoTimer = null;
  function scheduleAutoRecognize(v) {
    clearTimeout(autoTimer);
    autoTimer = null;
    if (isVideoEnded(v)) return;
    autoTimer = setTimeout(() => {
      autoTimer = null;
      if (!AUTO_ON_PAUSE) return;
      // 标签页不可见时不自动识别。
      // 抓帧用的是 captureVisibleTab，它只能截当前可见的标签页；后台标签页必然失败。
      // 而后台标签是用户主动切走的，不该给他弹一条"抓帧失败"的错误 —— 那不是他的操作。
      // （同理，面板里那颗小标也没人点得到。）
      if (document.hidden) return;
      if (!v.paused || !isUsable(v) || isVideoEnded(v)) return;
      if (activeVideo !== v) return;
      if (state !== 'idle') return;
      if (!btn || !btn.classList.contains('lt-show')) return;
      // 自动这条路按面板开关决定要不要亮框（默认不亮：暂停一下就闪一片蓝很烦），且 0 行时静默结束
      runRecognize({ showHint: SHOW_HINT, auto: true });
    }, 600);
  }

  function cancelAutoRecognize() {
    clearTimeout(autoTimer);
    autoTimer = null;
  }

  // ---------- 事件绑定 ----------

  function bindVideo(v) {
    if (!v || v.__ltBound) return;
    v.__ltBound = true;

    v.addEventListener(
      'pause',
      () => {
        // 只认主视频 —— 推荐视频的悬停预览窗也会 pause，
        // 不过滤的话那个小窗上也会冒出小标
        if (!isMainVideo(v)) return;
        if (shortcutPendingVideo === v) {
          shortcutPendingVideo = null;
          showBtn(v);
          cancelAutoRecognize();
          runRecognize({ showHint: true });
          return;
        }
        // 视频严格自然播完（v.ended）时：清理旧文字层与小标，避免干扰「取消连播」等结尾交互。
        // 若只是停在最后 0.5s 内或有限时长的 MSE 直播流（v.ended === false），仍保留手动小标，仅不自动识别。
        if (isStrictlyEnded(v)) {
          if (activeVideo === v) {
            invalidateTasks();
            cancelAutoRecognize();
            clearLayer();
            hideBtn();
          }
          return;
        }
        showBtn(v);
        // 开了「暂停即识别」就顺手跑一次，不用再点小标；末尾 0.5s 临界态跳过自动识别。
        // 这里**故意不先判 AUTO_ON_PAUSE**：开关值从 chrome.storage 异步读来，
        // 但 600ms 后定时器真正执行时才读一次 —— 那时值一定已经到位，更稳。
        if (!isVideoEnded(v)) {
          scheduleAutoRecognize(v);
        }
      },
      true
    );

    v.addEventListener(
      'ended',
      () => {
        if (shortcutPendingVideo === v) shortcutPendingVideo = null;
        if (activeVideo === v) {
          invalidateTasks();
          cancelAutoRecognize();
          clearLayer();
          hideBtn();
        }
      },
      true
    );

    // 页面加载时视频本来就可能是暂停的（或在脚本注入前就被暂停了），
    // 这种情况下 pause 事件永远不会再来一次，所以要主动补一次检查。
    //
    // ⚠️ 以前这里只调 showBtn，不调 scheduleAutoRecognize ——
    //    于是「打开页面就是暂停状态」（比如关了自动播放）时，小标出来了但不会自动识别，
    //    必须再手动播放→暂停一次才触发，看着像坏了。
    //
    // 两个收口条件，缺一不可：
    //   bootChecked —— 只补一次，否则后面 durationchange（切清晰度/直播）会反复重跑 OCR
    //   hasPlayed   —— 真播过之后的暂停有 pause 事件走正常流程，不该在这里重复触发
    // 惰性视口观察器：首屏以下默认暂停的视频在滚入视口时自动补检一次，无离屏暂停视频时零创建
    let bootChecked = false;
    let hasPlayed = false;
    const checkAlreadyPaused = () => {
      if (bootChecked || hasPlayed) return;
      if (!v.paused || !isUsable(v) || isStrictlyEnded(v)) return;
      if (!isMainVideo(v)) {
        watchOffscreenPausedVideo(v, checkAlreadyPaused);
        return;
      }
      // 已经有正在视口内服务的活跃主视频时，次视频不抢占焦点（忽略已 display:none 或滚出视口的旧视频）
      if (activeVideo && activeVideo !== v && isMainVideo(activeVideo)) return;
      unwatchOffscreenPausedVideo(v);
      bootChecked = true;
      showBtn(v);
      if (!isVideoEnded(v)) {
        scheduleAutoRecognize(v);
      }
    };
    v.addEventListener('loadedmetadata', checkAlreadyPaused, true);
    v.addEventListener('durationchange', checkAlreadyPaused, true);
    if (v.readyState >= 1) {
      setTimeout(checkAlreadyPaused, 400);
    }

    // 画中画进入/退出处理：进入 PiP 后清理原页占位框上的按钮与文字层；退出后若仍暂停则恢复小标
    v.addEventListener(
      'enterpictureinpicture',
      () => {
        if (activeVideo === v) {
          invalidateTasks();
          cancelAutoRecognize();
          clearLayer();
          hideBtn();
        }
      },
      true
    );
    v.addEventListener(
      'leavepictureinpicture',
      () => {
        if (v.paused && isMainVideo(v) && !isStrictlyEnded(v)) {
          showBtn(v);
        }
      },
      true
    );

    v.addEventListener(
      'play',
      () => {
        hasPlayed = true;
        unwatchOffscreenPausedVideo(v);
        // 只有当前主视频播放才会让当前识别任务作废；其他视频的预览播放不能影响它。
        if (activeVideo === v) {
          invalidateTasks();
          cancelAutoRecognize();
          clearLayer();
          hideBtn();
        }
      },
      true
    );

    v.addEventListener(
      'seeking',
      () => {
        if (activeVideo !== v || !v.paused) return;
        // 暂停态下拖动进度条 / 方向键切帧：旧帧任务立刻作废并释放 busy 锁，避免新帧点击被吞
        invalidateTasks();
        cancelAutoRecognize();
        clearLayer();
      },
      true
    );

    v.addEventListener(
      'seeked',
      () => {
        if (!v.paused || !isMainVideo(v)) return;
        if (isStrictlyEnded(v)) {
          if (activeVideo === v) {
            invalidateTasks();
            cancelAutoRecognize();
            clearLayer();
            hideBtn();
          }
          return;
        }
        if (activeVideo === v) {
          if (state === 'active' || state === 'busy') {
            invalidateTasks();
            clearLayer();
          }
          // 从播完态拖回进度条时，恢复小标显示与暂停自动识别
          if (!wantBtn) showBtn(v);
          if (!isVideoEnded(v)) scheduleAutoRecognize(v);
        } else if (!activeVideo || !isUsable(activeVideo) || !isMainVideo(activeVideo)) {
          // 视频一直自动播放到播完、从未暂停过（activeVideo 尚未绑定），
          // 用户在播完态直接拖回进度条时也要恢复小标与自动识别。
          showBtn(v);
          if (!isVideoEnded(v)) scheduleAutoRecognize(v);
        }
      },
      true
    );

    v.addEventListener(
      'emptied',
      () => {
        // SPA 切集或切清晰度复用同一个 <video> 时，重置初始化标记，确保新片源暂停态可重新挂出小标
        bootChecked = false;
        hasPlayed = false;
        unwatchOffscreenPausedVideo(v);
        if (shortcutPendingVideo === v) shortcutPendingVideo = null;
        // 只有当前主视频源被清空，才作废当前识别任务。
        if (activeVideo === v) {
          invalidateTasks();
          cancelAutoRecognize();
          clearLayer();
          hideBtn();
          if (resizeObserver) {
            resizeObserver.disconnect();
            resizeObserver = null;
          }
          activeVideo = null;
        }
      },
      true
    );
  }

  // ---------- 首屏以下预暂停视频的惰性视口观察器 ----------
  let offscreenPausedIO = null;
  const offscreenPausedCallbacks = new WeakMap();

  function watchOffscreenPausedVideo(v, cb) {
    if (!v || typeof IntersectionObserver === 'undefined') return;
    if (offscreenPausedCallbacks.has(v)) return;
    if (!offscreenPausedIO) {
      offscreenPausedIO = new IntersectionObserver(
        (entries) => {
          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (!entry.isIntersecting) continue;
            const target = entry.target;
            const fn = offscreenPausedCallbacks.get(target);
            if (fn) fn();
          }
        },
        { threshold: 0.5 }
      );
    }
    offscreenPausedCallbacks.set(v, cb);
    offscreenPausedIO.observe(v);
  }

  function unwatchOffscreenPausedVideo(v) {
    if (!v || !offscreenPausedIO || !offscreenPausedCallbacks.has(v)) return;
    offscreenPausedCallbacks.delete(v);
    offscreenPausedIO.unobserve(v);
  }

  // ---------- 扫描并绑定页面上的 video（含开放与闭合 Shadow DOM） ----------
  const observedShadows = new WeakSet();
  let scanTimer = null;
  const pendingAddedRoots = new Set();
  let pendingRemovalCheck = false;

  function scanSubtree(node) {
    if (!node) return;
    if (node.nodeType === 1) {
      if (node.tagName === 'VIDEO') {
        bindVideo(node);
        return;
      }
      const sr0 = getShadowRoot(node);
      if (sr0) {
        observeShadowRoot(sr0);
        scan(sr0);
      }
      if (!node.firstElementChild) return;
      const list = node.querySelectorAll('video');
      for (let i = 0; i < list.length; i++) bindVideo(list[i]);
      const all = node.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const sr = getShadowRoot(all[i]);
        if (sr) {
          observeShadowRoot(sr);
          scan(sr);
        }
      }
    }
  }

  function scan(root = document) {
    if (root === document) cleanupDetachedVideo();
    const list = root.querySelectorAll('video');
    for (let i = 0; i < list.length; i++) bindVideo(list[i]);
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      const sr = getShadowRoot(all[i]);
      if (sr) {
        observeShadowRoot(sr);
        scan(sr);
      }
    }
  }

  function flushPendingMutations() {
    scanTimer = null;
    if (pendingRemovalCheck) {
      pendingRemovalCheck = false;
      cleanupDetachedVideo();
    }
    // 动态 HTMLCollection 在无 <video> 的网页上为 O(1) 零开销
    const liveVideos = document.getElementsByTagName('video');
    for (let i = 0; i < liveVideos.length; i++) bindVideo(liveVideos[i]);

    if (pendingAddedRoots.size > 0) {
      const roots = Array.from(pendingAddedRoots);
      pendingAddedRoots.clear();
      for (let i = 0; i < roots.length; i++) {
        const el = roots[i];
        if (el.isConnected) scanSubtree(el);
      }
    }
  }

  function onMutations(records) {
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (rec.removedNodes.length > 0 && activeVideo && !activeVideo.isConnected) {
        pendingRemovalCheck = true;
      }
      const added = rec.addedNodes;
      for (let j = 0; j < added.length; j++) {
        const n = added[j];
        if (n.nodeType !== 1) continue;
        if (n.id === 'livetext-layer' || n.id === 'livetext-btn' || n.id === 'livetext-toast') continue;
        if (n.tagName === 'VIDEO') {
          bindVideo(n);
        } else if (getShadowRoot(n) || n.firstElementChild) {
          if (pendingAddedRoots.size < 200) pendingAddedRoots.add(n);
        }
      }
    }
    if (!pendingRemovalCheck && pendingAddedRoots.size === 0) return;
    if (scanTimer) return;
    scanTimer = setTimeout(flushPendingMutations, 800);
  }

  const mo = new MutationObserver(onMutations);
  function observeShadowRoot(sr) {
    if (!sr || observedShadows.has(sr)) return;
    observedShadows.add(sr);
    try {
      mo.observe(sr, { childList: true, subtree: true });
    } catch (_) {}
  }

  scan();
  mo.observe(document.documentElement, { childList: true, subtree: true });

  // 计算视频在当前视口、祖先 overflow 裁切容器与非播放器吸顶导航栏下的实际可见区域。
  // 用于对 #livetext-layer 施加 clip-path，避免页面滚动时文字层浮在吸顶导航栏或局部滚动容器外部。
  function getVisibleClipRect(video) {
    let left = 0;
    let top = 0;
    let right = window.innerWidth;
    let bottom = window.innerHeight;

    if (!video || !video.isConnected) return { left, top, right, bottom };

    const fs = document.fullscreenElement || document.webkitFullscreenElement || null;
    const inFullscreen = !!(fs && containsDeep(fs, video));

    // 1. 沿祖先链与所有真正生效的 overflow 裁切容器求交。
    // ⚠️ 两条 CSS 规范边界缺一不可：
    //    ① 全屏元素（document.fullscreenElement）位于 Top Layer，绝不受其外部任何祖先的 overflow 裁切
    //      （在 X.com 等站点，外层 overflow:hidden 容器会因播放器进入全屏脱离文档流而塌缩为 height=0，
    //       越过 fs 继续求交会把 #livetext-layer 整层裁成 inset(100%) 导致画面上选不到任何字！）；
    //    ② 网页全屏 / 弹窗常使用 position:fixed 脱离文档流，其外部普通 overflow:hidden 祖先同样不会裁切它
    //      （只有建立了 fixed 包含块的祖先如 transform/filter/perspective/contain 才会裁切）。
    let passedFixed = getComputedStyle(video).position === 'fixed';
    for (
      let cur = video.parentElement || (video.parentNode && video.parentNode.host) || null;
      cur && cur !== document.body && cur !== document.documentElement;
      cur = cur.parentElement || (cur.parentNode && cur.parentNode.host) || null
    ) {
      const cs = getComputedStyle(cur);
      const createsFixedCB =
        (cs.transform && cs.transform !== 'none') ||
        (cs.filter && cs.filter !== 'none') ||
        (cs.perspective && cs.perspective !== 'none') ||
        (cs.backdropFilter && cs.backdropFilter !== 'none') ||
        (cs.contain && /paint|layout|strict|content/.test(cs.contain));

      if (!passedFixed || createsFixedCB) {
        const ovX = cs.overflowX;
        const ovY = cs.overflowY;
        if (
          ovX === 'hidden' || ovX === 'auto' || ovX === 'scroll' || ovX === 'clip' ||
          ovY === 'hidden' || ovY === 'auto' || ovY === 'scroll' || ovY === 'clip'
        ) {
          const cr = cur.getBoundingClientRect();
          if (ovX !== 'visible') {
            left = Math.max(left, cr.left);
            right = Math.min(right, cr.right);
          }
          if (ovY !== 'visible') {
            top = Math.max(top, cr.top);
            bottom = Math.min(bottom, cr.bottom);
          }
        }
      }
      if (inFullscreen && cur === fs) break;
      if (cs.position === 'fixed') passedFixed = true;
    }

    // 2. 检测遮挡视频顶部的非播放器系吸顶/固定导航栏（position: fixed | sticky）。
    //    全屏 Top Layer 位于所有页面导航栏之上，无需也不应做顶栏探测。
    if (inFullscreen) return { left, top, right, bottom };

    const vr = video.getBoundingClientRect();
    const visL = Math.max(left, vr.left);
    const visR = Math.min(right, vr.right);
    const visT = Math.max(top, vr.top);
    const visB = Math.min(bottom, vr.bottom);
    if (visR - visL > 20 && visB - visT > 20 && visT < window.innerHeight * 0.35) {
      const sampleXs = [visL + (visR - visL) * 0.25, visL + (visR - visL) * 0.5, visL + (visR - visL) * 0.75];
      const probeY = Math.min(visB - 1, Math.max(2, visT + 4));
      for (let xi = 0; xi < sampleXs.length; xi++) {
        let stack;
        try {
          stack = document.elementsFromPoint(sampleXs[xi], probeY);
        } catch (_) {
          continue;
        }
        for (let si = 0; si < stack.length; si++) {
          const el = stack[si];
          if (!el || el.nodeType !== 1 || isOwnOverlayEl(el)) continue;
          if (el === video || containsDeep(el, video)) break;
          if (belongsToPlayerSubtree(el) || isVisuallyTransparent(el)) continue;
          // 沿祖先找对应的 fixed/sticky 顶栏容器
          let bar = null;
          for (
            let anc = el;
            anc && anc !== document.body && anc !== document.documentElement;
            anc = anc.parentElement
          ) {
            if (containsDeep(anc, video)) break;
            const pos = getComputedStyle(anc).position;
            if (pos === 'fixed' || pos === 'sticky') {
              bar = anc;
              break;
            }
          }
          if (bar) {
            const br = bar.getBoundingClientRect();
            if (br.top <= visT + 8 && br.bottom > top && br.height > 0 && br.height < window.innerHeight * 0.4) {
              top = Math.max(top, br.bottom);
            }
            break;
          }
        }
      }
    }

    return { left, top, right, bottom };
  }

  function applyLayerClip(el, target, video) {
    if (!el || !target) return;
    const clip = getVisibleClipRect(video);
    const ovL = Math.max(target.x, clip.left);
    const ovT = Math.max(target.y, clip.top);
    const ovR = Math.min(target.x + target.w, clip.right);
    const ovB = Math.min(target.y + target.h, clip.bottom);
    if (ovR - ovL <= 4 || ovB - ovT <= 4) {
      el.style.clipPath = 'inset(100%)';
      return;
    }
    const iTop = Math.max(0, clip.top - target.y);
    const iRight = Math.max(0, target.x + target.w - clip.right);
    const iBottom = Math.max(0, target.y + target.h - clip.bottom);
    const iLeft = Math.max(0, clip.left - target.x);
    if (iTop <= 0.5 && iRight <= 0.5 && iBottom <= 0.5 && iLeft <= 0.5) {
      el.style.clipPath = '';
    } else {
      el.style.clipPath =
        'inset(' + iTop.toFixed(1) + 'px ' + iRight.toFixed(1) + 'px ' + iBottom.toFixed(1) + 'px ' + iLeft.toFixed(1) + 'px)';
    }
  }

  // 全屏切换 / 窗口缩放 / 视频尺寸变化，这三类场景下浏览器要等一帧才会把布局算好。
  // 若事件一到就调 getBoundingClientRect()，拿到的是旧坐标 ——
  // 表现就是「全屏后小标跑到画面外」或「干脆看不见」。
  // 所以统一走这个「等两帧再重定位」的调度器。
  let relocatePending = false;
  function scheduleRelocate() {
    // 无活跃视频且无文字层时直接早退，避免在普通非视频页面滚动时产生无意义的 rAF 唤醒
    if (!activeVideo && !layer) return;
    if (relocatePending) return;
    relocatePending = true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        relocatePending = false;

        // 主视频切换时仍清理孤儿层；同一视频仅发生布局/滚动变化时，
        // 用缓存的归一化 OCR 坐标重排文字框，不重复抓帧或识别。
        if (layer && layerVideo && layerVideo !== activeVideo) {
          clearLayer();
        } else if (state === 'active' && layer && layerLines && layerVideo === activeVideo) {
          const lines = layerLines;
          const video = layerVideo;
          const subRect = layerSubRect;
          const wasHinted = layer.dataset.ltHinted === '1';
          const hintVisible = layer.classList.contains('lt-hint');
          // 使用未裁剪画面 rawFrameRect 校验宽高比与重定位：
          // 轻度滚动导致视频顶部被视口裁掉几像素时，未裁剪画面宽高比不变，文字层稳定跟随不消失。
          const raw = rawFrameRect(video);
          if (!isUsable(video) || raw.w <= 0 || raw.h <= 0) {
            clearLayer();
          } else if (Math.abs(aspectOf(raw) - layerAspect) > 0.01) {
            // 未裁剪画面的宽高比变了（如 object-fit: cover 切全屏）⇒ 映射关系已变，撤层防错位。
            console.warn(
              '[Live Text] 画面比例已变化（' + layerAspect.toFixed(3) + ' → ' + aspectOf(raw).toFixed(3) +
              '），缓存的文字坐标不再适用，已撤除文字层；请重新识别'
            );
            clearLayer();
          } else {
            // video 元素自身全屏时没有可用挂载点；保留缓存，退出全屏后再重排。
            const root = mountRoot();
            if (root) {
              const target = subRectToViewport(raw, subRect);
              const oldW = parseFloat(layer.style.width) || 0;
              const oldH = parseFloat(layer.style.height) || 0;
              // 纯滚动/位移时只移动容器并更新裁切，不重建文字节点，避免破坏当前选区。
              // 若尺寸或全屏挂载根变化，才重排文字框。
              if (
                layer.parentNode === root &&
                layer.childElementCount > 0 &&
                Math.abs(oldW - target.w) < 0.5 &&
                Math.abs(oldH - target.h) < 0.5
              ) {
                layer.style.left = target.x + 'px';
                layer.style.top = target.y + 'px';
                applyLayerClip(layer, target, video);
              } else {
                const renderedCount = renderLayer(lines, target, {
                  showHint: hintVisible,
                  video,
                  rawAspect: aspectOf(raw),
                  subRect,
                  keepCacheOnEmpty: true,
                });
                if (renderedCount > 0 && layer) {
                  layer.dataset.ltHinted = wasHinted ? '1' : '0';
                } else if (renderedCount === 0 && layer && state === 'active') {
                  // 全屏切换瞬间若因短暂过渡浮层导致 0 行可见，400ms 后自动尝试复排恢复
                  setTimeout(() => {
                    if (state === 'active' && layer && layer.childElementCount === 0 && layerVideo === video) {
                      scheduleRelocate();
                    }
                  }, 400);
                }
              }
            }
          }
        } else {
          dropStaleLayer();
        }

        // 若主视频已被移除（SPA 切换/关弹窗且未触发 emptied），回收残留按钮
        cleanupDetachedVideo();
        if (!isUsable(activeVideo)) return;
        // ⚠️ 判据是「想不想显示」而不是「当前有没有 lt-show」：
        //    后者在 video 自身全屏或滚出视口期间会被摘掉，用它判断就会导致回来后小标消失。
        if (!wantBtn || !btn) return;

        // 全屏进出 / 滚动时挂载点与可见性会变，交由 syncBtnMount 统一处理
        syncBtnMount();
      });
    });
  }

  window.addEventListener('resize', scheduleRelocate, true);
  document.addEventListener('fullscreenchange', scheduleRelocate);
  document.addEventListener('webkitfullscreenchange', scheduleRelocate);

  // 页面滚动不应直接清除识别结果：Safari 风格的文字层应继续跟随视频。
  // scheduleRelocate 会更新位置；仅位置变化时保留原文字节点和当前选区。
  window.addEventListener('scroll', scheduleRelocate, { passive: true, capture: true });

  // ---------- 两段式：第一下只取消选中，第二下才恢复播放 ----------
  //
  // 要的效果（对齐 Safari 实况文本）：
  //   选中画面文字后，**第一下**点旁边空白 → 只取消选中、**不播放**；
  //   **第二下**再点 → 才开始播放。
  //
  // 改之前的行为是「一下就被网站接走、立刻播起来」，根因有两层 ——
  //   · B站 / YouTube 这类播放器**点画面本身就会切换播放** ⇒ 第一下会被网站接走。
  //   · 我们的浮层挂在 document.body 上（不在播放器内部）⇒ 点**被文字块盖住**的区域时，
  //     点击根本传不到网站，那一块就成了死区。
  // 所以两个方向都得补：第一下**由我们吞掉**，第二下**由我们兜底**。

  /** 底部留出多少像素给网站自己的控制栏（进度条 / 音量 / 全屏…）。
   *  这一条带里的点击**完全不接管** —— 点进度条应当按网站原本的行为走。 */
  const CONTROL_STRIP_PX = 60;

  /**
   * 点击目标是不是「播放器自己那一支」的元素。
   *
   * ⚠️ 这条是**必须的保险**，实测踩过坑：
   *   陪读蛙 / Yomitan 这类词典翻译工具的浮条是**普通 `<div>`**（不是 `<button>`），
   *   光靠排除 button/a/[role=...] **拦不住** ✗ —— 用户选完词去点「翻译」，
   *   那一下被我们当成「取消选中」吞掉了 ⇒ **点了没反应** ✗
   *
   * 判据：从点击目标往上游走，**只要撞到 video 本身、或撞到「包含 video 的祖先」**，
   * 就算播放器自己那一支 ✓。
   *   · B站 的播放器浮层（绝对定位）在 `<div class="bpx-player-video-wrap">` 里，
   *     那个容器**也包着 video** ⇒ 判为真 ⇒ 正常接管 ✓
   *   · 陪读蛙 / Yomitan 的浮条挂在 `document.body` 下，是**另一支** ⇒ 判为假 ⇒ 绝不接管 ✓
   *
   * 这是**结构性**判据，不猜 class 名、不看 z-index、也不依赖 position ⇒ 稳。
   */
  const INTERACTIVE_SELECTOR =
    'button, a, input, select, textarea, summary, label, ' +
    '[role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], ' +
    '[role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], ' +
    '[role="slider"], [role="checkbox"], [role="radio"], [role="menu"], ' +
    'ul > li, ol > li, [contenteditable="true"], [onclick], [tabindex]:not([tabindex="-1"])';

  function hasOwnVisibleText(el) {
    if (!el || !el.childNodes) return false;
    for (let i = 0; i < el.childNodes.length; i++) {
      const n = el.childNodes[i];
      if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0) return true;
    }
    return false;
  }

  function parseBgAlpha(bg) {
    if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') return 0;
    const m = bg.match(/rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/);
    if (!m) return 1;
    return m[1] === undefined ? 1 : parseFloat(m[1]) || 0;
  }

  function hasVisibleBoxStyle(cs) {
    if (!cs) return false;
    if (parseBgAlpha(cs.backgroundColor) >= 0.05) return true;
    if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
    if (cs.boxShadow && cs.boxShadow !== 'none') return true;
    if (
      (parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none') ||
      (parseFloat(cs.borderRightWidth) > 0 && cs.borderRightStyle !== 'none') ||
      (parseFloat(cs.borderBottomWidth) > 0 && cs.borderBottomStyle !== 'none') ||
      (parseFloat(cs.borderLeftWidth) > 0 && cs.borderLeftStyle !== 'none')
    ) {
      return true;
    }
    return false;
  }

  /** 判断元素是否为覆盖大半视频画面的空白“点击播放/暂停遮罩层”。
   *  许多播放器把点击遮罩作为 <video> 的同级 <div>（而非祖先），设 cursor:pointer 或 role="button"。
   *  这类全画面空白手势层不是局部按钮，绝不能把整帧字幕全清掉。 */
  function isFullVideoClickMask(el, video = activeVideo) {
    if (!el || el.nodeType !== 1 || !video) return false;
    const tag = el.tagName;
    if (tag === 'A' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return false;
    if (hasOwnVisibleText(el)) return false;
    const vr = video.getBoundingClientRect();
    if (vr.width <= 0 || vr.height <= 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width < vr.width * 0.65 || r.height < vr.height * 0.65) return false;
    const cs = getComputedStyle(el);
    if (parseBgAlpha(cs.backgroundColor) >= 0.5) return false;
    return true;
  }

  /** 目标是否为播放器内的交互控件（画质/字幕/倍速菜单、分享按钮、片尾卡片等）。
   *  这些控件位于画面区域内且常高于底部 60px，绝不能被吞掉点击或触发 300ms 兜底播放。 */
  function isInteractiveControl(t, video = activeVideo) {
    if (!t || !t.closest) return false;
    const hit = t.closest(INTERACTIVE_SELECTOR);
    if (!hit || hit === video) return false;
    // 若命中元素本身包着 video（如某些播放器给外层容器标了 role="button" 或信息流 <li>），不视为独立控件
    if (containsDeep(hit, video)) return false;
    // 覆盖大半画面的空白点击播放遮罩也不视为独立控件
    if (isFullVideoClickMask(hit, video)) return false;
    return true;
  }

  /** 判断元素是否为位于 video 上方的非语义可点击控件（如用普通 <div>/<span> + cursor:pointer
   *  实现的「取消连播」「推荐卡片」）。兼容同级空白点击遮罩与外层带 cursor:pointer 的播放器容器。 */
  function isPointerControl(el, video = activeVideo) {
    if (!el || el.nodeType !== 1) return false;
    if (isFullVideoClickMask(el, video)) return false;

    const vr = video ? video.getBoundingClientRect() : null;
    const vArea = vr ? vr.width * vr.height : 0;

    let cur = el;
    let sawPointer = false;
    let sawNonPointerBetween = false;
    let hasExplicitControlCue = false;
    let stopAnc = null;

    while (cur && cur.nodeType === 1) {
      if (cur === video || containsDeep(cur, video)) {
        stopAnc = cur;
        break;
      }
      if (isFullVideoClickMask(cur, video)) {
        cur = cur.parentElement || (cur.parentNode && cur.parentNode.host) || null;
        continue;
      }
      const cs = getComputedStyle(cur);
      if (cs.cursor === 'pointer') {
        sawPointer = true;
        if (!hasExplicitControlCue) {
          if (cur.style && cur.style.cursor === 'pointer') {
            hasExplicitControlCue = true;
          } else if (vArea > 0 && cs.userSelect !== 'text') {
            const cr = cur.getBoundingClientRect();
            const cArea = cr.width * cr.height;
            if (cArea > 0 && cArea < vArea * 0.45 && (hasVisibleBoxStyle(cs) || hasOwnVisibleText(cur))) {
              hasExplicitControlCue = true;
            }
          }
        }
      } else if (sawPointer) {
        sawNonPointerBetween = true;
      }
      cur = cur.parentElement || (cur.parentNode && cur.parentNode.host) || null;
    }

    if (!sawPointer) return false;
    if (sawNonPointerBetween) return true;
    if (stopAnc && getComputedStyle(stopAnc).cursor === 'pointer') {
      return hasExplicitControlCue;
    }
    return true;
  }

  function isOwnOverlayEl(el) {
    if (!el || !el.closest) return false;
    return !!(
      el.closest('#livetext-layer') ||
      el.closest('#livetext-btn') ||
      el.closest('#livetext-toast')
    );
  }

  /** 检测视口坐标 (x, y) 处、视觉上排在 video 上方的 DOM 栈中是否存在可点击交互控件。 */
  function isPointBlockedByControl(x, y, video, root = document, visited = new Set()) {
    if (!root || typeof root.elementsFromPoint !== 'function') return false;
    if (visited.has(root)) return false;
    visited.add(root);

    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
      return false;
    }

    let stack;
    try {
      stack = root.elementsFromPoint(x, y);
    } catch (_) {
      return false;
    }
    if (!stack || !stack.length) return false;

    for (let i = 0; i < stack.length; i++) {
      const el = stack[i];
      if (!el || el.nodeType !== 1) continue;
      if (isOwnOverlayEl(el)) continue;

      if (el === video) break;

      if (containsDeep(el, video)) {
        // 若 video 位于 Shadow DOM（含闭合）内部，下钻检查其内部叠在 video 上方的控件
        const srInner = getShadowRoot(el);
        if (srInner && !visited.has(srInner)) {
          if (isPointBlockedByControl(x, y, video, srInner, visited)) {
            return true;
          }
        }
        break;
      }

      // 跳过已淡出为透明（opacity≈0）但未设 pointer-events:none 的隐藏浮层，避免误杀画面文字
      if (isVisuallyTransparent(el)) continue;

      if (isInteractiveControl(el, video) || isPointerControl(el, video)) {
        return true;
      }

      const sr = getShadowRoot(el);
      if (sr && !visited.has(sr)) {
        if (isPointBlockedByControl(x, y, video, sr, visited)) {
          return true;
        }
      }
    }
    return false;
  }

  /** 对单条 OCR 框进行多点采样：多数采样点（≥ 50%）落于可点击控件上才跳过，
   *  避免长字幕某端擦过一个小角标就被整行误杀。 */
  function isLineBlockedByControl(l, f, video) {
    if (!video || !f || f.w <= 0 || f.h <= 0) return false;
    const left = f.x + l.x * f.w;
    const top = f.y + (1 - l.y - l.h) * f.h;
    const wPx = l.w * f.w;
    const hPx = l.h * f.h;
    if (wPx <= 0 || hPx <= 0) return false;

    const cx = left + wPx * 0.5;
    const cy = top + hPx * 0.5;
    const points = [[cx, cy]];

    if (wPx >= hPx) {
      if (wPx >= 12) {
        points.push([left + wPx * 0.2, cy], [left + wPx * 0.8, cy]);
      }
      if (wPx >= 160) {
        points.push([left + wPx * 0.35, cy], [left + wPx * 0.65, cy]);
      }
    } else {
      if (hPx >= 12) {
        points.push([cx, top + hPx * 0.2], [cx, top + hPx * 0.8]);
      }
      if (hPx >= 160) {
        points.push([cx, top + hPx * 0.35], [cx, top + hPx * 0.65]);
      }
    }

    let blocked = 0;
    const need = Math.ceil(points.length / 2);
    for (let i = 0; i < points.length; i++) {
      if (isPointBlockedByControl(points[i][0], points[i][1], video)) {
        blocked++;
        if (blocked >= need) return true;
      }
    }
    return false;
  }

  function belongsToPlayerSubtree(t) {
    if (!t) return false;
    for (
      let el = t;
      el && el !== document.body && el !== document.documentElement;
      el = el.parentElement || (el.parentNode && el.parentNode.host) || null
    ) {
      if (el === activeVideo) return true;
      if (containsDeep(el, activeVideo)) return true;
    }
    return false;
  }

  /** 这次点击是否落在「我们要接管的那片区域」里。 */
  function inOverlayZone(ev) {
    if (!isUsable(activeVideo)) return false;
    // ① 必须属于播放器自己那一支（第三方词典/翻译工具的浮条绝不能被接管）
    if (!belongsToPlayerSubtree(ev.target)) return false;
    // ② 播放器自身的交互控件（设置菜单、画质、字幕、分享按钮、cursor:pointer 非语义按钮等）绝不接管
    if (isInteractiveControl(ev.target, activeVideo) || isPointerControl(ev.target, activeVideo)) {
      return false;
    }

    const f = frameRect(activeVideo);
    if (ev.clientX < f.x || ev.clientX > f.x + f.w) return false;
    if (ev.clientY < f.y || ev.clientY > f.y + f.h) return false;
    // ③ 底部控制栏那一条让给网站（点进度条应当按网站原本的行为走）
    if (ev.clientY > f.y + f.h - CONTROL_STRIP_PX) return false;
    return true;
  }

  /** 点击是不是落在「我们自己的东西」上（小标 / 文字块）。 */
  function isOwnUi(t) {
    if (!t || !t.closest) return false;
    return !!(t.closest('.lt-t') || t.closest('#livetext-btn'));
  }

  function hasRealSelection() {
    const sel = window.getSelection();
    return !!sel && !sel.isCollapsed && String(sel).length > 0;
  }

  const DRAG_THRESHOLD_PX = 5;
  const FALLBACK_PLAY_DELAY_MS = 300;
  let gesture = null; // 本次点击的起点 + 起手时有没有选区 + 是否从文字层起手
  let lastClickMeta = null; // 供冒泡阶段校验本次 click 对应的 capture 手势（防空拖/键盘合成误播）
  let fallbackPlayTimer = null;

  function cancelFallbackPlay() {
    if (fallbackPlayTimer !== null) {
      clearTimeout(fallbackPlayTimer);
      fallbackPlayTimer = null;
    }
  }

  function scheduleFallbackPlay(v) {
    if (!v) return;
    cancelFallbackPlay();
    fallbackPlayTimer = setTimeout(() => {
      fallbackPlayTimer = null;
      if (state === 'active' && v === activeVideo && v.isConnected && v.paused && !hasRealSelection()) {
        v.play().catch(() => {});
      }
    }, FALLBACK_PLAY_DELAY_MS);
  }

  // 双击（进出全屏 / 双击选词）立刻取消第一次单击埋下的 300ms 兜底播放，防止双击全屏后视频意外开播
  document.addEventListener(
    'dblclick',
    () => {
      cancelFallbackPlay();
    },
    true
  );

  document.addEventListener(
    'pointerdown',
    (ev) => {
      if (ev.button !== 0 || state !== 'active') return;
      if (ev.target && isOwnUi(ev.target)) return;
      if (!inOverlayZone(ev)) return;
      if (hasRealSelection()) {
        ev.stopPropagation();
      }
    },
    true
  );

  document.addEventListener(
    'mousedown',
    (ev) => {
      gesture = null;
      lastClickMeta = null;
      // 只认左键。中键/右键（B站 有自己的右键菜单）一律不碰 ——
      // 否则我们那次 stopPropagation 可能把网站的右键菜单一起挡掉。
      if (ev.button !== 0) return;
      if (ev.detail >= 2) cancelFallbackPlay();
      if (state !== 'active') return;

      // 从文字块起手拖选或单击：记下 fromLayer 但不拦 mousedown，
      // 这样全屏下拖到空白区松手时，capture click 能拦住冒泡到播放器容器的 click。
      if (ev.target && ev.target.closest && ev.target.closest('.lt-t')) {
        gesture = {
          x: ev.clientX,
          y: ev.clientY,
          hadSelection: hasRealSelection(),
          fromLayer: true,
        };
        return;
      }

      if (isOwnUi(ev.target)) return; // 小标上 = 点按钮
      if (!inOverlayZone(ev)) return;

      gesture = {
        x: ev.clientX,
        y: ev.clientY,
        hadSelection: hasRealSelection(),
        fromLayer: false,
      };

      if (gesture.hadSelection) {
        // ⚠️ 这里**只 stopPropagation，绝不 preventDefault**：
        //    preventDefault 会连带禁掉浏览器「拖选」的默认行为 ✗
        ev.stopPropagation();
      }
    },
    true
  );

  // 对监听 pointerup/mouseup 切换播放的现代播放器，第一下“取消选中”时同步阻断其抬起事件
  const stopSelectionRelease = (ev) => {
    if (state !== 'active' || !gesture || gesture.fromLayer || !gesture.hadSelection) return;
    if (isOwnUi(ev.target)) return;
    if (!inOverlayZone(ev)) return;
    ev.stopPropagation();
  };
  document.addEventListener('pointerup', stopSelectionRelease, true);
  document.addEventListener('mouseup', stopSelectionRelease, true);

  document.addEventListener(
    'click',
    (ev) => {
      const g = gesture;
      gesture = null; // 一次性消费
      lastClickMeta = null;

      if (state !== 'active') return;
      if (!g) return; // 没有对应的 mousedown（键盘触发 / 脚本合成）→ 不插手

      const moved =
        Math.abs(ev.clientX - g.x) > DRAG_THRESHOLD_PX ||
        Math.abs(ev.clientY - g.y) > DRAG_THRESHOLD_PX;

      lastClickMeta = { ev, moved, hadSelection: g.hadSelection, fromLayer: g.fromLayer };

      // 从文字层起手拖选或单击
      if (g.fromLayer) {
        if ((moved || hasRealSelection()) && !isOwnUi(ev.target) && belongsToPlayerSubtree(ev.target)) {
          ev.stopPropagation();
          return;
        }
        // 在文字块上纯单击（未拖动、起手无选区、松手无选区、非双击选词）：
        // 补齐文字块点击死区，延时 300ms 兜底恢复播放（若随后紧跟 dblclick 选词会被自动取消）
        if (
          !moved &&
          !g.hadSelection &&
          !hasRealSelection() &&
          ev.detail === 1 &&
          ev.target &&
          ev.target.closest &&
          ev.target.closest('.lt-t') &&
          isUsable(activeVideo) &&
          activeVideo.paused
        ) {
          scheduleFallbackPlay(activeVideo);
        }
        return;
      }

      if (isOwnUi(ev.target)) return;
      if (!inOverlayZone(ev)) return;

      // ① 拖选收尾：**保住新选区**，但把这一下吞掉（网站收不到 ⇒ 不会自己播起来）
      if (moved && hasRealSelection()) {
        ev.stopPropagation();
        return;
      }

      // ② 「第一下」：起手时确实有选区 ⇒ 这一下是「取消选中」
      if (g.hadSelection) {
        ev.preventDefault();
        ev.stopPropagation(); // 吞掉 ⇒ 网站收不到 ⇒ 不会自己播起来
        const sel = window.getSelection();
        if (sel) sel.removeAllRanges(); // 兜一道：确保选区真的清掉
      }
      // ③ 其余情况（起手时本来就没选区且未拖动）→ 交给下面冒泡的兜底播放
    },
    true
  );

  // ── 第二下：兜底播放。⚠️ 必须走**冒泡**，而且必须**延后一点** ──
  //
  // 为什么要冒泡：capture 阶段我们先跑 → play() → 网站的处理器再跑 → 它 toggle 一下 → 变回暂停 ✗
  //
  // 为什么还要延后 300ms（实测抓到的）：
  //   B站 这类**自研播放器**的点击处理**晚于** document 的冒泡（挂在 window 或自己的状态机上）。
  //   我们一 play()，它随后也按自己的状态 toggle 一次 ⇒ **双重动作** ⇒
  //   实测事件序列 `play@892 → playing@895 → pause@1095`：播起来 200ms 后又被按回去 ✗
  //   所以改成「先等 300ms，看网站有没有自己接走；它没接走我们才补」✓
  //   —— 会响应的网站（B站/YouTube）秒播，用户根本感受不到这 300ms；
  //      只有真不响应的（普通 <video controls>）才会等这 300ms ✓
  document.addEventListener(
    'click',
    (ev) => {
      const meta = lastClickMeta;
      lastClickMeta = null;
      if (state !== 'active') return;
      // 仅对同一次真实单点（未拖动、起手无选区、非双击）执行兜底，避免空拖或键盘合成 click 误播
      if (!meta || meta.ev !== ev || meta.moved || meta.hadSelection || meta.fromLayer) return;
      if (ev.detail !== 1) return;
      if (!inOverlayZone(ev)) return;
      if (isOwnUi(ev.target)) return; // 小标 / 文字块上不插手（文字块已在 capture 阶段独立处理）
      if (hasRealSelection()) return; // 还有选区 ⇒ 是拖选，不是"第二下"
      if (!activeVideo.paused) return; // 网站已经处理了 → 不插嘴

      scheduleFallbackPlay(activeVideo);
    },
    false
  );

  // ---------- 复制轻提示 + Esc 收起 + 快捷键触发 ----------

  document.addEventListener(
    'copy',
    () => {
      if (state !== 'active' || !layer) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !String(sel).length) return;
      if (containsDeep(layer, sel.anchorNode) || containsDeep(layer, sel.focusNode)) {
        showToast('已复制文字', { duration: 1500 });
      }
    },
    true
  );

  document.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'Escape') return;
      if (state !== 'active' || !layer) return;
      // 全屏下 Esc 留给浏览器原生退出全屏，不抢占
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      const t = ev.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;

      if (hasRealSelection()) {
        const sel = window.getSelection();
        if (
          sel &&
          (containsDeep(layer, sel.anchorNode) || containsDeep(layer, sel.focusNode))
        ) {
          sel.removeAllRanges();
          return;
        }
      }
      clearLayer();
    },
    false
  );

  function findLargestMainVideo(root = document, best = { v: null, area: 0 }) {
    const list = root.querySelectorAll('video');
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      if (!isMainVideo(v)) continue;
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > best.area) {
        best.v = v;
        best.area = area;
      }
    }
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      const sr = getShadowRoot(all[i]);
      if (sr) findLargestMainVideo(sr, best);
    }
    return best.v;
  }

  function handleShortcutToggle() {
    scan();
    const v =
      isUsable(activeVideo) && isMainVideo(activeVideo)
        ? activeVideo
        : findLargestMainVideo();
    if (!v) return false;

    // 已识别出文字层：同点击小标语义（未亮过先补亮，否则收起）
    if (state === 'active' && activeVideo === v && v.paused) {
      if (layer && layer.dataset.ltHinted !== '1') {
        layer.dataset.ltHinted = '1';
        applyHint(layer, { instant: true });
      } else {
        clearLayer();
      }
      return true;
    }

    if (state === 'busy') return true;

    const triggerNow = () => {
      cancelAutoRecognize();
      if (activeVideo !== v || !wantBtn) showBtn(v);
      runRecognize({ showHint: true });
    };

    if (!v.paused) {
      // 播放中按快捷键：由 pause 事件本身顺势触发识别，避免 pause 晚于 rAF 导致 taskToken++ 误取消
      shortcutPendingVideo = v;
      v.pause();
      setTimeout(() => {
        if (shortcutPendingVideo === v) {
          shortcutPendingVideo = null;
          if (v.paused && isUsable(v)) triggerNow();
        }
      }, 200);
    } else {
      triggerNow();
    }
    return true;
  }

  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return false;
      if (msg.type === 'toggle-livetext') {
        if (msg.iframeOnly && window === window.top) return false;
        const handled = handleShortcutToggle();
        sendResponse({ handled });
        return false;
      }
      if (msg.type === 'probe-livetext-target') {
        if (window === window.top || typeof msg.probeId !== 'string' || !msg.probeId) return false;
        scan();
        const v =
          isUsable(activeVideo) && isMainVideo(activeVideo)
            ? activeVideo
            : findLargestMainVideo();
        if (v) {
          const r = v.getBoundingClientRect();
          const area = r.width * r.height;
          if (area > 0) {
            try {
              chrome.runtime.sendMessage({
                type: 'probe-livetext-result',
                probeId: msg.probeId,
                area,
                focused: document.hasFocus(),
                isActive: state === 'active' || state === 'busy',
              });
            } catch (_) {}
          }
        }
        return false;
      }
      if (msg.type === 'frame-offset-ping-parent') {
        if (typeof msg.nonce === 'string' && msg.nonce && window !== window.top) {
          try {
            window.parent.postMessage({ __ltFrameNonce: msg.nonce }, '*');
          } catch (_) {}
        }
        sendResponse({ ok: true });
        return false;
      }
      return false;
    });
  } catch (_) {}
})();
