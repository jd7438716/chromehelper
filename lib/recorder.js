/* lib/recorder.js — 标签页录音的协议与纯函数（classic script，offscreen / 侧栏 / 测试共用）
 *
 * 为什么需要它：YouTube 走 MSE（<video src> 是 blob:），CDN 直链被限窗（实测只放行开头约
 * 1.2 MiB）；抖音 SSR 已无 play_addr。唯一与「站点 / 出口」无关的取音频方式是
 * 录标签页正在播放的声音（Chrome 原生 tabCapture + MediaRecorder，跑在 offscreen 文档里）。
 *
 * 本文件只放**纯函数**：没有 chrome.*、没有 MediaRecorder、没有 DOM。
 *   - mime 选择、maxMs 夹取、base64 分片规划、错误码→中文
 * 真实录音在 offscreen.js，编排在 sidepanel.js（宿主注入 recordTab）+ lib/host-chrome.js。
 *
 * 消息协议（offscreen → 扩展页，chrome.runtime.sendMessage，恒带 from:'offscreen'）：
 *   { from:'offscreen', type:'chunk', seq, total, mime, data }       分片（base64 字符串）
 *   { from:'offscreen', type:'done', bytes, mime, base64, seconds }  单条回传（≤80MB）
 *   { from:'offscreen', type:'done', bytes, mime, chunks, seconds }  分片回传（>80MB，无 base64）
 *   { from:'offscreen', type:'error', code, message }                任何失败（中文，不含 streamId）
 * 扩展页 → offscreen（恒带 target:'offscreen'）：
 *   { target:'offscreen', type:'start', streamId, mimeType, maxMs }
 *   { target:'offscreen', type:'stop' }
 *
 * std: STD-001 | Chrome MV3 offscreen 文档 | 录音只在 offscreen（侧栏页被切走不影响录制）
 * std: STD-005 | OWASP ASVS 4.0.3 V12 | 单条消息有上限，超出必须分片，禁止一次性塞进 runtime 消息
 */
