/* offscreen.js — 标签页录音（只在 offscreen 文档里跑，无 UI）
 *
 * 职责单一：拿到 streamId → getUserMedia(chromeMediaSource:'tab') → MediaRecorder
 *          → 每 1s 收一块 → 停止时合并 Blob → base64 回传扩展页（见 lib/recorder.js 的协议注释）。
 *
 * 为什么放 offscreen：侧栏页被切走 / 关闭时，页面里的 MediaRecorder 会被打断；offscreen
 * 文档不受侧栏可见性影响（Chrome MV3 官方推荐 USER_MEDIA 用途）。
 *
 * 硬约束（brief A）：
 *   - 每 1s 收一次 dataavailable（断电/崩溃最多丢 1s）
 *   - {type:'stop'} 或到达 maxMs → 停止、合并、回传；单条 ≤80MB，超出分片
 *   - 任何错误回 {type:'error', code, message}（中文，**不含 streamId 原文**）
 *   - 不创建 audio 元素、不播放声音（只录不放；标签页在录制期间的声音由 tabCapture 接管）
 *
 * std: STD-001 | Chrome MV3 offscreen | 录音生命周期自管，不依赖侧栏页存活
 * std: STD-162 | CWE-532 | 错误消息不含 streamId / 页面 URL / token
 */
(function () {
  const R = globalThis.RECORDER;

  /** 当前会话；null = 没在录。同一时刻只允许一个（消息里无法安全地定序两次 start） */
  let sess = null;

  function send(msg) {
    try {
      chrome.runtime.sendMessage(Object.assign({ from: 'offscreen' }, msg));
    } catch (_) { /* 扩展页已关 / 没有接收方 → 丢弃，不抛 */ }
  }

  function stopTracks(s) {
    try {
      const tracks = (s && s.stream && s.stream.getTracks && s.stream.getTracks()) || [];
      for (const t of tracks) { try { t.stop(); } catch (_) {} }
    } catch (_) {}
  }

  /** 收尾并报错：先拆会话（幂等），再回一条中文错误 */
  function fail(code, detail) {
    const s = sess;
    sess = null;
    if (s) {
      try { s.rec.onstop = null; } catch (_) {}
      try { clearTimeout(s.timer); } catch (_) {}
      try { if (s.rec.state !== 'inactive') s.rec.stop(); } catch (_) {}
      stopTracks(s);
    }
    send({ type: 'error', code: code, message: R.errorText(code, detail) });
  }

  /** Blob → base64（FileReader 在 offscreen 文档可用；data: 前缀去掉） */
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(new Error('read'));
      fr.onload = () => {
        const s = String(fr.result || '');
        const i = s.indexOf(',');
        resolve(i >= 0 ? s.slice(i + 1) : s);
      };
      fr.readAsDataURL(blob);
    });
  }

  /** 合并 + 回传：单条 done 或 N 条 chunk + done（纯逻辑在 RECORDER.planOutgoing） */
  function finalize(s) {
    const mime = s.mime || R.MIME_FALLBACK;
    const seconds = Math.max(0, Math.round((Date.now() - s.startedAt) / 1000));
    let blob = null;
    try { blob = new Blob(s.chunks, { type: mime }); } catch (_) { blob = null; }
    const bytes = blob ? blob.size : 0;
    if (!bytes) {
      send({ type: 'error', code: 'empty', message: R.errorText('empty') });
      return;
    }
    blobToBase64(blob)
      .then((base64) => {
        for (const m of R.planOutgoing({ bytes, mime, base64, seconds })) send(m);
      })
      .catch(() => send({ type: 'error', code: 'recorder-failed', message: R.errorText('recorder-failed', '读录音数据失败') }));
  }

  function stop() {
    const s = sess;
    if (!s) return { ok: true, idle: true };
    try { clearTimeout(s.timer); } catch (_) {}
    // onstop 里统一做合并与回传（不在这里 finalize，避免重复回传）
    try { if (s.rec.state !== 'inactive') s.rec.stop(); } catch (_) {}
    return { ok: true };
  }

  async function start(msg) {
    if (sess) {
      send({ type: 'error', code: 'busy', message: R.errorText('busy') });
      return { ok: false };
    }
    const streamId = String((msg && msg.streamId) || '');
    if (!streamId) {
      send({ type: 'error', code: 'capture-permission', message: R.errorText('capture-permission') });
      return { ok: false };
    }
    const maxMs = R.clampMaxMs(msg && msg.maxMs);

    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId },
        },
        video: false,
      });
    } catch (_) {
      // 不把原始错误（可能含 chromeMediaSourceId）透出去
      send({ type: 'error', code: 'capture-permission', message: R.errorText('capture-permission') });
      return { ok: false };
    }
    if (!stream) {
      send({ type: 'error', code: 'capture-permission', message: R.errorText('capture-permission') });
      return { ok: false };
    }

    let isTypeSupported = () => false;
    try {
      if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
        isTypeSupported = (m) => MediaRecorder.isTypeSupported(m);
      }
    } catch (_) { isTypeSupported = () => false; }
    const mime = R.pickMime(isTypeSupported, msg && msg.mimeType);

    // 目标码率 24kbps（RECORDER.REC_AUDIO_BPS）：10 分钟 ≈1.8MB。
    // 只对 opus 生效；构造器拒绝 audioBitsPerSecond 时退化为只传 mimeType。
    const recOpts = R.recorderOptions(mime);
    let rec = null;
    try {
      rec = Object.keys(recOpts).length ? new MediaRecorder(stream, recOpts) : new MediaRecorder(stream);
    } catch (_) {
      try {
        rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (e2) {
        try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
        send({ type: 'error', code: 'recorder-failed', message: R.errorText('recorder-failed') });
        return { ok: false };
      }
    }

    const cur = { stream, rec, chunks: [], mime, startedAt: Date.now(), timer: null };
    sess = cur;
    rec.ondataavailable = (ev) => {
      if (sess !== cur) return;
      if (ev && ev.data && ev.data.size > 0) cur.chunks.push(ev.data);
    };
    rec.onerror = () => fail('recorder-failed');
    rec.onstop = () => {
      if (sess !== cur) return;
      sess = null;
      try { clearTimeout(cur.timer); } catch (_) {}
      stopTracks(cur);
      finalize(cur);
    };
    try {
      rec.start(1000); // 每 1s 一块（brief A）
    } catch (_) {
      fail('recorder-failed');
      return { ok: false };
    }
    cur.timer = setTimeout(() => { stop(); }, maxMs); // 达上限自动停（brief A）
    send({ type: 'started', mime: mime || '', maxMs: maxMs });
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    // target 用来区分「发给 offscreen 的」与「offscreen 自己发出去的」（后者带 from:'offscreen'）
    if (msg.from === 'offscreen') return;
    if (msg.target !== 'offscreen' && !(msg.type === 'start' && msg.streamId)) return;
    if (msg.type === 'start') { start(msg); return; }
    if (msg.type === 'stop') { stop(); }
  });
})();