(function (g) {
  const MIME_PREFERRED = 'audio/webm;codecs=opus';
  const MIME_FALLBACK = 'audio/webm';
  /* 目标码率：24kbps opus。实测每分钟约 180KB（10 分钟 ≈ 1.8MB），
   * 远低于 /v1/upload 在「带鉴权 + 大 body + 慢链路」时失败的区间。
   * 只对 opus 生效：其它容器的 audioBitsPerSecond 支持不一致，退回只传 mimeType。
   * std: STD-158 | RFC 9110（2022）| 传输体积是可控预算，不靠服务端超时兜底
   */
  const REC_AUDIO_BPS = 24000;
  const DEFAULT_MAX_MS = 60 * 1000;
  const MIN_MAX_MS = 1000;
  // 900s：**旧 offscreen/tabCapture 路径**的硬顶（现默认走页面内 captureStream，夹取在 DOM 侧 DOUYIN.clampRecordSeconds: 1–18000）
  const MAX_MAX_MS = 15 * 60 * 1000;
  // 单条 runtime 消息的载荷上限：80MB（字符数口径 = base64 字符串长度），超出分片
  const SINGLE_MAX_CHARS = 80 * 1024 * 1024;
  const CHUNK_CHARS = 1024 * 1024; // 1M 字符/片（约 0.75MB 原始字节）
  const RATE_MIN = 1;
  const RATE_MAX = 2;
  // 后端 /v1/upload 的硬上限（与 lib/video.js#UPLOAD_MAX_BYTES 同口径：60 MiB）
  const UPLOAD_MAX_BYTES = 60 * 1024 * 1024;

  const trim = (v) => String(v == null ? '' : v).trim();

  function intOrNull(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.floor(n) : null;
  }

  /**
   * 选 mime：优先 audio/webm;codecs=opus，不支持退 audio/webm。
   * isSupported 由调用方注入（浏览器里是 MediaRecorder.isTypeSupported，测试里是假函数）。
   * 都不支持 → ''（MediaRecorder 不传 mimeType，用浏览器默认）。
   */
  function pickMime(isSupported, preferred) {
    const probe = typeof isSupported === 'function' ? isSupported : () => false;
    const want = trim(preferred);
    const order = want ? [want, MIME_PREFERRED, MIME_FALLBACK] : [MIME_PREFERRED, MIME_FALLBACK];
    for (const m of order) {
      try {
        if (probe(m)) return m;
      } catch (_) { /* 探测抛错 = 不支持，继续下一个 */ }
    }
    return '';
  }

  /**
   * MediaRecorder 选项：opus 时带目标码率，其余只带 mimeType（没有 mime 就空对象）。
   * 两处复用同一口径（offscreen 直接调用；page-fns 注入函数必须自包含，内联同样的判断）。
   * std: STD-009 | SemVer 2.0.0 | 只追加，既不传也不改 mime 选择
   */
  function recorderOptions(mime) {
    const m = trim(mime);
    if (!m) return {};
    if (m.toLowerCase().indexOf('opus') >= 0) return { mimeType: m, audioBitsPerSecond: REC_AUDIO_BPS };
    return { mimeType: m };
  }

  /** maxMs 夹取：非有限 / ≤0 → 60s；其余夹到 [1s, 15min] 并取整 */
  function clampMaxMs(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_MS;
    return Math.max(MIN_MAX_MS, Math.min(MAX_MAX_MS, Math.round(n)));
  }

  /** 播放倍速夹取：非有限 → 1；其余夹到 [1, 2]（>2 会让音高失真、ASR 变差） */
  function clampRate(rate) {
    const n = Number(rate);
    if (!Number.isFinite(n) || n <= 0) return RATE_MIN;
    return Math.max(RATE_MIN, Math.min(RATE_MAX, n));
  }

  /** 秒数夹取：非有限/≤0 → null（表示「按视频时长算，最长 900s」） */
  function clampSeconds(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.max(1, Math.min(Math.round(MAX_MAX_MS / 1000), Math.round(n)));
  }

  /**
   * 是否超过 /v1/upload 的 60 MiB 上限。
   * 只认有限数字：null / NaN / '' / 负数一律 false（不把「还不知道」判成超限）。
   * std: STD-158 | RFC 9110（2022）| 超限必须停下并如实报，不得静默截断当成功
   */
  function overLimit(bytes) {
    const n = Number(bytes);
    return Number.isFinite(n) && n > UPLOAD_MAX_BYTES;
  }

  /**
   * 结束载荷 → 消息列表。
   * 单条载荷 ≤80MB 字符 → 一条 done（带 base64）；超出 → N 条 chunk + 一条 done（带 chunks 计数）。
   * 不变量：所有 chunk 的 data 顺序拼接后长度 === base64.length（测试盯这条）。
   */
  function planOutgoing(p, limits) {
    const o = p || {};
    const lim = limits && typeof limits === 'object' ? limits : {};
    const singleMax = Number.isFinite(Number(lim.singleMaxChars)) && Number(lim.singleMaxChars) > 0
      ? Number(lim.singleMaxChars)
      : SINGLE_MAX_CHARS;
    const chunkChars = Number.isFinite(Number(lim.chunkChars)) && Number(lim.chunkChars) > 0
      ? Math.floor(Number(lim.chunkChars))
      : CHUNK_CHARS;
    const bytes = intOrNull(o.bytes) || 0;
    const mime = trim(o.mime);
    const base64 = String(o.base64 == null ? '' : o.base64);
    const seconds = intOrNull(o.seconds);
    const tail = Number.isFinite(seconds) && seconds >= 0 ? { seconds } : {};
    if (base64.length <= singleMax) {
      return [{ type: 'done', bytes, mime, base64, ...tail }];
    }
    const parts = [];
    for (let i = 0; i < base64.length; i += chunkChars) parts.push(base64.slice(i, i + chunkChars));
    const msgs = parts.map((data, i) => ({ type: 'chunk', seq: i, total: parts.length, mime, data }));
    msgs.push({ type: 'done', bytes, mime, chunks: parts.length, ...tail });
    return msgs;
  }

  /** 分片回传的拼接结果（不做解码，只按顺序拼字符串），sidepanel 与测试共用同一口径 */
  function joinChunks(parts) {
    return (Array.isArray(parts) ? parts : []).map((s) => String(s == null ? '' : s)).join('');
  }

  /**
   * 错误码 → 中文（全链路单源）。
   * 为什么这里也有 upload-too-large：页面内录音在完成时可能自己就超限（还没进上传流程）；
   * 宿主优先用 VIDEO.errorText（生产必加载），VIDEO 缺失（纯单测沙箱）时退到这里，文案逐字一致。
   * std: STD-191 | 项目既有约定（中文单源）| 录音中文只在这里维护一份，宿主只按码转发
   * std: STD-162 | CWE-532 | 文案不含 streamId / 页面 URL / token；detail 压空白截断 120 字
   * std: STD-189 | RFC 2119/8174 | 失败 MUST 可归因到真实原因并给可执行「下一步：」；MUST NOT 用万能话术冒充
   */
  function errorText(code, detail) {
    const c = trim(code).toLowerCase();
    const d = String(detail == null ? '' : detail).replace(/\s+/g, ' ').trim().slice(0, 120);
    const tail = d ? '（' + d + '）' : '';
    switch (c) {
      case 'capture-permission':
        return '拿不到这个标签页的声音：需要先在这个标签页上使用过一次扩展（点一下工具栏图标打开侧栏），或浏览器不允许对后台标签页录音。点完再试一次。' + tail;
      case 'no-video':
        return '页面里没有 <video> 元素：先在浏览器里打开视频页并让它开始播放，再录。' + tail;
      case 'no-duration':
        return '视频还没加载好（拿不到时长）：等页面播放起来、进度条出现后再试。' + tail;
      case 'no-tab':
        return '找不到要录的标签页：它可能已被关闭或跳走了。' + tail;
      case 'unsupported':
        return '当前浏览器不支持标签页录音：需要 Chrome 116+（tabCapture + offscreen 文档）。' + tail;
      case 'silent':
        return '没录到声音：这个标签页可能被静音了，或视频本身没有音轨。检查标签页音量后再试。' + tail;
      /* 五个新码：每个都必须指向真因对应的「下一步」，不得用一句万能话术覆盖多种原因。
       * std: STD-004 | RFC 2119/8174 | 失败 MUST 可归因并给可执行下一步；MUST NOT 用空音频冒充成功
       * std: STD-086 | 项目既有约定（中文单源）| 录音文案只在本文件写一份，宿主只做码转发
       */
      case 'autoplay-blocked':
        return '浏览器拒绝了自动播放（play() 被拒）：下一步：先在这个页面点一下播放，确认画面在动，再重新录音。' + tail;
      case 'not-playing':
        return '没确认到视频在播放（play() 没被拒，但进度一直不动，可能还在缓冲、卡住，或选错了 <video>）：下一步：等画面动起来再录；页面有多个 <video> 时确认选的是正在播的那个。' + tail;
      /* 页面不可见与 seek 未就位：前者是「录了也没有音轨」，后者会让时间戳与内容错位，
       * 都必须趁早失败，不能等录满再归因成 0 字节。 */
      case 'page-hidden':
        return '这个标签页在后台（document.hidden），浏览器和页面会停音频，录音结果不可信。下一步：把标签页切到前台并保持不动；批量录音请改用后端（Playwright）方案，不要靠多标签同时录。' + tail;
      case 'record-seek-failed':
        return '录音起点没就位（seek 没成功，或起点附近还没缓冲）。这次不录，避免把错误位置的内容当成目标片段。下一步：等页面缓冲好再试，或改用整段录音。' + tail;
      case 'record-unconfirmed':
        return '没录到声音：开录前没确认到视频在播（播放进度没有走）。下一步：先在页面上点播放、确认进度在走，再重新录音。' + tail;
      case 'record-not-buffered':
        return '没录到声音：从头录时视频开头还没缓冲好。下一步：等进度能走起来，或先手动把进度拨回开头、缓冲几秒再录。' + tail;
      case 'record-page-gone':
        return '没录到声音：录音过程中这个页面被关闭或跳走了，录音器没能继续收到数据。下一步：回到该作品页、确认它正在播放后再录一次。' + tail;
      case 'empty':
        return '没录到声音：已经确认在播、开头也缓冲好了，录音器收到的仍是 0 字节。下一步：检查标签页与播放器的音量/音轨，仍为空就改用直链或字幕。' + tail;
      case 'recorder-failed':
        return '录音启动失败：浏览器拒绝了这个标签页的录音请求。' + tail;
      case 'toolong':
        return '录音时间到上限了：视频更长时只能截取前一段，或用字幕 / 代理。' + tail;
      case 'upload-too-large':
        return '音频过大（>60MB），请改用字幕或代理' + tail;
      case 'busy':
        return '已经有一次录音在进行中：等它结束（或先停止）再录新的。' + tail;
      default:
        return '标签页录音失败（未知原因）。' + tail;
    }
  }

  g.RECORDER = {
    MIME_PREFERRED,
    MIME_FALLBACK,
    REC_AUDIO_BPS,
    DEFAULT_MAX_MS,
    MIN_MAX_MS,
    MAX_MAX_MS,
    SINGLE_MAX_CHARS,
    CHUNK_CHARS,
    RATE_MIN,
    RATE_MAX,
    UPLOAD_MAX_BYTES,
    pickMime,
    recorderOptions,
    clampMaxMs,
    clampRate,
    clampSeconds,
    overLimit,
    planOutgoing,
    joinChunks,
    errorText,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
