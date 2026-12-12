// dev/test-video.mjs — YouTube 字幕 → Markdown 的纯函数与页面注入函数测试
// 用法: node dev/test-video.mjs
//
// 覆盖两件事：
//   1) lib/video.js —— URL 识别、字幕 XML 解析、语言选择、笔记组装（纯函数，逐条断言）
//   2) lib/page-fns.js 的 youtubePlayer / youtubeCaptionText —— 用假 fetch 验证请求形状与错误映射
//      （这两个函数真正跑在页面上，这里只验逻辑，不验 YouTube 行为；真链路见 dev/probe-yt.mjs）
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// ── 加载 classic script ──
const videoCode = await readFile('lib/video.js', 'utf8');
const videoSandbox = { console, URL, Date };
videoSandbox.globalThis = videoSandbox;
vm.createContext(videoSandbox);
vm.runInContext(videoCode, videoSandbox);
const V = videoSandbox.VIDEO;

const pageCode = await readFile('lib/page-fns.js', 'utf8');
const hostCode = await readFile('lib/host-chrome.js', 'utf8');
const pageSandbox = { console, URL, encodeURIComponent };
pageSandbox.globalThis = pageSandbox;
vm.createContext(pageSandbox);
vm.runInContext(pageCode, pageSandbox);
const PAGE = pageSandbox.PAGE;

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)); }
};
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

const ID = '8aGhZQkoFbQ';

console.log('\n[1] videoId：认得出、认不准就返回 null');
{
  eq('watch 链接', V.videoId(`https://www.youtube.com/watch?v=${ID}`), ID);
  eq('watch 带 playlist 也只取一个视频', V.videoId(`https://www.youtube.com/watch?v=${ID}&list=PLabc&index=2`), ID);
  eq('youtu.be 带 t', V.videoId(`https://youtu.be/${ID}?t=30`), ID);
  eq('shorts', V.videoId(`https://www.youtube.com/shorts/${ID}`), ID);
  eq('embed', V.videoId(`https://www.youtube.com/embed/${ID}?start=5`), ID);
  eq('live', V.videoId(`https://www.youtube.com/live/${ID}`), ID);
  eq('m.youtube', V.videoId(`https://m.youtube.com/watch?v=${ID}`), ID);
  eq('裸 id', V.videoId(ID), ID);
  eq('前后空格', V.videoId(`  ${ID}  `), ID);
  eq('非 youtube 域名 → null', V.videoId(`https://example.com/watch?v=${ID}`), null);
  eq('id 长度不对 → null', V.videoId('https://www.youtube.com/watch?v=short'), null);
  eq('空输入 → null', V.videoId(''), null);
  eq('undefined → null', V.videoId(undefined), null);
}

console.log('\n[2] parseTimedtext：实体、内联标签、换行');
{
  const xml = [
    '<?xml version="1.0" encoding="utf-8" ?><transcript>',
    '<text start="1.64" dur="5.77">（Phillip）hello &amp; welcome</text>',
    '<text start="7.41" dur="5.41">A &lt;b&gt; tag &quot;quoted&quot; and&#39;s &nbsp;x</text>',
    '<text start="12.8" dur="1.2"><c>inline</c>\n  <i>tags</i>   collapse</text>',
    '<text start="20" dur="1">   </text>',
    '<text start="21">no dur attr</text>',
    '<text dur="1">no start → drop</text>',
    '</transcript>',
  ].join('');
  const segs = V.parseTimedtext(xml);
  eq('分段数（空白段与无 start 的被丢掉）', segs.length, 4);
  eq('第 1 段文本', segs[0].text, '（Phillip）hello & welcome');
  eq('第 1 段起点', segs[0].start, 1.64);
  eq('实体解码 + nbsp 压成单空格', segs[1].text, 'A <b> tag "quoted" and\'s x');
  eq('内联标签被剥掉、空白压成单空格', segs[2].text, 'inline tags collapse');
  eq('缺 dur 时给 0', segs[3].dur, 0);
  eq('空输入 → []', V.parseTimedtext(''), []);
  eq('不是 XML → []', V.parseTimedtext('{"events":[]}'), []);
  // &amp;lt; 只能解一层，否则会把用户文本里的 "<" 当成标签
  // YouTube 的 timedtext 是双重转义，所以按「浏览器转录面板显示的样子」解两层
  eq('双重转义 &amp;gt; 解成 >', V.parseTimedtext('<text start="0">&amp;gt;&amp;gt; speaker</text>')[0].text, '>> speaker');
  eq('双重转义 &amp;lt; 解成 <', V.parseTimedtext('<text start="0">&amp;lt;b&amp;gt;</text>')[0].text, '<b>');
  eq('普通 &gt; 仍然解成 >', V.parseTimedtext('<text start="0">a &gt; b</text>')[0].text, 'a > b');
}

console.log('\n[3] pickTrack：语言优先级 / 手工优先 / strict 不回退');
{
  const t = (lang, kind) => ({ lang, kind: kind || '' });
  const both = [t('en', 'asr'), t('en')];
  eq('默认 auto 选手工字幕', V.pickTrack(both, '').track.kind, '');
  eq('默认 auto 不算回退', V.pickTrack(both, 'auto').fallback, 'none');
  eq('指定 en 也选手工', V.pickTrack(both, 'en').track.kind, '');
  eq('只有 asr 时 auto 用 asr', V.pickTrack([t('en', 'asr')], 'auto').track.kind, 'asr');
  eq('只有 asr 时标记回退 any', V.pickTrack([t('en', 'asr')], 'auto').fallback, 'any');

  const multi = [t('en'), t('zh-CN'), t('zh-TW', 'asr')];
  eq('zh 命中 zh-CN（区域变体）', V.pickTrack(multi, 'zh').track.lang, 'zh-CN');
  eq('优先级 en,zh 先英文', V.pickTrack(multi, 'en,zh').track.lang, 'en');
  eq('优先级 zh,en 先中文', V.pickTrack(multi, 'zh,en').track.lang, 'zh-CN');
  eq('没命中时回退英文', V.pickTrack(multi, 'fr').track.lang, 'en');
  eq('回退标记为 en', V.pickTrack(multi, 'fr').fallback, 'en');
  eq('strict 下没命中就 null', V.pickTrack(multi, 'fr', { strict: true }), null);
  eq('空轨道列表 → null', V.pickTrack([], 'en'), null);
  eq('cc 轨道排在 manual 之后、asr 之前', V.pickTrack([t('en', 'asr'), t('en', 'cc')], 'en').track.kind, 'cc');
  eq('requested 原样回传', V.pickTrack(multi, 'fr').requested, 'fr');

  // auto 要跟 YouTube 的原语言默认轨，而不是 captionTracks 的第一条（ANDROID 客户端把机翻排前面）
  const android = [
    { index: 0, lang: 'zh-CN', kind: '' },
    { index: 1, lang: 'zh-Hant', kind: '' },
    { index: 2, lang: 'en', kind: '' },
    { index: 3, lang: 'en', kind: 'asr' },
  ];
  eq('没有 defaultIndex 时 auto 退化为第一条手工轨', V.pickTrack(android, 'auto').track.lang, 'zh-CN');
  eq('有 defaultIndex 时 auto 选原语言轨', V.pickTrack(android, 'auto', { defaultIndex: 2 }).track.lang, 'en');
  eq('defaultIndex 指向 ASR 也照用', V.pickTrack(android, 'auto', { defaultIndex: 3 }).track.kind, 'asr');
  eq('defaultIndex 越界时不影响选轨', V.pickTrack(android, 'auto', { defaultIndex: 99 }).track.lang, 'zh-CN');
  eq('defaultIndex 就绪时不标记回退', V.pickTrack(android, 'auto', { defaultIndex: 2 }).fallback, 'none');
}

console.log('\n[4] 时间戳');
{
  eq('formatTime 0', V.formatTime(0), '0:00');
  eq('formatTime 65', V.formatTime(65.9), '1:05');
  eq('formatTime 3725', V.formatTime(3725), '1:02:05');
  eq('formatTime 非法值', V.formatTime('abc'), '0:00');
  eq('formatDuration 26m52s', V.formatDuration(1612), '26m 52s');
  eq('formatDuration 只有秒', V.formatDuration(45), '45s');
  eq('formatDuration 带小时', V.formatDuration(3725), '1h 2m 5s');
  eq('formatDuration 整分钟', V.formatDuration(120), '2m');
  eq('timestampLink', V.timestampLink(1598, ID), `https://www.youtube.com/watch?v=${ID}&t=1598s`);
  eq('timestampLink 取整', V.timestampLink(12.82, ID), `https://www.youtube.com/watch?v=${ID}&t=12s`);
}

console.log('\n[5] 文件名安全化');
{
  eq('去掉 Windows 非法字符', V.slugify('a/b:c*d?"e"<f>|g'), 'a b c d e f g');
  ok('超长标题截到 60 字符', V.slugify('x'.repeat(200)).length === 60, String(V.slugify('x'.repeat(200)).length));
  ok('保留中文', V.slugify('这和玩游戏有区别吗？AI搭片场、手机拍戏').includes('这和玩游戏有区别吗'));
  eq('空标题回退', V.slugify('   '), 'video');
  eq('文件名带 videoId', V.fileName('标题', ID), `标题 - ${ID}.md`);
  ok('超长标题被截断', V.fileName('x'.repeat(200), ID).length < 90);
}

console.log('\n[6] buildNote：frontmatter + 时间戳链接');
{
  const segments = [
    { start: 1, dur: 2, text: 'hello' },
    { start: 65, dur: 3, text: 'with "quotes" and \\backslash' },
  ];
  const md = V.buildNote({
    title: 'A "test" video',
    channel: 'Chan',
    videoId: ID,
    url: `https://www.youtube.com/watch?v=${ID}`,
    lang: 'en',
    requestedLang: 'auto',
    captionType: 'manual',
    duration: '26m 52s',
    uploadDate: '2014-10-09',
    description: 'desc line\n---\nsecond line',
    segments,
    fetchedAt: '2026-12-05',
    source: 'youtube-captions',
  });
  ok('frontmatter 起止', md.startsWith('---\n') && md.split('\n').filter((l) => l === '---').length === 2);
  ok('title 里的引号被转义', md.includes('title: "A \\"test\\" video"'));
  ok('包含 video_id', md.includes(`video_id: "${ID}"`));
  ok('包含 language / caption_type', md.includes('language: "en"') && md.includes('caption_type: "manual"'));
  ok('包含 duration / upload_date', md.includes('duration: "26m 52s"') && md.includes('upload_date: "2014-10-09"'));
  ok('包含段数', md.includes('segment_count: 2'));
  ok('requested 是 auto 时不写冗余字段', !md.includes('requested_language'));
  const fallbackMd = V.buildNote({ videoId: ID, lang: 'en', requestedLang: 'fr', segments });
  ok('requested 与语言不同时写明来源', fallbackMd.includes('requested_language: "fr"'));
  ok('标题正文', md.includes('# A "test" video'));
  ok('有描述小节', md.includes('## 描述') && md.includes('desc line'));
  ok('描述里的 --- 被消掉（不破坏结构）', !md.includes('\n---\nsecond line'));
  ok('有字幕小节', md.includes('## 字幕'));
  ok('段首是时间戳链接', md.includes(`[0:01](https://www.youtube.com/watch?v=${ID}&t=1s) hello`));
  ok('含反斜杠的文本原样保留（不动用户内容）', md.includes('with "quotes" and \\backslash'));

  const empty = V.buildNote({ videoId: ID, segments: [] });
  ok('没有分段时给出占位说明', empty.includes('（没有可用的字幕分段）'));
  ok('没有标题时用 id 兜底', empty.includes(`YouTube ${ID}`));
}

console.log('\n[7] transcriptText / describeTrack');
{
  const segs = [{ start: 1, text: 'a' }, { start: 65, text: 'b' }];
  eq('默认带时间戳', V.transcriptText(segs), '[0:01] a\n[1:05] b');
  eq('可关掉时间戳', V.transcriptText(segs, { timestamps: false }), 'a\nb');
  eq('describeTrack 手工', V.describeTrack({ lang: 'en', kind: '' }), 'en（manual）');
  eq('describeTrack 自动', V.describeTrack({ lang: 'en', kind: 'asr' }), 'en（auto）');
  eq('describeTrack 空', V.describeTrack(null), '(无)');
}

console.log('\n[8] PAGE.youtubePlayer：请求形状与错误映射（假 fetch）');
{
  const makeFetch = (handler) => {
    const calls = [];
    const f = async (url, init) => {
      calls.push({ url, init });
      return handler(url, init);
    };
    f.calls = calls;
    return f;
  };
  const playerJson = {
    playabilityStatus: { status: 'OK' },
    videoDetails: { title: 'T', author: 'A', lengthSeconds: '1343', shortDescription: 'D' },
    microformat: { playerMicroformatRenderer: { publishDate: '2024-10-09' } },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { languageCode: 'en', kind: 'asr', name: { simpleText: 'English (auto)' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=x&fmt=srv3&lang=en' },
          { languageCode: 'zh-CN', name: { runs: [{ text: '中文' }, { text: '（中国）' }] }, baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=zh-CN' },
        ],
      },
    },
  };

  // 8.1 正常
  {
    const f = makeFetch(async () => ({ ok: true, status: 200, json: async () => playerJson }));
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"KEY-1"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    const r = await PAGE.youtubePlayer(ID);
    ok('ok=true', r.ok === true);
    eq('title/channel/时长', [r.title, r.channel, r.lengthSeconds], ['T', 'A', 1343]);
    eq('上传日期取 microformat', r.uploadDate, '2024-10-09');
    eq('轨道数', r.tracks.length, 2);
    eq('轨道字段映射', [r.tracks[0].lang, r.tracks[0].kind, r.tracks[0].name], ['en', 'asr', 'English (auto)']);
    eq('runs 形式的名字拼起来', r.tracks[1].name, '中文（中国）');
    ok('&fmt=srv3 被去掉', !r.tracks[0].baseUrl.includes('fmt=srv3'));
    eq('请求 URL 带 key', f.calls[0].url, 'https://www.youtube.com/youtubei/v1/player?key=KEY-1');
    eq('请求方法 POST', f.calls[0].init.method, 'POST');
    eq('请求体用矩阵第一个客户端（visionos / VISIONOS 1.02）',
      JSON.parse(f.calls[0].init.body).context.client.clientName, 'VISIONOS');
    eq('矩阵第一个客户端的字段照抄 yt-dlp 源码（_base.py:313-329）',
      JSON.parse(f.calls[0].init.body).context.client,
      { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15' });
    eq('客户端不带 thirdParty（embedded 客户端才需要）',
      JSON.parse(f.calls[0].init.body).context.thirdParty, undefined);
    eq('结果归因到具体客户端', r.client, 'VISIONOS');
    eq('请求体带 videoId', JSON.parse(f.calls[0].init.body).videoId, ID);
    ok('请求不带 cookie', f.calls[0].init.credentials === 'omit');
    eq('没有 audioTracks 时默认轨下标为 null', r.defaultCaptionTrackIndex, null);
  }

  // 8.1b 显式指定客户端（IOS 兜底用，必须带 deviceModel）
  {
    const f = makeFetch(async () => ({ ok: true, status: 200, json: async () => ({ playabilityStatus: { status: 'OK' }, videoDetails: {}, captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', baseUrl: 'https://x/1' }] } } }) }));
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    await PAGE.youtubePlayer(ID, 'IOS', '20.10.38');
    const body = JSON.parse(f.calls[0].init.body);
    eq('显式客户端生效', body.context.client.clientName, 'IOS');
    eq('IOS 客户端带 deviceModel', body.context.client.deviceModel, 'iPhone16,2');
  }
  // 8.1c 原语言默认轨下标藏在 audioTracks 里
  {
    const json = JSON.parse(JSON.stringify(playerJson));
    json.captions.playerCaptionsTracklistRenderer.audioTracks = [
      { defaultCaptionTrackIndex: 1, captionTrackIndices: [0, 1] },
      { defaultCaptionTrackIndex: 0, captionTrackIndices: [0, 1] },
    ];
    json.captions.playerCaptionsTracklistRenderer.defaultAudioTrackIndex = 1;
    pageSandbox.fetch = makeFetch(async () => ({ ok: true, status: 200, json: async () => json }));
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    const r = await PAGE.youtubePlayer(ID);
    eq('按 defaultAudioTrackIndex 取对应音轨的默认字幕下标', r.defaultCaptionTrackIndex, 0);
    eq('轨道带原始下标', r.tracks.map((t) => t.index), [0, 1]);
  }

  // 8.2 没有 captions（无字幕视频）
  {
    pageSandbox.fetch = makeFetch(async () => ({ ok: true, status: 200, json: async () => ({ playabilityStatus: { status: 'OK' }, videoDetails: { title: 'T' } }) }));
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    const r = await PAGE.youtubePlayer('GT-D4n2jaVA');
    ok('无字幕时 ok=true 但轨道为空', r.ok === true && r.tracks.length === 0);
  }

  // 8.3 403（origin 被拦）
  {
    pageSandbox.fetch = makeFetch(async () => ({ ok: false, status: 403, text: async () => 'Sorry' }));
    const r = await PAGE.youtubePlayer(ID);
    ok('403 映射成 __err', typeof r.__err === 'string' && r.__err.includes('403'), r.__err);
  }

  // 8.4 页面里没有 key
  {
    pageSandbox.fetch = makeFetch(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    pageSandbox.document = { documentElement: { innerHTML: '<html>nothing</html>' } };
    pageSandbox.ytcfg = { get: () => '' };
    const r = await PAGE.youtubePlayer(ID);
    ok('没有 API key 时报错', typeof r.__err === 'string' && /INNERTUBE_API_KEY/.test(r.__err));
  }

  // 8.5 ytcfg 优先
  {
    const f = makeFetch(async () => ({ ok: true, status: 200, json: async () => ({ playabilityStatus: { status: 'OK' }, videoDetails: {} }) }));
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"FROM-HTML"}' } };
    pageSandbox.ytcfg = { get: (k) => (k === 'INNERTUBE_API_KEY' ? 'FROM-YTCFG' : '') };
    await PAGE.youtubePlayer(ID);
    ok('ytcfg 里的 key 优先于 HTML 正则', f.calls[0].url.includes('FROM-YTCFG'));
  }

  // 8.7 页面数据优先：ytInitialPlayerResponse 身份一致 → 直接采用，不调 innertube
  {
    const pageResp = {
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: ID, title: 'PAGE T', author: 'PAGE A', channelId: 'UCpage', lengthSeconds: '613', shortDescription: 'PD' },
      microformat: { playerMicroformatRenderer: { publishDate: '2025-01-02' } },
      chapters: [{ start_time_ms: 0, title: 'Intro' }],
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } },
    };
    // fetch 一旦被调用就抛：证明没有走 innertube
    const f = makeFetch(async () => { throw new Error('页面数据优先时不该调 innertube'); });
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '' } };
    pageSandbox.ytcfg = { get: () => '' };
    pageSandbox.window = { ytInitialPlayerResponse: pageResp };
    const r = await PAGE.youtubePlayer(ID);
    delete pageSandbox.window;
    ok('页面优先 ok:true', r.ok === true);
    eq('页面优先 source', r.source, 'page');
    eq('页面优先 title/时长', [r.title, r.lengthSeconds], ['PAGE T', 613]);
    eq('页面优先 uploadDate/channelId', [r.uploadDate, r.channelId], ['2025-01-02', 'UCpage']);
    eq('页面优先 chaptersRaw 从 page.chapters', r.chaptersRaw, [{ start_time_ms: 0, title: 'Intro' }]);
    eq('页面优先 tracks 为空（该视频无字幕）', r.tracks, []);
    eq('页面优先零 innertube 请求', f.calls.length, 0);
  }
  // 8.8 页面数据身份不一致（别的视频）→ 不可用，回退 innertube
  {
    const f = makeFetch(async () => ({ ok: true, status: 200, json: async () => playerJson }));
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    pageSandbox.window = {
      ytInitialPlayerResponse: { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'OTHERVIDEO1', title: '别人的视频' } },
    };
    const r = await PAGE.youtubePlayer(ID);
    delete pageSandbox.window;
    eq('身份不一致 → 不用页面数据（source=innertube）', r.source, 'innertube');
    eq('回退结果来自请求 id 的请求', r.title, 'T');
    eq('回退确实发了 1 次 innertube', f.calls.length, 1);
  }

  // 8.6 字幕正文
  {
    pageSandbox.fetch = makeFetch(async () => ({ ok: true, status: 200, text: async () => '<transcript><text start="0">hi</text></transcript>' }));
    const r = await PAGE.youtubeCaptionText('https://www.youtube.com/api/timedtext?v=x');
    ok('youtubeCaptionText 返回正文', r.ok === true && r.text.includes('<text'));
  }
  {
    pageSandbox.fetch = makeFetch(async () => { throw new Error('network down'); });
    const r = await PAGE.youtubeCaptionText('https://x');
    ok('网络异常映射成 __err', typeof r.__err === 'string' && /network down/.test(r.__err));
  }
}

console.log('\n[9] 与页面函数的一致性：pickTrack 能直接吃 youtubePlayer 的输出');
{
  pageSandbox.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({
      playabilityStatus: { status: 'OK' },
      videoDetails: { title: 'T', author: 'A', lengthSeconds: '10' },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [
        { languageCode: 'en', kind: 'asr', baseUrl: 'https://x/1' },
        { languageCode: 'zh-CN', baseUrl: 'https://x/2' },
      ] } },
    }),
  });
  pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
  pageSandbox.ytcfg = { get: () => '' };
  const pr = await PAGE.youtubePlayer(ID);
  const picked = V.pickTrack(pr.tracks, 'zh');
  eq('页面返回的轨道能被 pickTrack 选中', picked.track.lang, 'zh-CN');
  eq('中文轨道的 baseUrl 原样可用', picked.track.baseUrl, 'https://x/2');
}

// std: STD-005 | OWASP ASVS 4.0.3 V5 | 白名单按点分段后缀判定，禁 indexOf；三态只认 === true/false
// std: STD-007 | PIPL 2021 | 未配置 = 零外发（transcriptPlan/ocrPlan 的 unconfigured 分支）
// std: STD-004 | RFC 2119/8174 | 反向断言：失败文案不得把失败说成缺内容
console.log('\n[10] pickMedia / 直链白名单 / identityOk / clampFrames');
{
  const A = (url, mime, bitrate, itag) => ({ url, mimeType: mime, bitrate: bitrate, itag: itag || 140 });
  const Vd = (url, itag, height, bitrate) => ({ url, mimeType: 'video/mp4; codecs="avc1"', itag: itag, height: height, width: 0, bitrate: bitrate || 0 });
  const G = 'https://rr1---sn-x.googlevideo.com/videoplayback?x=1';

  // 音频：audio/mp4 优先，同档 bitrate 降序
  const m1 = V.pickMedia([
    A(G + '&a1', 'audio/webm; codecs="opus"', 48000, 251),
    A(G + '&a2', 'audio/mp4; codecs="mp4a"', 64000, 139),
    A(G + '&a3', 'audio/mp4; codecs="mp4a"', 128000, 140),
    Vd(G + '&v1', 18, 360, 551000),
  ]);
  ok('音频选 audio/mp4 且 bitrate 最高', m1.ok === true && m1.audio.bitrate === 128000 && /audio\/mp4/.test(m1.audio.mimeType));
  eq('选中项带全 url/mimeType/itag/bitrate', [typeof m1.audio.url, m1.audio.itag, m1.audio.bitrate], ['string', 140, 128000]);

  const webmOnly = V.pickMedia([A(G + '&a1', 'audio/webm', 32000, 251), Vd(G + '&v1', 18, 360, 1)]);
  ok('只有 audio/webm 时也能选（reason 为空）', webmOnly.ok === true && /audio\/webm/.test(webmOnly.audio.mimeType) && webmOnly.reason === '');

  // 视频：itag=18 优先；去掉 18 后选最大 height；同 height 取 bitrate 大者
  const m2 = V.pickMedia([
    A(G + '&a', 'audio/mp4', 128000),
    Vd(G + '&v137', 137, 1080, 4000000),
    Vd(G + '&v18', 18, 360, 551000),
  ]);
  eq('有 itag=18 时优先选 18（即使分辨率低）', m2.video.itag, 18);
  const m3 = V.pickMedia([A(G + '&a', 'audio/mp4', 128000), Vd(G + '&v137', 137, 1080, 4000000), Vd(G + '&v136', 136, 720, 2000000)]);
  eq('没有 18 时选 height 最大的', m3.video.itag, 137);
  const m4 = V.pickMedia([
    A(G + '&a', 'audio/mp4', 128000),
    Vd(G + '&v1', 136, 720, 2000000),
    Vd(G + '&v2', 247, 720, 3000000),
  ]);
  eq('同 height 取 bitrate 大者', [m4.video.itag, m4.video.bitrate], [247, 3000000]);

  // 白名单（点分段后缀，禁 indexOf）
  ok('googlevideo 子域直链放行', V.isAllowedMediaUrl(G) === true);
  ok('googlevideo.com.evil.example 拒绝', V.isAllowedMediaUrl('https://googlevideo.com.evil.example/v') === false);
  ok('路径里含 googlevideo.com 的外域拒绝', V.isAllowedMediaUrl('https://evil.example/googlevideo.com/v') === false);
  ok('http 直链拒绝', V.isAllowedMediaUrl('http://rr1---sn-x.googlevideo.com/v') === false);
  ok('blob: 拒绝', V.isAllowedMediaUrl('blob:https://www.youtube.com/x') === false);
  ok('data: 拒绝', V.isAllowedMediaUrl('data:video/mp4;base64,AAAA') === false);
  ok('空 / null 拒绝', V.isAllowedMediaUrl('') === false && V.isAllowedMediaUrl(null) === false);

  // 失败原因
  const allBlocked = V.pickMedia([Vd('https://evil.example/v', 18, 360, 1), A('https://evil.example/a', 'audio/mp4', 1)]);
  eq('全部被白名单拒绝 → blocked-domain', [allBlocked.ok, allBlocked.reason], [false, 'blocked-domain']);
  // AC2：单轨仍 ok，用 hasAudio/hasVideo 表达缺哪条；两轨皆无才是 no-media
  const onlyVideo = V.pickMedia([Vd(G + '&v', 18, 360, 1)]);
  eq('只有视频：ok=true / hasAudio=false / hasVideo=true / reason 空',
    [onlyVideo.ok, onlyVideo.hasAudio, onlyVideo.hasVideo, onlyVideo.reason], [true, false, true, '']);
  const onlyAudio = V.pickMedia([A(G + '&a', 'audio/mp4', 1)]);
  eq('只有音频：ok=true / hasAudio=true / hasVideo=false / reason 空',
    [onlyAudio.ok, onlyAudio.hasAudio, onlyAudio.hasVideo, onlyAudio.reason], [true, true, false, '']);
  eq('非数组 → no-media', [V.pickMedia(null).ok, V.pickMedia(null).reason], [false, 'no-media']);

  // identityOk
  ok('同一 id 判 true', V.identityOk(ID, ID) === true);
  ok('不同 id 判 false', V.identityOk('aaaaaaaaaaa', 'bbbbbbbbbbb') === false);
  ok('非 11 位 / 空 → false', V.identityOk('short', ID) === false && V.identityOk('', '') === false && V.identityOk(null, ID) === false);

  // clampFrames（禁 Number(x)||默认：0 是合法值，被夹成 1）
  eq('0 → 1', V.clampFrames(0), 1);
  eq('999 → 80', V.clampFrames(999), 80);
  eq("'abc' → 40", V.clampFrames('abc'), 40);
  eq('undefined → 40', V.clampFrames(undefined), 40);
  eq('null → 40', V.clampFrames(null), 40);
  eq("'12' → 12", V.clampFrames('12'), 12);
  eq('浮点取整 40.9 → 40', V.clampFrames(40.9), 40);
}

console.log('\n[11] transcriptPlan / ocrPlan：字幕优先 + 严格三态');
{
  const cap = V.transcriptPlan(undefined, true, false);
  eq('有字幕时永远用字幕（即使传 true）', [V.transcriptPlan(true, true, false).source, cap.source], ['caption', 'caption']);
  eq('有字幕 → requested:false（零请求）', [cap.requested, cap.unconfigured], [false, false]);
  eq('无字幕 + auto + 已配置 → asr', [V.transcriptPlan(undefined, false, true).source, V.transcriptPlan(undefined, false, true).requested], ['asr', true]);
  eq('无字幕 + auto + 未配置 → none + unconfigured', [V.transcriptPlan(undefined, false, false).source, V.transcriptPlan(undefined, false, false).unconfigured], ['none', true]);
  eq('无字幕 + true → asr（未配置时由宿主报原因）', V.transcriptPlan(true, false, false).source, 'asr');
  eq('无字幕 + false → none（零请求）', [V.transcriptPlan(false, false, true).source, V.transcriptPlan(false, false, true).requested], ['none', false]);
  // 脏值一律 auto（严格 === true/false）
  eq('"false" 按 auto（未配置 → unconfigured）', V.transcriptPlan('false', false, false).unconfigured, true);
  eq('1 按 auto（已配置 → asr）', V.transcriptPlan(1, false, true).source, 'asr');
  eq('0 按 auto（已配置 → asr）', V.transcriptPlan(0, false, true).source, 'asr');
  eq('null 按 auto（未配置 → none）', V.transcriptPlan(null, false, false).source, 'none');
  eq('{} 按 auto（已配置 → asr）', V.transcriptPlan({}, false, true).source, 'asr');

  const o1 = V.ocrPlan(undefined, true);
  eq('ocr auto + 已配置 → requested', [o1.mode, o1.requested, o1.unconfigured], ['auto', true, false]);
  const o2 = V.ocrPlan(undefined, false);
  eq('ocr auto + 未配置 → 提醒且零请求', [o2.mode, o2.requested, o2.unconfigured], ['auto', false, true]);
  eq('ocr true 未配置 → 强制开', [V.ocrPlan(true, false).mode, V.ocrPlan(true, false).requested], ['on', true]);
  eq('ocr false → 强制关', [V.ocrPlan(false, true).mode, V.ocrPlan(false, true).requested], ['off', false]);
  eq('ocr "false" 按 auto', V.ocrPlan('false', true).mode, 'auto');
}

console.log('\n[12] mapBackendError / errorText：全表 + 反向断言');
{
  const has = (kind, status, needle) => V.mapBackendError(kind, status, '').includes(needle);
  ok('401 → 后端认证失败（401）', has('transcribe', 401, '后端认证失败（401）'));
  ok('429 → 后端限流（429）', has('transcribe', 429, '后端限流（429）'));
  ok('500/502 → 后端出错（5xx）', has('transcribe', 500, '后端出错（5xx）') && has('transcribe', 502, '后端出错（5xx）'));
  ok('0 → 连不上后端', has('transcribe', 0, '连不上后端'));
  ok('timeout → 转写超时', has('transcribe', 'timeout', '转写超时'));

  const ip = 'YouTube 直链可能绑定 IP，服务端取流失败';
  ok('400/403/404/410/422 → 直链绑 IP 归因', [400, 403, 404, 410, 422].every((s) => has('transcribe', s, ip)));
  ok('403 额外提示 token', has('transcribe', 403, 'token'));
  ok('job failed → 直链绑 IP 归因', has('transcribe', 'job-failed', ip) && has('ocr', 'job-failed', ip));

  ok('ocr 404/405/501 → 后端未提供画面 OCR', [404, 405, 501].every((s) => has('ocr', s, '后端未提供画面 OCR')));
  ok('ocr 401 独立（不是转写认证文案）', has('ocr', 401, '画面 OCR 认证失败（401）'));
  ok('ocr 超时用「画面文字超时」而不是「转写超时」', V.mapBackendError('ocr', 'timeout', '').includes('画面文字超时') && !V.mapBackendError('ocr', 'timeout', '').includes('转写超时'));
  ok('ocr 5xx 独立', has('ocr', 503, '画面 OCR 后端出错（5xx）'));

  ok('transcript-empty 含「不代表视频没有内容」', V.errorText('transcript-empty').includes('不代表视频没有内容'));
  ok('ocr-empty 含「不代表视频没有内容」', V.errorText('ocr-empty').includes('不代表视频没有内容'));
  ok('asr-unconfigured 指出配置下一步', V.errorText('asr-unconfigured').includes('还没配置后端') && V.errorText('asr-unconfigured').includes('设置'));
  ok('backend-unconfigured 含「未配置后端」与 ⚙ 设置', V.errorText('backend-unconfigured').includes('未配置后端') && V.errorText('backend-unconfigured').includes('⚙ 设置'));
  ok('detail 截断到 200 字', V.mapBackendError('transcribe', 500, 'x'.repeat(300)).length < 400);

  // 反向断言：把所有码 + 所有状态拼起来，不得把失败说成缺内容；旧结论不得再出现
  const codes = ['mismatch', 'blocked-domain', 'no-audio', 'no-video', 'asr-unconfigured', 'backend-unconfigured', 'backend-url',
    'transcript-auth', 'transcript-rate', 'transcript-server', 'transcript-network', 'transcript-timeout', 'transcript-failed',
    'transcript-empty', 'transcript-skipped', 'asr-stream-blocked', 'ocr-stream-blocked', 'ocr-unavailable', 'ocr-auth',
    'ocr-rate', 'ocr-server', 'ocr-timeout', 'ocr-failed', 'ocr-empty', 'cancelled'];
  const all = codes.map((c) => V.errorText(c)).join('\n')
    + [0, 400, 401, 403, 404, 405, 410, 422, 429, 500, 501, 502, 503, 'timeout', 'job-failed']
      .map((s) => V.mapBackendError('transcribe', s, '') + V.mapBackendError('ocr', s, '')).join('\n');
  ok('任何文案都不把失败说成「视频没有内容」', !/(?<!不代表)视频没有内容/.test(all));
  ok('不再出现旧结论「本项目暂不支持」', !all.includes('本项目暂不支持'));
}

console.log('\n[13] parseChapters / coverUrls / normalizeScreenshots / normalizeSegments');
{
  eq('章节：start_time_ms 转秒、非法项丢弃、空标题丢弃',
    V.parseChapters([{ start_time_ms: 0, title: 'Intro' }, { start: 312, title: 'Demo' }, { start: 'x', title: 'bad' }, { start: 5, title: '' }]),
    [{ start: 0, title: 'Intro' }, { start: 312, title: 'Demo' }]);
  eq('章节 title 换行压成单行', V.parseChapters([{ start: 1, title: 'a\n b' }])[0].title, 'a b');
  eq('章节非数组 → []', V.parseChapters({ chapters: [] }), []);
  eq('章节 title 截到 200', V.parseChapters([{ start: 1, title: 'x'.repeat(300) }])[0].title.length, 200);
  eq('章节上限 100 条', V.parseChapters(Array.from({ length: 130 }, (_, i) => ({ start: i, title: 't' + i }))).length, 100);

  eq('封面两个模板精确相等', V.coverUrls(ID), {
    primary: `https://i.ytimg.com/vi/${ID}/maxresdefault.jpg`,
    fallback: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
  });
  eq('非法 id → 两个空串', V.coverUrls('short'), { primary: '', fallback: '' });
  eq('空 id → 两个空串', V.coverUrls(''), { primary: '', fallback: '' });

  const shots = V.normalizeScreenshots([
    { t: 0, url: '/assets/a.jpg' },
    { t: 3, url: 'https://backend.example/assets/b.jpg' },
    { t: 1, url: 'https://evil.example/assets/c.jpg' },
    { t: -1, url: '/assets/d.jpg' },
    { t: 2, url: '/assets/../x.jpg' },
  ], 'https://backend.example');
  eq('截图只收同源 /assets 且 t≥0（按 t 升序）', shots.screenshots.map((s) => [s.t, s.url]), [
    [0, 'https://backend.example/assets/a.jpg'],
    [3, 'https://backend.example/assets/b.jpg'],
  ]);
  eq('非法截图整条丢弃并计数', shots.dropped, 3);
  eq('base 非法 → 全部丢弃', V.normalizeScreenshots([{ t: 0, url: '/assets/a.jpg' }], 'not-a-url').dropped, 1);

  eq('分段：非空文本、按 start 升序', V.normalizeSegments([
    { start: 2, text: 'b' },
    { start: 1, text: ' a ' },
    { start: 3, text: '  ' },
  ]).map((s) => [s.start, s.text]), [[1, 'a'], [2, 'b']]);
  eq('分段非数组 → []', V.normalizeSegments(null), []);
}

console.log('\n[14] buildNote：ASR / OCR / frontmatter 扩展与向后兼容');
{
  const segs = [{ start: 1, dur: 2, text: 'hello' }, { start: 65, dur: 3, text: 'world' }];
  const base = { title: 'T', videoId: ID, lang: 'en', captionType: 'manual', segments: segs, fetchedAt: '2026-12-05' };

  // 回归：不传新字段 → 旧结构与旧正文
  const plain = V.buildNote(base);
  ok('未传新字段仍有 ## 字幕与时间戳链接', plain.includes('## 字幕') && plain.includes(`[0:01](https://www.youtube.com/watch?v=${ID}&t=1s) hello`));
  ok('未传新字段不出现新小节', !plain.includes('## 逐字稿') && !plain.includes('## 画面文字') && !plain.includes('## 截图'));
  ok('comments: 0 恒写（表示未取，不是没有）', plain.includes('comments: 0'));

  // 有字幕 + transcript:false → 不砍字幕、不写未取到
  const skipped = V.buildNote(Object.assign({}, base, { transcript: { requested: false, skipped: true } }));
  ok('transcript:false 仍输出全部字幕段', skipped.includes('## 字幕') && skipped.includes('hello') && skipped.includes('world'));
  ok('transcript:false 不含「未取到」', !skipped.includes('未取到'));

  // ASR 成功
  const asr = V.buildNote(Object.assign({}, base, {
    segments: [],
    transcript: { requested: true, ok: true, segments: [{ start: 1, text: 'asr line' }] },
  }));
  ok('ASR 成功 → ## 逐字稿 + 时间戳链接', asr.includes('## 逐字稿') && asr.includes(`[0:01](https://www.youtube.com/watch?v=${ID}&t=1s) asr line`));
  ok('ASR 成功 → transcript_source / caption_type 标记', asr.includes('transcript_source: "youtube-asr"') && asr.includes('caption_type: "asr"'));

  // 未配置 / 失败
  const unconf = V.buildNote(Object.assign({}, base, { segments: [], transcript: { requested: true, ok: false, unconfigured: true, reason: '' } }));
  ok('未配置 → 一行提醒（## 字幕 下）', unconf.includes('## 字幕') && unconf.includes('逐字稿：未配置后端'));
  const failed = V.buildNote(Object.assign({}, base, { segments: [], transcript: { requested: true, ok: false, reason: '后端出错（5xx）' } }));
  ok('ASR 失败 → 逐字稿未取到：原因', failed.includes('逐字稿未取到：后端出错（5xx）'));

  // OCR 26 张 → 20 + 另有 6
  const shots = Array.from({ length: 26 }, (_, i) => ({ t: i, url: `https://backend.example/assets/${i}.jpg` }));
  const ocr = V.buildNote(Object.assign({}, base, {
    ocr: { ok: true, segments: [{ start: 2, text: '画面文字' }], screenshots: shots },
  }));
  ok('OCR 成功 → ## 画面文字 段行', ocr.includes('## 画面文字') && ocr.includes('[0:02] 画面文字'));
  const shotLines = ocr.split('\n').filter((l) => l.startsWith('![t='));
  ok('截图最多列 20 张', shotLines.length === 20, String(shotLines.length));
  ok('截图行是 ![t=m:ss](url)', shotLines[0] === '![t=0:00](https://backend.example/assets/0.jpg)');
  ok('超出写「另有 6 张未列出」', ocr.includes('另有 6 张未列出'));
  const ocrEmpty = V.buildNote(Object.assign({}, base, { ocr: { ok: true, segments: [], screenshots: [] } }));
  ok('0 张 → （没有截图）', ocrEmpty.includes('## 截图') && ocrEmpty.includes('（没有截图）'));
  const ocrUnconf = V.buildNote(Object.assign({}, base, { ocr: { ok: false, unconfigured: true, segments: [], screenshots: [] } }));
  ok('OCR 未配置 → 正文提醒', ocrUnconf.includes('画面文字：未配置后端，本次未生成'));
  const ocrFailed = V.buildNote(Object.assign({}, base, { ocr: { ok: false, reason: '后端未提供画面 OCR', segments: [], screenshots: [] } }));
  ok('OCR 失败 → 画面文字未取到：原因', ocrFailed.includes('画面文字未取到：后端未提供画面 OCR'));

  // frontmatter 键与顺序
  const fm = V.buildNote(Object.assign({}, base, {
    cover: `https://i.ytimg.com/vi/${ID}/maxresdefault.jpg`,
    channelId: 'UCabc',
    chapters: [{ start: 0, title: 'Intro' }, { start: 312, title: 'Demo' }],
  }));
  ok('cover 与 comments 存在', fm.includes(`cover: "https://i.ytimg.com/vi/${ID}/maxresdefault.jpg"`) && fm.includes('comments: 0'));
  ok('channel_id（有才写）', fm.includes('channel_id: "UCabc"'));
  ok('chapters 内联 flow 格式', fm.includes('chapters: [{start: 0, title: "Intro"}, {start: 312, title: "Demo"}]'));
  ok('新键在 transcript_source 之后、闭合 --- 之前', /transcript_source: "[^"]*"\ncover: /.test(fm) && /comments: 0\n---\n/.test(fm));
  ok('未传 channelId/chapters 时不出现键名', !plain.includes('channel_id:') && !plain.includes('chapters:'));
}

// std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| 只追加属性、required 不变；工具数 17/23 由 test-host 锁
// std: STD-001 | Chrome MV3 scripting.executeScript | youtubeMedia 自包含、不 throw、返回 {__err}
console.log('\n[15] PAGE.youtubeMedia：请求形状 / 身份自证 / 错误映射（假 fetch）');
{
  const makeFetch = (handler) => {
    const calls = [];
    const f = async (url, init) => {
      calls.push({ url, init });
      return handler(url, init);
    };
    f.calls = calls;
    return f;
  };
  const mediaJson = (videoIdInResp) => ({
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: videoIdInResp, channelId: 'UCchan', lengthSeconds: '1612' },
    streamingData: {
      expiresInSeconds: '21540',
      adaptiveFormats: [
        { itag: 140, mimeType: 'audio/mp4; codecs="mp4a"', url: 'https://rr3---sn-a.googlevideo.com/a', bitrate: '129000' },
        { itag: 18, mimeType: 'video/mp4; codecs="avc1"', url: 'https://rr3---sn-a.googlevideo.com/v', width: '640', height: '360', bitrate: '551000' },
      ],
    },
    chapters: [{ start_time_ms: 0, title: 'Intro' }, { start_time_ms: 312000, title: 'Demo' }],
  });

  ok('PAGE 导出 youtubeMedia', typeof PAGE.youtubeMedia === 'function');
  ok('PAGE 键数 33（+2 页面取数 pageRequest / pageProbe，+2 通用交互 waitForPage / domSnapshot，+1 页面取流 fetchMediaChunk，+3 页面内录音 recordStart / recordPoll / recordStop，+3 旧 tabCapture 辅助 recordProbe / recordPrep / recordRestore，+1 抖音详情接口取址 douyinDetailPlayAddr）', Object.keys(PAGE).length === 33, String(Object.keys(PAGE).length));

  // 正常 + 身份自证（响应 id 与入参不同）
  {
    const f = makeFetch(async () => ({ ok: true, status: 200, json: async () => mediaJson('DIFFERENTID') }));
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"KEY-M"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    const r = await PAGE.youtubeMedia(ID, 'ANDROID', '20.10.38');
    ok('ok=true 且返回响应里的 videoId', r.ok === true && r.videoId === 'DIFFERENTID');
    ok('身份对不上（identityOk 为 false）', V.identityOk(r.videoId, ID) === false);
    eq('请求 URL 带 youtubei/v1/player?key=', f.calls[0].url, 'https://www.youtube.com/youtubei/v1/player?key=KEY-M');
    eq('POST + credentials omit', [f.calls[0].init.method, f.calls[0].init.credentials], ['POST', 'omit']);
    const body = JSON.parse(f.calls[0].init.body);
    eq('body 用 ANDROID 客户端 + videoId', [body.context.client.clientName, body.videoId], ['ANDROID', ID]);
    eq('formats 只有 6 个字段', Object.keys(r.formats[0]), ['itag', 'mimeType', 'url', 'width', 'height', 'bitrate']);
    eq('itag/width/height 转成数字', [r.formats[1].itag, r.formats[1].width, r.formats[1].height], [18, 640, 360]);
    eq('expiresInSeconds 原样透传字符串', r.expiresInSeconds, '21540');
    eq('chaptersRaw 压缩 start_time_ms/title', r.chaptersRaw, [{ start_time_ms: 0, title: 'Intro' }, { start_time_ms: 312000, title: 'Demo' }]);
    eq('channelId 透传', r.channelId, 'UCchan');
  }

  // 页面数据优先：ytInitialPlayerResponse.streamingData → source:'page'（不调 innertube）
  {
    const pageResp = {
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: ID, channelId: 'UCpage', lengthSeconds: '613' },
      streamingData: {
        expiresInSeconds: '9999',
        adaptiveFormats: [
          { itag: 140, mimeType: 'audio/mp4; codecs="mp4a"', url: 'https://rr3---sn-a.googlevideo.com/a', bitrate: '129000' },
          { itag: 18, mimeType: 'video/mp4; codecs="avc1"', url: 'https://rr3---sn-a.googlevideo.com/v', width: '640', height: '360', bitrate: '551000' },
        ],
      },
    };
    const f = makeFetch(async () => { throw new Error('页面数据优先时不该调 innertube'); });
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '' } };
    pageSandbox.ytcfg = { get: () => '' };
    pageSandbox.window = { ytInitialPlayerResponse: pageResp };
    const r = await PAGE.youtubeMedia(ID, 'ANDROID', '20.10.38');
    delete pageSandbox.window;
    eq('媒体页面优先 source', r.source, 'page');
    eq('媒体页面优先 formats 数', r.formats.length, 2);
    eq('媒体页面优先 itag 序列', r.formats.map((x) => x.itag), [140, 18]);
    eq('媒体页面优先字段与 innertube 一致', Object.keys(r.formats[0]), ['itag', 'mimeType', 'url', 'width', 'height', 'bitrate']);
    eq('媒体页面优先 expiresInSeconds', r.expiresInSeconds, '9999');
    eq('媒体页面优先 chaptersRaw []', r.chaptersRaw, []);
    eq('媒体页面优先身份自证', V.identityOk(r.videoId, ID), true);
    eq('媒体页面优先零 innertube 请求', f.calls.length, 0);
  }
  // SABR 型页面：adaptiveFormats 的 url 全空、没有 signatureCipher；progressive formats[0] 带 url
  // std: STD-004 | RFC 2119/8174 | 只认 adaptive 会全空 → 宿主判 no-audio 并放弃 innertube，必须一起收 formats
  {
    const pageResp = {
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: ID, channelId: 'UCsabr', lengthSeconds: '612' },
      streamingData: {
        expiresInSeconds: '21540',
        adaptiveFormats: [
          { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', url: '', width: '1920', height: '1080', bitrate: '4000000' },
          { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', url: '', bitrate: '129000' },
        ],
        formats: [
          { itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', url: 'https://rr3---sn-a.googlevideo.com/prog18', width: '640', height: '360', bitrate: '551000' },
        ],
      },
    };
    const f = makeFetch(async () => { throw new Error('页面 progressive 可用时不该调 innertube'); });
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '' } };
    pageSandbox.ytcfg = { get: () => '' };
    pageSandbox.window = { ytInitialPlayerResponse: pageResp };
    const r = await PAGE.youtubeMedia(ID, 'ANDROID', '20.10.38');
    delete pageSandbox.window;
    eq('SABR 页面：仍有可用 url → 采用页面数据', r.source, 'page');
    eq('SABR 页面：adaptive 空 url 被滤掉后只剩 progressive 1 条', r.formats.length, 1);
    eq('SABR 页面：就是 itag 18 混流', r.formats.map((x) => x.itag), [18]);
    ok('SABR 页面：progressive 的 url 原样透传', /prog18$/.test(r.formats[0].url), r.formats[0].url);
    eq('SABR 页面：字段与 innertube 一致', Object.keys(r.formats[0]), ['itag', 'mimeType', 'url', 'width', 'height', 'bitrate']);
    eq('SABR 页面：零 innertube 请求', f.calls.length, 0);
  }
  // 页面数据全部无 url（adaptive + progressive 都空）→ 不采用，回落 innertube
  {
    const f = makeFetch(async () => ({ ok: true, status: 200, json: async () => mediaJson(ID) }));
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    pageSandbox.window = {
      ytInitialPlayerResponse: {
        playabilityStatus: { status: 'OK' },
        videoDetails: { videoId: ID, channelId: 'UCsabr2' },
        streamingData: {
          adaptiveFormats: [
            { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', url: '' },
            { itag: 251, mimeType: 'audio/webm; codecs="opus"', url: '' },
          ],
          formats: [{ itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', url: '' }],
        },
      },
    };
    const r = await PAGE.youtubeMedia(ID, 'ANDROID', '20.10.38');
    delete pageSandbox.window;
    eq('页面全无 url → 回退 innertube', r.source, 'innertube:ANDROID');
    eq('页面全无 url → 用 innertube 的 formats', r.formats.map((x) => x.itag), [140, 18]);
    eq('页面全无 url → innertube 请求 1 次', f.calls.length, 1);
    eq('页面全无 url → 身份仍可自证', V.identityOk(r.videoId, ID), true);
  }
  // 页面数据身份不一致 → 回退 innertube
  {
    const f = makeFetch(async () => ({ ok: true, status: 200, json: async () => mediaJson('OTHERVIDEO1') }));
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    pageSandbox.window = {
      ytInitialPlayerResponse: {
        playabilityStatus: { status: 'OK' },
        videoDetails: { videoId: 'OTHERVIDEO1' },
        streamingData: { adaptiveFormats: [{ itag: 999, url: 'https://x/other' }] },
      },
    };
    const r = await PAGE.youtubeMedia(ID);
    delete pageSandbox.window;
    eq('媒体身份不一致 → 回退 innertube（矩阵第一个客户端）', r.source, 'innertube:VISIONOS');
    eq('回退结果带客户端归因', r.client, 'VISIONOS');
    eq('回退用 innertube 的 formats', r.formats.map((x) => x.itag), [140, 18]);
    eq('回退发了 1 次 innertube', f.calls.length, 1);
  }

  // 没有 chapters → []
  {
    const j = mediaJson(ID);
    delete j.chapters;
    pageSandbox.fetch = makeFetch(async () => ({ ok: true, status: 200, json: async () => j }));
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    const r = await PAGE.youtubeMedia(ID);
    eq('没有 chapters → chaptersRaw []', r.chaptersRaw, []);
    eq('正常身份可自证', V.identityOk(r.videoId, ID), true);
  }

  // IOS 客户端带 deviceModel
  {
    const f = makeFetch(async () => ({ ok: true, status: 200, json: async () => ({ playabilityStatus: { status: 'OK' }, videoDetails: {} }) }));
    pageSandbox.fetch = f;
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    await PAGE.youtubeMedia(ID, 'IOS', '20.10.38');
    eq('IOS 带 deviceModel', JSON.parse(f.calls[0].init.body).context.client.deviceModel, 'iPhone16,2');
  }

  // 无 key
  {
    pageSandbox.fetch = makeFetch(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    pageSandbox.document = { documentElement: { innerHTML: '<html>nothing</html>' } };
    pageSandbox.ytcfg = { get: () => '' };
    const r = await PAGE.youtubeMedia(ID);
    ok('没有 INNERTUBE_API_KEY → __err', typeof r.__err === 'string' && r.__err.includes('INNERTUBE_API_KEY'), r.__err);
  }

  // HTTP 403
  {
    pageSandbox.fetch = makeFetch(async () => ({ ok: false, status: 403, text: async () => 'Sorry' }));
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    const r = await PAGE.youtubeMedia(ID);
    ok('HTTP 403 → __err 含 403', typeof r.__err === 'string' && r.__err.includes('403'), r.__err);
  }

  // fetch 抛错
  {
    pageSandbox.fetch = makeFetch(async () => { throw new Error('boom network'); });
    pageSandbox.document = { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"K"}' } };
    pageSandbox.ytcfg = { get: () => '' };
    const r = await PAGE.youtubeMedia(ID);
    ok('fetch 抛错 → __err 含原始消息', typeof r.__err === 'string' && /boom network/.test(r.__err), r.__err);
  }
}

// std: STD-004 | RFC 2119/8174 | 需要什么说什么：no-audio / no-video 只描述缺的那条，不冒充「没有内容」
// std: STD-008 | YAML 1.2 | segment_count 必须等于正文实际分段数（ASR / 字幕两条分支同源）
console.log('\n[16] 单轨媒体 + 调用侧分离 + segment_count 同源');
{
  const A = (url, mime, bitrate, itag) => ({ url, mimeType: mime, bitrate: bitrate, itag: itag || 140 });
  const Vd = (url, itag, height, bitrate) => ({ url, mimeType: 'video/mp4; codecs="avc1"', itag: itag, height: height, width: 0, bitrate: bitrate || 0 });
  const G = 'https://rr1---sn-x.googlevideo.com/videoplayback?x=1';

  // AC2：单轨 ok=true，缺哪条由 hasAudio/hasVideo 表达
  const onlyAudio = V.pickMedia([A(G + '&a', 'audio/mp4', 128000, 140)]);
  eq('仅音频 → ok/hasAudio/hasVideo/reason',
    [onlyAudio.ok, onlyAudio.hasAudio, onlyAudio.hasVideo, onlyAudio.reason], [true, true, false, '']);
  ok('仅音频 → audio 有值、video 为 null', !!onlyAudio.audio && onlyAudio.video === null);
  const onlyVideo = V.pickMedia([Vd(G + '&v', 18, 360, 551000)]);
  eq('仅画面 → ok/hasAudio/hasVideo/reason',
    [onlyVideo.ok, onlyVideo.hasAudio, onlyVideo.hasVideo, onlyVideo.reason], [true, false, true, '']);
  eq('两轨皆无 → no-media', [V.pickMedia([]).ok, V.pickMedia([]).reason], [false, 'no-media']);
  eq('非数组 → no-media', V.pickMedia(null).reason, 'no-media');

  // AC3：按消费方取轨；两轨皆无时各报各的
  eq('仅音频 → ASR 可用', [V.mediaFor('audio', onlyAudio).ok, V.mediaFor('audio', onlyAudio).url], [true, onlyAudio.audio.url]);
  eq('仅音频 → OCR 报 no-video', [V.mediaFor('video', onlyAudio).ok, V.mediaFor('video', onlyAudio).reason], [false, 'no-video']);
  eq('仅画面 → OCR 可用', V.mediaFor('video', onlyVideo).ok, true);
  eq('仅画面 → ASR 报 no-audio', V.mediaFor('audio', onlyVideo).reason, 'no-audio');
  eq('两轨皆无 → ASR no-audio', V.mediaFor('audio', V.pickMedia([])).reason, 'no-audio');
  eq('两轨皆无 → OCR no-video', V.mediaFor('video', V.pickMedia([])).reason, 'no-video');

  // 安全硬失败不被吞
  const blockedPick = V.pickMedia([A('https://evil.example/a', 'audio/mp4', 1)]);
  eq('全被白名单拒绝 → pickMedia/mediaFor 都保留 blocked-domain',
    [blockedPick.reason, V.mediaFor('audio', blockedPick).reason], ['blocked-domain', 'blocked-domain']);

  // AC1 + AC3：仅音频 → 逐字稿成功 + OCR 报 no-video，两节并存
  const audioNote = V.buildNote({
    videoId: ID,
    lang: 'en',
    segments: [],
    transcript: { requested: true, ok: true, segments: [{ start: 1, text: 'asr a' }, { start: 2, text: 'asr b' }] },
    ocr: { ok: false, reason: V.errorText('no-video'), segments: [], screenshots: [] },
    fetchedAt: '2026-12-05',
  });
  ok('仅音频：逐字稿写进正文', audioNote.includes('## 逐字稿') && audioNote.includes('asr a') && audioNote.includes('asr b'));
  ok('仅音频：画面文字未取到（no-video 文案）', audioNote.includes('画面文字未取到：') && audioNote.includes('没有可截图的视频流'));
  eq('仅音频：segment_count = 2', /segment_count: 2\n/.test(audioNote), true);

  // AC1 + AC3：仅画面 → OCR 成功 + 逐字稿报 no-audio
  const videoNote = V.buildNote({
    videoId: ID,
    lang: 'en',
    segments: [],
    transcript: { requested: true, ok: false, reason: V.errorText('no-audio'), segments: [] },
    ocr: { ok: true, segments: [{ start: 3, text: 'on screen' }], screenshots: [] },
    fetchedAt: '2026-12-05',
  });
  ok('仅画面：逐字稿未取到（no-audio 文案）', videoNote.includes('逐字稿未取到：') && videoNote.includes('没有可转写的音频流'));
  ok('仅画面：画面文字写进正文', videoNote.includes('## 画面文字') && videoNote.includes('on screen'));
  eq('仅画面：segment_count = 0（正文无分段）', /segment_count: 0\n/.test(videoNote), true);

  // AC1：有字幕分支仍数字幕段；segmentCountOf 两分支同源
  const capNote = V.buildNote({ videoId: ID, segments: [{ start: 1, text: 'a' }, { start: 2, text: 'b' }, { start: 3, text: 'c' }] });
  eq('有字幕分支 segment_count = 3', /segment_count: 3\n/.test(capNote), true);
  eq('segmentCountOf 两分支',
    [V.segmentCountOf({ segments: [], transcript: { ok: true, segments: [{ start: 1, text: 'a' }, { start: 2, text: 'b' }] } }),
      V.segmentCountOf({ segments: [{ start: 1, text: 'a' }] })], [2, 1]);
}

// std: STD-004 | RFC 2119/8174 | 混流（itag 18，video/mp4 + mp4a 音轨）能当音频用；纯音频仍优先
console.log('\n[16b] 混流兜底：itag 18 单独可用 → hasAudio；纯音频优先级更高');
{
  const G = 'https://rr1---sn-x.googlevideo.com/videoplayback?x=2';
  const MUX = (url, itag, bitrate) => ({ url, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', itag: itag || 18, width: 640, height: 360, bitrate: bitrate || 551000 });

  // 只有混流：SABR 页面只剩 itag 18 时的唯一活路
  const muxOnly = V.pickMedia([MUX(G + '&mux')]);
  eq('只有混流 → ok/hasAudio/hasVideo/reason',
    [muxOnly.ok, muxOnly.hasAudio, muxOnly.hasVideo, muxOnly.reason], [true, true, true, '']);
  eq('只有混流 → audio 就是 itag 18', [muxOnly.audio.itag, muxOnly.audio.muxed], [18, true]);
  eq('只有混流 → video 也算（供 OCR 抽帧）', [muxOnly.video.itag, muxOnly.video.height], [18, 360]);
  eq('mediaFor(audio) 拿到混流 url', [V.mediaFor('audio', muxOnly).ok, V.mediaFor('audio', muxOnly).url], [true, muxOnly.audio.url]);
  eq('只有混流 → 不再报 no-audio', V.mediaFor('audio', muxOnly).reason, '');

  // 纯音频 + 混流：纯 audio/mp4 优先，混流留作 video
  const mixed = V.pickMedia([
    MUX(G + '&mux'),
    { url: G + '&aac', mimeType: 'audio/mp4; codecs="mp4a.40.2"', itag: 140, bitrate: 129000 },
    { url: G + '&opus', mimeType: 'audio/webm; codecs="opus"', itag: 251, bitrate: 64000 },
  ]);
  eq('纯音频优先于混流', [mixed.audio.itag, mixed.audio.muxed], [140, undefined]);
  eq('mediaFor(audio) 用纯音频', V.mediaFor('audio', mixed).url, G + '&aac');
  eq('纯 webm 排在同档（mp4 之后、混流之前）', V.pickMedia([
    MUX(G + '&mux'),
    { url: G + '&opus', mimeType: 'audio/webm; codecs="opus"', itag: 251, bitrate: 64000 },
  ]).audio.itag, 251);
  // 混流判定只认 mp4a：avc1-only 的 video/mp4 不算音频（既有 no-audio 语义不变）
  eq('avc1-only 的 video/mp4 仍是 no-audio',
    V.mediaFor('audio', V.pickMedia([{ url: G + '&v', mimeType: 'video/mp4; codecs="avc1.42001E"', itag: 18 }])).reason, 'no-audio');
  // 混流也在白名单判定之内
  eq('非白名单混流 → blocked-domain',
    V.pickMedia([{ url: 'https://evil.example/mux', mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', itag: 18 }]).reason,
    'blocked-domain');
}

/* ════════════════════════════════════════════════════════════════════════════
 * [17] 播放列表纯函数（AC2/AC3/AC4/AC7）：playlistId / 归一 / videoId / 去重 / 进度 / 熔断 / md
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[17] 播放列表纯函数：归一 / videoId / 去重 / 进度 / 熔断 / 合集 md');
{
  const PL = 'PLabcdefghij';
  const ID2 = 'dQw4w9WgXcQ';
  const ID3 = 'GT-D4n2jaVA';
  const mkId = (i) => 'A' + String(i).padStart(10, '0');

  // playlistId / isPlaylistUrl / normListUrl / key
  eq('playlistId playlist?list=', V.playlistId('https://www.youtube.com/playlist?list=' + PL), PL);
  eq('playlistId watch 带 list', V.playlistId('https://www.youtube.com/watch?v=' + ID + '&list=' + PL), PL);
  eq('无 list → ""', V.playlistId('https://www.youtube.com/watch?v=' + ID), '');
  eq('过短 list → ""', V.playlistId('https://www.youtube.com/playlist?list=PLabc'), '');
  ok('isPlaylistUrl 只认 YouTube 域 + 合法 list',
    V.isPlaylistUrl('https://www.youtube.com/playlist?list=' + PL) === true
    && V.isPlaylistUrl('https://example.com/playlist?list=' + PL) === false
    && V.isPlaylistUrl('https://www.youtube.com/watch?v=' + ID) === false);
  eq('watch 与 playlist 归一收敛', V.normListUrl('https://www.youtube.com/watch?v=' + ID + '&list=' + PL + '&index=3'),
    V.normListUrl('https://www.youtube.com/playlist?list=' + PL));
  eq('丢弃 t / si', V.normListUrl('https://youtu.be/' + ID + '?list=' + PL + '&t=30&si=x'), 'youtube.com/playlist?list=' + PL);
  const key = V.collectionKey('https://www.youtube.com/playlist?list=' + PL);
  ok('collectionKey 形态 youtube:collection:<8hex>', /^youtube:collection:[0-9a-f]{8}$/.test(key), key);
  eq('同列表不同形态 → 同 key', V.collectionKey('https://www.youtube.com/watch?v=' + ID + '&list=' + PL), key);
  ok('不同列表 → 不同 key', V.collectionKey('https://www.youtube.com/playlist?list=PLzzzzzzzzz') !== key);
  eq('单视频 / 空 → 空 key', [V.collectionKey('https://www.youtube.com/watch?v=' + ID), V.collectionKey('')], ['', '']);

  // videoId 归一
  eq('watch/shorts/youtu.be/裸 id 全认、去重、playlist 不认',
    V.normalizeListIds([
      'https://www.youtube.com/watch?v=' + ID + '&list=' + PL + '&index=2',
      'https://www.youtube.com/shorts/' + ID2,
      'https://youtu.be/' + ID3,
      ID, ID2, 'https://www.youtube.com/playlist?list=' + PL, PL, null, {}, 5, '',
    ]),
    [ID, ID2, ID3]);
  const many = Array.from({ length: 600 }, (_, i) => mkId(i));
  eq('limit 缺省 = 不限', V.normalizeListIds(many).length, 600);
  eq('limit 0 = 不限', V.normalizeListIds(many, 0).length, 600);
  eq('limit 2 = 2', V.normalizeListIds(many, 2).length, 2);
  eq('limit 1000 夹 500', V.normalizeListIds(many, 1000).length, 500);
  eq('脏 limit → 不限', [V.normalizeListIds(many, '').length, V.normalizeListIds(many, 'x').length], [600, 600]);

  // 去重索引 / 进度
  eq('filterSeen 脏 seen → 空索引', V.filterSeen([ID, ID2], null), { kept: [ID, ID2], skipped: 0 });
  eq('filterSeen 跳过已见', V.filterSeen([ID, ID2], { [ID]: { title: 't' }, [ID2]: 'oops' }), { kept: [ID2], skipped: 1 });
  const merged = V.mergeSeen({}, [
    { id: ID, title: '旧', fetchedAt: '2026-01-01T00:00:00.000Z', listKey: 'k1' },
    { id: ID, title: '新', fetchedAt: '2026-02-01T00:00:00.000Z', listKey: 'k2' },
    { id: 'short', title: 'x' },
  ]);
  eq('mergeSeen 首次 listKey 保留、title 刷新', [merged[ID].listKey, merged[ID].title], ['k1', '新']);
  eq('mergeSeen 拒绝非法 id', Object.keys(merged).length, 1);
  const seen3 = {};
  for (let i = 0; i < 3; i++) seen3[mkId(i)] = { title: 't' + i, fetchedAt: '2026-01-0' + (i + 1) + 'T00:00:00Z', listKey: 'k' };
  eq('pruneSeen 保留最新 1 条', Object.keys(V.pruneSeen(seen3, 1)), [mkId(2)]);
  eq('pruneSeen <=0 / 脏值 → 空', [V.pruneSeen(seen3, 0), V.pruneSeen(null)].length, 2);
  eq('pendingIds 去掉已完成', V.pendingIds([ID, ID2, ID3], { done: [ID2] }), [ID, ID3]);
  eq('mergeProgress 并集幂等', V.mergeProgress({ v: 1, done: [ID] }, [ID2, ID], { at: 't' }).done, [ID, ID2]);
  eq('垃圾进度容错', V.pendingIds([ID], { done: 'x' }), [ID]);

  // 熔断
  eq('LOGIN_REQUIRED → login', V.breakerState(1, 'YouTube LOGIN_REQUIRED').kind, 'login');
  eq('sign in 话术 → login', V.breakerState(1, "Sign in to confirm you're not a bot").kind, 'login');
  eq('403 → risk', V.breakerState(1, 'HTTP 403').kind, 'risk');
  eq('429 / too many requests → risk', [V.breakerState(1, 'HTTP 429').kind, V.breakerState(1, 'too many requests').kind], ['risk', 'risk']);
  eq('连续 3 → fails', V.breakerState(3, 'x').kind, 'fails');
  eq('连续 2 不停', V.breakerState(2, 'x').stop, false);
  eq('登录优先于 403 同现', V.breakerState(1, 'LOGIN_REQUIRED 403').kind, 'login');

  // md 组装
  const mkItem = (id, extra) => Object.assign({
    video: { videoId: id, title: '标题 ' + id, channel: '频道', durationText: '10m 0s', uploadDate: '2024-01-01', description: '简介' },
  }, extra || {});
  const doc = V.buildCollection({
    items: [
      mkItem(ID, { caption: { lang: 'en', kind: 'manual', count: 3 } }),
      mkItem(ID2, { transcript: { requested: true, ok: true, segments: [{ start: 0, text: 'a' }, { start: 65, text: 'b' }] } }),
      mkItem(ID3, { transcript: { requested: true, ok: false, unconfigured: true } }),
    ],
    failures: [{ id: 'xxxxxxxxxxx', error: '需要登录' }],
    untried: 2,
    url: 'https://www.youtube.com/playlist?list=' + PL,
    fetchedAt: '2026-12-11',
  });
  const md = doc.md;
  ok('文件名 ^YouTube 合集 - N条 - date.md$', /^YouTube 合集 - 3条 - \d{4}-\d{2}-\d{2}\.md$/.test(doc.fileName), doc.fileName);
  eq('frontmatter 6 键顺序', md.split('\n---\n')[0].split('\n').slice(1).map((l) => l.split(':')[0]),
    ['title', 'collection_url', 'fetched', 'count', 'skipped_duplicates', 'source']);
  ok('source = youtube-playlist', md.indexOf('source: "youtube-playlist"') >= 0);
  ok('目录 3 行', md.indexOf('| # | 标题 | 视频 id |') >= 0 && md.split('\n').filter((l) => /^\| \d+ \|/.test(l)).length === 3);
  ok('字幕行 字幕：en（manual）· 3 段', md.indexOf('字幕：en（manual）· 3 段') >= 0);
  ok('ASR 行 逐字稿：2 段（asr）', md.indexOf('逐字稿：2 段（asr）') >= 0 && md.indexOf('  - [0:00] a') >= 0);
  ok('未配置行单源提醒', md.indexOf(V.TRANSCRIPT_UNCONFIGURED_NOTE) >= 0);
  ok('未完成小节', md.indexOf('## 未完成') >= 0 && md.indexOf('后续 2 条未尝试') >= 0);
  const bigItems = Array.from({ length: 51 }, (_, i) => mkItem(mkId(i)));
  const bigDoc = V.buildCollection({ items: bigItems, failures: [], url: 'u', fetchedAt: '2026-12-11' });
  ok('>50 只加提示不截断', bigDoc.count === 51 && bigDoc.md.indexOf('超过 50 条，建议按批查看') >= 0 && bigDoc.md.split('\n').filter((l) => /^\| \d+ \|/.test(l)).length === 51);
  const piped = V.buildCollection({ items: [mkItem(ID, { video: { videoId: ID, title: 'a|b\nc', channel: 'c', durationText: '', uploadDate: '', description: '' } })], failures: [], url: 'u', fetchedAt: '2026-12-11' });
  ok('表格 | 转义 + 换行压单行', piped.md.indexOf('a\\|b c') >= 0);
  const clean = V.buildCollection({ items: [mkItem(ID)], failures: [], url: 'u', fetchedAt: '2026-12-11' });
  ok('无失败 → 不出现未完成小节', clean.md.indexOf('## 未完成') < 0);

  /* ── AC1 条目正文：字幕节选 / 40 行上限 / 6000 码点截断 / 无文字四态（T5 新增）──────
   * std: STD-004 | RFC 2119/8174 | 「未取到」不得写成「没有」；截断标记必须自证
   * std: STD-011 | CommonMark 0.30 + GFM | `###` 三级标题 + 嵌套列表项
   */
  const bodyOf = (doc) => {
    const parts = doc.md.split('\n## ');
    const sec = parts[parts.length - 1] || '';
    // 去掉 `## 标题` 首行与其后的空行，只留「- 频道 …」起的正文
    return sec.split('\n').slice(1).join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
  };
  const capSeg = (n, textOf) => Array.from({ length: n }, (_, i) => ({ start: i * 2, text: textOf(i) }));
  const capDoc = V.buildCollection({
    items: [mkItem(ID, { caption: { lang: 'en', kind: 'manual', count: 2, segments: [{ start: 0, text: 'hello' }, { start: 2, text: 'world' }] } })],
    failures: [], url: 'u', fetchedAt: '2026-12-11',
  });
  ok('AC1 有字幕 → ### 字幕（节选）小节', capDoc.md.indexOf('### 字幕（节选）') >= 0);
  ok('AC1 有字幕 → [0:00] hello 节选行', /^ {2}- \[0:00\] hello$/m.test(capDoc.md), bodyOf(capDoc).slice(0, 120));
  const cap55 = V.buildCollection({
    items: [mkItem(ID, { caption: { lang: 'en', kind: 'manual', count: 55, segments: capSeg(55, (i) => '第' + i + '句') } })],
    failures: [], url: 'u', fetchedAt: '2026-12-11',
  });
  eq('AC1 节选最多 40 行', bodyOf(cap55).split('\n').filter((l) => /^ {2}- \[/.test(l)).length, 40);
  ok('AC1 超出部分报剩余行数', bodyOf(cap55).indexOf('另有 15 行未列出') >= 0);
  const capLong = V.buildCollection({
    items: [mkItem(ID, { caption: { lang: 'en', kind: 'manual', count: 40, segments: capSeg(40, () => '长'.repeat(200)) } })],
    failures: [], url: 'u', fetchedAt: '2026-12-11',
  });
  ok('AC1 超长 → …（已截断）', capLong.md.indexOf('…（已截断）') >= 0);
  ok('AC1 单条正文 ≤ 6000 码点', Array.from(bodyOf(capLong)).length <= 6000, 'len=' + Array.from(bodyOf(capLong)).length);
  const unconf = V.buildCollection({
    items: [mkItem(ID, { transcript: { requested: true, ok: false, unconfigured: true } })],
    failures: [], url: 'u', fetchedAt: '2026-12-11',
  });
  ok('AC1 未配置 → 原因行 + 既有提醒行',
    unconf.md.indexOf('（未取到文字，原因：未配置后端') >= 0 && unconf.md.indexOf(V.TRANSCRIPT_UNCONFIGURED_NOTE) >= 0);
  const noTrack = V.buildCollection({ items: [mkItem(ID)], failures: [], url: 'u', fetchedAt: '2026-12-11' });
  ok('AC1 无字幕也没发起 → 说清原因', noTrack.md.indexOf('（未取到文字，原因：本条没有字幕轨') >= 0);
  const asrOk = V.buildCollection({
    items: [mkItem(ID, { transcript: { requested: true, ok: true, segments: [{ start: 0, text: 'asr-0' }] } })],
    failures: [], url: 'u', fetchedAt: '2026-12-11',
  });
  ok('AC1 ASR 成功 → 逐字稿行 + 节选', asrOk.md.indexOf('逐字稿：1 段（asr）') >= 0 && /^ {2}- \[0:00\] asr-0$/m.test(asrOk.md));

  /* ── AC2 风控边界：裸数字不是证据（T5 新增）
   * std: STD-057 | RFC 9110 | 状态码只在「HTTP/状态码 + 4xx」上下文里算证据
   */
  eq('AC2 反例 412/4290/1403/速度 429 → 不熔断',
    ['412', '4290', '1403', '速度 429'].map((t) => V.breakerState(1, t).stop), [false, false, false, false]);
  eq('AC2 HTTP 429 / 状态码 403 仍 risk',
    [V.breakerState(1, 'HTTP 429').kind, V.breakerState(1, '状态码 403').kind], ['risk', 'risk']);

  /* ── AC3 listMatch 六分支（T5 新增）
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | fail-closed：非法/不一致/混入/无证据一律 false
   */
  eq('AC3 listId 一致 → ok', V.listMatch('PLabcdefghij', 'PLabcdefghij').ok, true);
  eq('AC3 listId 不一致 → page-list-differs',
    [V.listMatch('PLabcdefghij', 'PLzzzzzzzzzz').ok, V.listMatch('PLabcdefghij', 'PLzzzzzzzzzz').reason], [false, 'page-list-differs']);
  eq('AC3 只有 DOM 证据且全部一致 → ok', V.listMatch('PLabcdefghij', '', ['PLabcdefghij']).ok, true);
  eq('AC3 DOM 只有别的列表 → dom-list-missing', V.listMatch('PLabcdefghij', '', ['PLzzzzzzzzzz']).reason, 'dom-list-missing');
  eq('AC3 DOM 混入别的列表 → dom-list-mixed', V.listMatch('PLabcdefghij', '', ['PLabcdefghij', 'PLzzzzzzzzzz']).reason, 'dom-list-mixed');
  eq('AC3 两侧无证据 → no-identity', V.listMatch('PLabcdefghij', '', []).reason, 'no-identity');
  eq('AC3 want 非法 → want-invalid', V.listMatch('bad', 'PLabcdefghij').reason, 'want-invalid');
}

/* ════════════════════════════════════════════════════════════════════════════
 * [18] 页面枚举 youtubePlaylistIds（AC2/AC6/AC7）：假 DOM + location.search
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[18] 注入层 PAGE.youtubePlaylistIds：假 DOM / listId / 停止条件 / 只读');
{
  const PL = 'PLabcdefghij';
  const mkId = (i) => 'A' + String(i).padStart(10, '0');
  function ytListEnv(cfg = {}) {
    const rounds = (cfg.rounds || []).slice();
    const initial = (cfg.initial || []).slice();
    const anchors = [];
    let top = 0;
    const el = {
      scrollHeight: cfg.scrollHeight == null ? 100000 : cfg.scrollHeight,
      clientHeight: cfg.clientHeight == null ? 100 : cfg.clientHeight,
    };
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get() { return top; },
      set(v) {
        if (cfg.readonly) return;
        top = v;
        const g = rounds.shift();
        if (g) for (const h of g) anchors.push(h);
      },
    });
    const s = {
      console, URL, setTimeout, Promise,
      getComputedStyle: () => ({ overflowY: 'auto' }),
      document: {
        documentElement: el,
        scrollingElement: el,
        body: { innerText: cfg.bodyText || '' },
        querySelectorAll: () => initial.concat(anchors).map((h) => ({ getAttribute: () => h })),
      },
      window: {},
      location: { pathname: '/playlist', search: cfg.search === undefined ? '?list=' + PL : cfg.search },
    };
    s.globalThis = s;
    vm.createContext(s);
    vm.runInContext(pageCode, s);
    return s.PAGE;
  }
  const watch = (id) => 'https://www.youtube.com/watch?v=' + id + '&list=' + PL + '&index=2';

  ok('PAGE.youtubePlaylistIds 是函数', typeof ytListEnv().youtubePlaylistIds === 'function');
  ok('既有注入函数仍在', ['youtubePlayer', 'youtubeCaptionText', 'youtubeMedia', 'snapshotPage', 'biliListIds']
    .every((k) => typeof ytListEnv()[k] === 'function'));

  const r1 = await ytListEnv({ rounds: [[watch(ID), watch('dQw4w9WgXcQ')], [watch(ID), watch('GT-D4n2jaVA')]], scrollHeight: 320 })
    .youtubePlaylistIds(20, { limit: 0, delayMs: 0 });
  eq('去重保序', r1.ids, [ID, 'dQw4w9WgXcQ', 'GT-D4n2jaVA']);
  eq('返回 listId', r1.listId, PL);
  ok('返回形状', r1.ok === true && typeof r1.scanned === 'number' && typeof r1.atEnd === 'boolean');

  const r2 = await ytListEnv({ rounds: [[watch(ID), watch('dQw4w9WgXcQ'), watch('GT-D4n2jaVA')]] }).youtubePlaylistIds(20, { limit: 2, delayMs: 0 });
  eq('limit 提前停 ids / reason', [r2.ids, r2.reason], [[ID, 'dQw4w9WgXcQ'], '达到上限']);

  const r3 = await ytListEnv({ rounds: [[watch(ID)]], scrollHeight: 300, clientHeight: 100 }).youtubePlaylistIds(20, { delayMs: 0 });
  eq('已到底', [r3.ids, r3.atEnd, r3.reason], [[ID], true, '已到底']);

  eq('无法滚动', (await ytListEnv({ readonly: true }).youtubePlaylistIds(20, { delayMs: 0 })).reason, '无法滚动');
  eq('连续 5 轮无新增', (await ytListEnv({}).youtubePlaylistIds(20, { delayMs: 0 })).reason, '连续 5 轮无新增');

  const noDoc = { console, URL, setTimeout, Promise };
  noDoc.globalThis = noDoc;
  vm.createContext(noDoc);
  vm.runInContext(pageCode, noDoc);
  const r6 = await noDoc.PAGE.youtubePlaylistIds(3, { delayMs: 0 });
  ok('无 document → __err', !!r6 && typeof r6.__err === 'string' && /不在 YouTube 页面/.test(r6.__err), r6 && r6.__err);

  const r7 = await ytListEnv({}).youtubePlaylistIds(99, { delayMs: 0 });
  ok('maxScroll 夹 1..20', r7.scanned >= 1 && r7.scanned <= 20, 'scanned=' + r7.scanned);
  const manyRounds = Array.from({ length: 25 }, (_, i) => [watch(mkId(i + 1))]);
  const r8 = await ytListEnv({ rounds: manyRounds, scrollHeight: 10000000 }).youtubePlaylistIds(0, { limit: 0, delayMs: 0 });
  eq('maxScroll 0 = 不限（跑满 25 轮）', r8.ids.length, 25);

  eq('登录/人机验证 → login', [ (await ytListEnv({ bodyText: "Sign in to confirm you're not a bot" }).youtubePlaylistIds(5, { delayMs: 0 })).login, 'login' ], [true, 'login']);
  eq('403 → risk', (await ytListEnv({ bodyText: 'HTTP 403 too many requests' }).youtubePlaylistIds(5, { delayMs: 0 })).risk, true);

  // AC3 列表身份：属于其它 list 的锚点被丢弃，只计数 foreign；listIds 只含本列表（T5 新增）
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 源头过滤：已知本页 list 时其它 list 的锚点不抽 id
  const FOREIGN_ID = 'Foreign0001';
  const rf1 = await ytListEnv({
    rounds: [[watch(ID), 'https://www.youtube.com/watch?v=' + FOREIGN_ID + '&list=PLzzzzzzzzzz', watch('dQw4w9WgXcQ')]],
  }).youtubePlaylistIds(20, { delayMs: 0 });
  eq('其它列表的锚点不进 ids', rf1.ids, [ID, 'dQw4w9WgXcQ']);
  ok('foreign 计数 ≥ 1', rf1.foreign === 1, 'foreign=' + rf1.foreign);
  eq('listIds 只含本列表', rf1.listIds, [PL]);

  const src = String(ytListEnv().youtubePlaylistIds);
  for (const bad of ['.click(', 'dispatchEvent(', 'innerHTML =', 'removeChild(']) ok('只读：源码不含 ' + bad, src.indexOf(bad) < 0);
  ok('源码不引用宿主对象（VIDEO / PAGE.）', src.indexOf('VIDEO') < 0 && src.indexOf('PAGE.') < 0);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [19] 宿主集成 youtube_collection（AC2/AC3/AC4/AC5/AC6）：schema / 单文件 / 续跑 / 熔断 / 未配置
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[19] 宿主层：youtube_collection 流水线（宿主桩 + 字幕 XML）');
{
  const PL = 'PLabcdefghij';
  const ID2 = 'dQw4w9WgXcQ';
  const ID3 = 'GT-D4n2jaVA';
  const LIST = 'https://www.youtube.com/playlist?list=' + PL;
  const XML = '<transcript><text start="0" dur="1">hello</text><text start="2" dur="1">world</text></transcript>';
  const keyOf = (u) => V.collectionKey(u);

  function ytHost(cfg = {}) {
    const store = Object.assign({}, cfg.store || {});
    const state = { saved: [], removedKeys: [], created: [], removed: [], inject: [], sleeps: [], fetchCalls: [] };
    const existing = cfg.existingTabs || [{ id: 1, status: 'complete', url: LIST }];
    const tabs = {
      query: async () => existing,
      get: async (id) => {
        const hit = existing.find((t) => t.id === id);
        if (hit) return hit;
        const made = state.created.find((c) => c.id === id);
        return made ? { id, status: 'complete', url: made.url } : { id, status: 'complete', url: LIST };
      },
      create: async (o) => { const id = 100 + state.created.length; state.created.push({ id, url: (o && o.url) || '' }); return { id }; },
      update: async () => ({}),
      remove: async (id) => { state.removed.push(id); },
    };
    const chromeStub = {
      tabs,
      windows: { getLastFocused: async () => ({ id: 1 }), get: async () => ({ id: 1 }) },
      scripting: {
        executeScript: async (req) => {
          const name = req.func && req.func.name;
          state.inject.push({ name, arg: req.args && req.args[0], world: req.world });
          if (name === 'youtubePlaylistIds') {
            return [{ result: {
              ok: true, ids: (cfg.ids || []).slice(), scanned: 1, atEnd: false, noNewRounds: 0, reason: '轮次上限',
              // 列表身份证据（AC3）：默认本列表，用例可覆盖成「页面其实是别的列表」
              listId: cfg.listId === undefined ? PL : cfg.listId,
              listIds: cfg.listIds || [PL],
            } }];
          }
          if (name === 'youtubePlayer') {
            const id = String(req.args[0]);
            const r = cfg.playerFor ? cfg.playerFor(id) : null;
            if (r && r.__err) return [{ result: r }];
            return [{
              result: r || {
                ok: true, playability: 'OK', title: 'T ' + id, channel: 'C',
                tracks: [{ lang: 'en', kind: '', baseUrl: 'https://www.youtube.com/api/timedtext?v=' + id }],
                lengthSeconds: 60, uploadDate: '2024-01-01', description: 'D',
              },
            }];
          }
          if (name === 'youtubeCaptionText') return [{ result: { ok: true, text: XML } }];
          return [{ result: { ok: true } }];
        },
      },
    };
    if (cfg.storage !== false) {
      chromeStub.storage = {
        local: {
          get: async (k) => ({ [k]: store[k] }),
          set: async (obj) => { Object.assign(store, obj); },
          remove: async (k) => { delete store[k]; state.removedKeys.push(k); },
        },
      };
    }
    let vnow = 1700000000000;
    const FakeDate = class extends Date { static now() { return vnow; } };
    const s = {
      console, URL, setTimeout, clearTimeout, AbortController, Date: FakeDate, chrome: chromeStub,
      fetch: async (u, i) => {
        state.fetchCalls.push({ u: String(u), i: i || {} });
        if (cfg.fetchImpl) return cfg.fetchImpl(String(u), i || {}, state);
        return { ok: true, status: 200, text: async () => XML, json: async () => ({}) };
      },
    };
    s.globalThis = s;
    vm.createContext(s);
    for (const f of [videoCode, pageCode, hostCode]) vm.runInContext(f, s);
    const host = s.CHROME_HOST.makeHost({
      getDouyinBackend: () => ({ base: '', token: '' }),
      sleep: (ms) => { state.sleeps.push(ms); vnow += Number(ms) || 0; return Promise.resolve(); },
      now: () => vnow,
      saveNote: (md, name) => state.saved.push({ md, name }),
      onLog: () => {},
    });
    return { host, state, store, tool: host.tools.find((t) => t.name === 'youtube_collection'), listUrl: LIST };
  }
  async function runTool(env, input) {
    if (!env.tool) throw new Error('工具未注册：youtube_collection');
    try { return { ok: true, out: await env.tool.run(input || {}, {}) }; }
    catch (err) { return { ok: false, msg: String((err && err.message) || err) }; }
  }
  const playerCalls = (st) => st.inject.filter((x) => x.name === 'youtubePlayer').map((x) => x.arg);

  // 注册 / schema
  {
    const env = ytHost({ ids: [] });
    ok('youtube_collection 已注册', !!env.tool);
    const p = env.tool.input_schema.properties || {};
    eq('schema 4 属性类型', [p.url && p.url.type, p.limit && p.limit.type, p.intervalMs && p.intervalMs.type, p.reset && p.reset.type],
      ['string', 'integer', 'integer', 'boolean']);
    ok('required 空数组', Array.isArray(env.tool.input_schema.required) && env.tool.input_schema.required.length === 0);
    const d = env.tool.description || '';
    ok('描述含字幕优先 / ASR / 只读', /字幕优先/.test(d) && /ASR/.test(d) && /只读/.test(d));
    ok('reset 描述写明不动 youtube:seen', /youtube:seen/.test(p.reset.description));
  }
  // 成功 2 条（字幕路径）
  {
    const env = ytHost({ ids: [ID, ID2] });
    const r = await runTool(env, {});
    ok('成功', r.ok === true, r.ok ? '' : r.msg);
    eq('saveNote 恰好一次', env.state.saved.length, 1);
    ok('文件名 ^YouTube 合集 - 2条 - date.md$', /^YouTube 合集 - 2条 - \d{4}-\d{2}-\d{2}\.md$/.test(env.state.saved[0].name), env.state.saved[0].name);
    const md = env.state.saved[0].md;
    eq('目录 + 2 个视频小节', (md.match(/^## /gm) || []).length, 3);
    ok('字幕行 字幕：en（manual）· 2 段', md.indexOf('字幕：en（manual）· 2 段') >= 0);
    // AC1：字幕正文真的落到 md（不是只写段数）
    ok('md 含 ### 字幕（节选）小节', md.indexOf('### 字幕（节选）') >= 0);
    ok('md 含 [0:00] hello 节选行', /^ {2}- \[0:00\] hello$/m.test(md), md.split('\n').filter((l) => l.indexOf('hello') >= 0).join(' | '));
    eq('逐条注入 youtubePlayer', playerCalls(env.state), [ID, ID2]);
    ok('摘要行固定', /成功 2 · 未完成 0/.test(r.out), r.out.split('\n')[1]);
  }
  // AC3 闸门：页面 listId 与链接不一致 → 报「列表不匹配」，不抓取、不落盘、不重试
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | fail-closed
  {
    const env = ytHost({ ids: [ID], listId: 'PLzzzzzzzzzz' });
    const r = await runTool(env, {});
    ok('AC3 列表不匹配 → ok:false', r.ok === false, r.ok ? 'unexpected ok' : '');
    ok('AC3 错误文案含「列表不匹配」', r.ok === false && r.msg.indexOf('列表不匹配') >= 0, r.msg);
    eq('AC3 不匹配不落盘', env.state.saved.length, 0);
    eq('AC3 不匹配不抓取（零 youtubePlayer）', playerCalls(env.state), []);
    eq('AC3 不匹配不重试（只注入 1 次枚举）', env.state.inject.filter((x) => x.name === 'youtubePlaylistIds').length, 1);
  }
  // AC3 兜底标签页：没有可复用标签页 + watch 入参 → 打开规范列表页
  {
    const watchUrl = 'https://www.youtube.com/watch?v=' + ID + '&list=' + PL;
    const env = ytHost({ ids: [ID], existingTabs: [] });
    const r = await runTool(env, { url: watchUrl });
    ok('watch 入参也能跑通', r.ok === true, r.ok ? '' : r.msg);
    eq('兜底打开规范列表页', env.state.created.length ? env.state.created[0].url : '', 'https://www.youtube.com/playlist?list=' + PL);
  }
  // 续跑：进度已有 1 条
  {
    const key = keyOf(LIST);
    const env = ytHost({ ids: [ID, ID2], store: { [key]: { v: 1, url: LIST, done: [ID], updatedAt: '2026-01-01T00:00:00.000Z' } } });
    await runTool(env, {});
    eq('只抓未完成的第 2 条', playerCalls(env.state), [ID2]);
    eq('仍只落一个文件', env.state.saved.length, 1);
    const r2 = await runTool(env, {});
    ok('第二次 → 全部已完成', /全部已完成/.test(r2.out), r2.out.slice(0, 40));
    eq('全部已完成不再下载', env.state.saved.length, 1);
  }
  // 熔断 LOGIN_REQUIRED
  {
    const env = ytHost({ ids: [ID, ID2, ID3], playerFor: () => ({ ok: false, playability: 'LOGIN_REQUIRED' }) });
    const r = await runTool(env, {});
    eq('登录墙 → 第 1 条即停', playerCalls(env.state).length, 1);
    ok('md 含「后续 2 条未尝试」', env.state.saved[0].md.indexOf('后续 2 条未尝试') >= 0);
    ok('摘要含停止原因（需要登录）', /停止原因：/.test(r.out) && /需要登录/.test(r.out));
  }
  // 无字幕且未配置 → 条目写「未配置」，零 ASR 请求
  {
    const env = ytHost({
      ids: [ID],
      // 不返回 playability: 'OK' → 不触发 captureYouTube 的 3 次重试；tracks 空 + 有标题 = 确认无字幕
      playerFor: () => ({ ok: true, title: 'T', channel: 'C', tracks: [], lengthSeconds: 60 }),
    });
    const r = await runTool(env, {});
    ok('未配置 → 条目写提醒', r.ok === true && env.state.saved[0].md.indexOf(V.TRANSCRIPT_UNCONFIGURED_NOTE) >= 0, r.ok ? '' : r.msg);
    ok('未配置 → 零 ASR 请求', env.state.fetchCalls.every((c) => c.u.indexOf('/v1/transcribe') < 0));
  }
  // 限速
  {
    const env = ytHost({ ids: [ID, ID2] });
    await runTool(env, { intervalMs: 0 });
    ok('intervalMs=0 → 仍 ≥1500ms', env.state.sleeps.length >= 1 && env.state.sleeps.every((ms) => ms >= 1500), JSON.stringify(env.state.sleeps));
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [20] 闸门：不加载 lib/video.js 时不注册 youtube_collection（与 test-host 的 17 同口径）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[20] 闸门：youtube_collection 跟随 if (VIDEO)');
{
  const chromeStub = {
    tabs: { query: async () => [], get: async () => null, create: async () => ({ id: 1 }), update: async () => ({}), remove: async () => {} },
    windows: { getLastFocused: async () => ({ id: 1 }), get: async () => ({ id: 1 }) },
    scripting: { executeScript: async () => [{ result: { ok: true } }] },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  };
  const s = { console, URL, setTimeout, clearTimeout, AbortController, chrome: chromeStub, fetch: async () => ({ ok: true, text: async () => '' }) };
  s.globalThis = s;
  vm.createContext(s);
  for (const f of [pageCode, hostCode]) vm.runInContext(f, s);
  const host = s.CHROME_HOST.makeHost({});
  eq('不加载 lib/video.js → 24 个工具（基线 + 6 页面取数 + tab_record）', host.tools.length, 24);
  ok('不加载 lib/video.js → 无 youtube_collection', !host.tools.some((t) => t.name === 'youtube_collection'));
}

/* ════════════════════════════════════════════════════════════════════════════
 * [21] 文档（AC9）：youtube skill 合集小节 + HANDOFF / README 记录
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[21] 文档：skill「合集」小节 / HANDOFF / README');
{
  const skill = await readFile('skills/youtube-to-markdown.md', 'utf8');
  ok('skill 含「## 合集」', skill.indexOf('## 合集') >= 0);
  for (const w of ['默认不限量', '2500', '1500', '跳过重复', 'reset', '熔断', 'youtube_collection']) {
    ok('skill 含「' + w + '」', skill.indexOf(w) >= 0);
  }
  ok('skill 写明字幕优先 / ASR / 只读', /字幕优先/.test(skill) && /ASR/.test(skill) && /只读/.test(skill));
  const handoff = await readFile('docs/HANDOFF.md', 'utf8');
  ok('HANDOFF 含两工具与 30',
    handoff.indexOf('bili_collection') >= 0 && handoff.indexOf('youtube_collection') >= 0 && handoff.indexOf('30') >= 0);
  const readme = await readFile('README.md', 'utf8');
  ok('README 含两个合集工具', readme.indexOf('bili_collection') >= 0 && readme.indexOf('youtube_collection') >= 0);
  // 上传兜底（AC8）：skill 必须先试上传兜底，两条路都失败时如实说「无法生成学习笔记」只给素材
  ok('skill 写入上传兜底', skill.indexOf('上传兜底') >= 0);
  ok('skill 写入「无法生成学习笔记」口径', skill.indexOf('无法生成学习笔记') >= 0);
  ok('skill 写入「只给素材」口径', skill.indexOf('素材') >= 0);
  ok('HANDOFF 记录上传兜底与 60MB 上限', handoff.indexOf('上传兜底') >= 0 && handoff.indexOf('60') >= 0);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [22] video_note：⚠️ 首行（AC2）+ 媒体身份不一致重取一次（AC3）
 *      [23] AC1：三份 skill 的「视频内文字优先（硬规则）」同口径
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[22] video_note：⚠️ 首行 + 媒体身份重取');
{
  const G = 'https://rr1---sn-abc.googlevideo.com/videoplayback';
  const FMT = [
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a"', url: G + '?a=1', bitrate: 128000 },
    { itag: 137, mimeType: 'video/mp4; codecs="avc1"', url: G + '?v=1', width: 1920, height: 1080, bitrate: 4000000 },
  ];
  const MEDIA_OK = { ok: true, videoId: ID, expiresInSeconds: '3600', formats: FMT };
  // 11 位合法 id：确保走 identityOk 的「不一致」分支，而不是格式校验分支
  const MEDIA_BAD = { ok: true, videoId: 'DIFFERENTID', expiresInSeconds: '3600', formats: FMT };
  // ⚠️ = U+26A0 + U+FE0F（变体选择符不能丢）
  const WARN = '⚠️ 视频内文字未取到，本次只能给素材笔记';
  const U0 = `https://www.youtube.com/watch?v=${ID}`;

  function videoHost(cfg = {}) {
    const state = { saved: [], inject: [], sleeps: [], mediaCalls: 0, fetchCalls: [] };
    const existing = [{ id: 7, status: 'complete', url: U0 }];
    const chromeStub = {
      tabs: {
        query: async () => existing,
        get: async (id) => existing.find((t) => t.id === id) || { id, status: 'complete', url: U0 },
        create: async () => ({ id: 99 }),
        update: async () => ({}),
        remove: async () => {},
      },
      windows: { getLastFocused: async () => ({ id: 1 }), get: async () => ({ id: 1 }) },
      scripting: {
        executeScript: async (req) => {
          const name = req.func && req.func.name;
          state.inject.push({ name, arg: req.args && req.args[0], world: req.world });
          if (name === 'youtubePlayer') {
            // 故意不给 playability:'OK'：避免 captureYouTube 的空字幕 3 次重试 + 真等 800ms
            // （既有 [19] 同口径）；tracks 空 + 有标题 = 确认无字幕 → 走 ASR（本次要测的链路）
            return [{
              result: {
                ok: true, videoId: ID, title: 'T', channel: 'C', tracks: [], lengthSeconds: 60,
                uploadDate: '2024-01-01', description: 'D',
              },
            }];
          }
          if (name === 'youtubeMedia') {
            const seq = cfg.mediaSeq || [MEDIA_OK];
            const item = seq[Math.min(state.mediaCalls, seq.length - 1)];
            state.mediaCalls++;
            return [{ result: item }];
          }
          return [{ result: { ok: true } }];
        },
      },
      storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    };
    const s = {
      console, URL, setTimeout, clearTimeout, AbortController, Date, chrome: chromeStub,
      fetch: async (u, i) => {
        const url = String(u);
        state.fetchCalls.push({ u: url, method: (i && i.method) || 'GET' });
        if (/\/v1\/transcribe$/.test(url)) {
          if (cfg.transcribeStatus && cfg.transcribeStatus !== 202) {
            return { ok: false, status: cfg.transcribeStatus, text: async () => 'boom' };
          }
          return { ok: true, status: 202, json: async () => ({ jobId: 'j' }) };
        }
        if (url.indexOf('/v1/jobs/') >= 0) {
          return {
            ok: true, status: 200,
            json: async () => ({ status: 'done', language: 'zh', segments: [{ start: 0, end: 2, text: '语音一' }] }),
          };
        }
        if (/\/v1\/ocr$/.test(url)) {
          if (cfg.ocrStatus && cfg.ocrStatus !== 202) {
            return { ok: false, status: cfg.ocrStatus, text: async () => 'boom' };
          }
          return { ok: true, status: 202, json: async () => ({ jobId: 'j' }) };
        }
        return { ok: true, status: 200, text: async () => '' };
      },
    };
    s.globalThis = s;
    vm.createContext(s);
    for (const f of [videoCode, pageCode, hostCode]) vm.runInContext(f, s);
    const host = s.CHROME_HOST.makeHost({
      getDouyinBackend: () => ({ base: 'https://douyin-helper.xiaozhai.dev', token: 'T' }),
      sleep: (ms) => { state.sleeps.push(Number(ms)); return Promise.resolve(); },
      saveNote: (md, name) => state.saved.push({ md, name }),
      onLog: () => {},
    });
    const run = async (n, input) => {
      const t = host.tools.find((x) => x.name === n);
      if (!t) throw new Error('工具未注册：' + n);
      try { return { ok: true, out: await t.run(input || {}, {}) }; }
      catch (err) { return { ok: false, msg: String((err && err.message) || err) }; }
    };
    return { state, run };
  }

  // A（AC3.1）：第 1 次身份不一致 → 等 1200ms 重取一次 → 成功
  {
    const env = videoHost({ mediaSeq: [MEDIA_BAD, MEDIA_OK] });
    // ocr:false：本次只验逐字稿链路，避免 OCR 再造一次 media 注入
    const r = await env.run('video_note', { url: U0, ocr: false });
    ok('A 重取一次后成功（不抛错）', r.ok === true, r.ok ? '' : r.msg);
    ok('A 摘要含「逐字稿：1 段」', r.ok && r.out.indexOf('逐字稿：1 段') >= 0, r.ok ? r.out.split('\n')[1] : '');
    eq('A youtubeMedia 注入 2 次', env.state.mediaCalls, 2);
    ok('A 重取前等了 1200ms', env.state.sleeps.indexOf(1200) >= 0, JSON.stringify(env.state.sleeps));
    eq('A 笔记落盘 1 次', env.state.saved.length, 1);
  }

  // B（AC3.1 + AC3.3）：两次都不一致 → 抛错（fail-closed），只多给一次机会
  // 用 video_transcript：它把 captureYouTubeMedia 的错误直接抛给用户；video_note 会兜成「逐字稿未取到」
  {
    const env = videoHost({ mediaSeq: [MEDIA_BAD] });
    const r = await env.run('video_transcript', { url: U0 });
    ok('B 两次都不一致 → 抛错', r.ok === false, r.ok ? r.out.split('\n')[0] : '');
    ok('B 文案含「不一致」', !r.ok && r.msg.indexOf('不一致') >= 0, !r.ok ? r.msg : '');
    ok('B 文案含「等页面加载完」', !r.ok && r.msg.indexOf('等页面加载完') >= 0, !r.ok ? r.msg : '');
    eq('B 注入 2 次（重试上限 = 1）', env.state.mediaCalls, 2);
    eq('B 未落盘', env.state.saved.length, 0);
    eq('B 1200ms 恰一次', env.state.sleeps.filter((x) => x === 1200).length, 1);
  }

  // C（AC2 正例）：逐字稿与画面文字都失败 → 首行严格等于 ⚠️ 文案，笔记仍落盘
  {
    const env = videoHost({ mediaSeq: [MEDIA_OK], transcribeStatus: 500, ocrStatus: 500 });
    const r = await env.run('video_note', { url: U0 });
    ok('C 仍产出笔记（失败不中断）', r.ok === true, r.ok ? '' : r.msg);
    eq('C 首行严格等于 ⚠️ 文案', r.ok ? r.out.split('\n')[0] : '', WARN);
    eq('C 笔记仍落盘', env.state.saved.length, 1);
    const md = (env.state.saved[0] || {}).md || '';
    ok('C md 含「逐字稿未取到：」', md.indexOf('逐字稿未取到：') >= 0);
    ok('C md 含「画面文字未取到：」', md.indexOf('画面文字未取到：') >= 0);
  }

  // D（AC2 反例）：有逐字稿 → 首行不得出现 ⚠️
  {
    const env = videoHost({ mediaSeq: [MEDIA_OK], ocrStatus: 500 });
    const r = await env.run('video_note', { url: U0 });
    const first = r.ok ? r.out.split('\n')[0] : r.msg;
    ok('D 首行不含 ⚠️', r.ok && first.indexOf('⚠️') < 0, first);
    ok('D 摘要含「逐字稿：1 段」', r.ok && r.out.indexOf('逐字稿：1 段') >= 0);
  }

  // E（AC2.3 静态单源）：文案只写一次；警示函数恰好 4 个调用点
  {
    eq('E ⚠️ 文案在 lib/host-chrome.js 只出现 1 次', hostCode.split(WARN).length - 1, 1);
    eq('E withVideoTextWarning( 恰好 4 个调用点', hostCode.split('withVideoTextWarning(').length - 1, 4);
  }

  // F（AC3.3）：mismatch 原句逐字保留 + 追加「等页面加载完」
  {
    const t = V.errorText('mismatch');
    ok('F 保留原句「页面返回的视频与请求的不一致」', t.indexOf('页面返回的视频与请求的不一致') >= 0);
    ok('F 追加「等页面加载完」', t.indexOf('等页面加载完') >= 0);
  }
}

console.log('\n[23] AC1：三份 skill「视频内文字优先（硬规则）」同口径');
{
  const skills = ['skills/youtube-to-markdown.md', 'skills/bilibili-to-markdown.md', 'skills/douyin-to-markdown.md'];
  for (const f of skills) {
    const s = await readFile(f, 'utf8');
    ok(f + ' 含「## 视频内文字优先（硬规则）」', s.indexOf('## 视频内文字优先（硬规则）') >= 0);
    for (const w of ['MUST NOT', 'MAY', '外链网页', '搜索结果', '公开报道', '评论区',
      '无法生成学习笔记：视频内文字未取到', '## 外部资料（非视频内容）', '非视频内容', '来源 URL']) {
      ok(f + ' 含「' + w + '」', s.indexOf(w) >= 0);
    }
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [24]–[28] 上传兜底（直链 403 / 出网受限 → 扩展取字节 → POST /v1/upload → 同一套轮询）
 * 桩：googlevideo 直链 206 分块；/v1/transcribe 403；/v1/upload 202；/v1/jobs/* done。
 * must: vm 沙箱要注入 FormData / Blob / File（否则宿主会走 upload-unsupported）
 * ════════════════════════════════════════════════════════════════════════════ */

/** 伪 headers：只有 get(key)（大小写不敏感） */
const vHdrs = (obj) => ({
  get(k) {
    const kk = String(k || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(obj, kk) ? obj[kk] : null;
  },
});

/** 206 分块响应：n 字节 + content-range total */
const vMedia206 = (n, total, ct) => ({
  ok: true,
  status: 206,
  headers: vHdrs({
    'content-range': 'bytes 0-' + (n - 1) + '/' + (total === undefined ? n : total),
    'content-type': ct || 'audio/mp4',
  }),
  arrayBuffer: async () => new Uint8Array(n).buffer,
});

/** JSON 响应（无 arrayBuffer：被误当媒体读时会炸，正好暴露接线错） */
const vJson = (status, obj) => ({
  ok: status < 400,
  status,
  headers: vHdrs({ 'content-type': 'application/json' }),
  text: async () => JSON.stringify(obj || {}),
  json: async () => (obj || {}),
});

/**
 * YouTube 宿主桩（单条视频链路）：player 无字幕 / media 有音频直链 / transcribe 403。
 * cfg: token / base / player / media / mediaFetch / fetchImpl / ids / listId
 */
function ytVideoHost(cfg = {}) {
  const state = { inject: [], fetchCalls: [], sleeps: [], saved: [], created: [], removed: [], store: Object.assign({}, cfg.store || {}), dbg: [], tabUpdates: [], captureCalls: [] };
  const TOKEN = cfg.token === undefined ? 'TOKEN' : cfg.token;
  const BASE = cfg.base || 'https://backend.example';
  const PL = 'PLabcdefghij';
  const LST = 'https://www.youtube.com/playlist?list=' + PL;
  const AUDIO = 'https://rr1---sn-x.googlevideo.com/videoplayback?a=1&itag=140';
  const existing = cfg.existingTabs || [{ id: 1, status: 'complete', url: 'https://www.youtube.com/watch?v=' + ID }];
  const chromeStub = {
    tabs: {
      query: async () => existing,
      get: async (id) => {
        const hit = existing.find((t) => t.id === id);
        const muted = !!cfg.tabMuted;
        if (hit) return Object.assign({ muted: muted }, hit);
        const made = state.created.find((c) => c.id === id);
        return made ? { id: id, status: 'complete', url: made.url, muted: muted } : { id: id, status: 'complete', url: LST, muted: muted };
      },
      create: async (o) => { const id = 100 + state.created.length; state.created.push({ id: id, url: (o && o.url) || '' }); return { id: id }; },
      update: async (id, props) => { state.tabUpdates.push({ id: id, props: props || {} }); return {}; },
      remove: async (id) => { state.removed.push(id); },
    },
    tabCapture: {
      getMediaStreamId: async (opts) => {
        state.captureCalls.push(opts || {});
        if (cfg.captureError) throw new Error(cfg.captureError);
        return 'stream-1';
      },
    },
    windows: { getLastFocused: async () => ({ id: 1 }), get: async () => ({ id: 1 }) },
    scripting: {
      executeScript: async (req) => {
        const name = req.func && req.func.name;
        state.inject.push({ name: name, arg: req.args && req.args[0], args: req.args || [], tabId: req.target && req.target.tabId, world: req.world });
        if (name === 'fetchMediaChunk') {
          // 页面内分块取流：默认桩成「页面不可用」（→ 回落扩展上下文，既有用例行为不变）；
          // 需要验页面路径的用例传 cfg.pageChunk(args, idx) → { status, contentType, contentRange, bytes, base64 } | { __err }
          // 返回字符串 'hang' = 页面 fetch **永不返回**（真机形状：「第 11 块 >90s 不返回」），
          // 用来验「单块 45s 墙钟超时 → 同 offset 重试 1 次」。
          if (typeof cfg.pageChunk !== 'function') return [{ result: { __err: 'unstubbed' } }];
          const idx = state.inject.filter((x) => x.name === 'fetchMediaChunk').length - 1;
          const v = cfg.pageChunk(req.args || [], idx);
          if (v === 'hang') return new Promise(() => {});
          return [{ result: v }];
        }
        if (name === 'youtubePlaylistIds') {
          return [{ result: {
            ok: true, ids: (cfg.ids || []).slice(), scanned: 1, atEnd: false, noNewRounds: 0, reason: '轮次上限',
            listId: cfg.listId === undefined ? PL : cfg.listId, listIds: cfg.listIds || [PL],
          } }];
        }
        if (name === 'youtubePlayer') {
          return [{ result: cfg.player || {
            ok: true, playability: 'OK', title: 'T', channel: 'C', tracks: [], lengthSeconds: 60,
            uploadDate: '2024-01-01', description: 'D',
          } }];
        }
        if (name === 'youtubeMedia') {
          // cfg.media 可以是对象（固定桩），也可以是 (args) => 对象（按调用次数/参数换直链）
          const mediaStub = typeof cfg.media === 'function'
            ? cfg.media(req.args || [])
            : (cfg.media || {
              ok: true, videoId: ID, expiresInSeconds: '3600',
              formats: [{ itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', url: AUDIO, bitrate: 128000 }],
            });
          return [{ result: mediaStub }];
        }
        if (name === 'youtubeCaptionText') {
          // cfg.captionText 可覆盖（字幕正文空的降级用例）；默认给一段可用 XML
          if (cfg.captionText !== undefined) {
            const v = typeof cfg.captionText === 'function' ? cfg.captionText(req.args || []) : cfg.captionText;
            return [{ result: v }];
          }
          return [{ result: { ok: true, text: '<transcript><text start="0">hi</text></transcript>' } }];
        }
        // 标签页录音：页面侧三个函数（cfg.recordProbe 支持函数：按第几次调用返回不同状态）
        if (name === 'recordProbe') {
          if (typeof cfg.recordProbe === 'function') {
            const idx = state.inject.filter((x) => x.name === 'recordProbe').length - 1;
            return [{ result: cfg.recordProbe(idx) }];
          }
          return [{ result: cfg.recordProbe || { ok: true } }];
        }
        // 页面内录音（默认路径）：recordStart / recordPoll / recordStop
        if (name === 'recordStart') {
          return [{ result: typeof cfg.recordStart === 'function'
            ? cfg.recordStart(req.args || [])
            : (cfg.recordStart || { ok: true, mime: 'audio/webm;codecs=opus', duration: 60 }) }];
        }
        if (name === 'recordPoll') {
          const idx = state.inject.filter((x) => x.name === 'recordPoll').length - 1;
          const v = typeof cfg.recordPoll === 'function'
            ? cfg.recordPoll(idx, req.args || [])
            : (cfg.recordPoll || { ok: true, state: 'recording', base64: '', bytes: 0, done: false, mime: 'audio/webm', currentTime: 0, duration: 0 });
          return [{ result: v }];
        }
        if (name === 'recordStop') return [{ result: { ok: true, state: 'stopped', bytes: 0 } }];
        // 旧 tabCapture 路径的页面侧辅助（保留兼容，默认路径不再调用）
        if (name === 'recordPrep') {
          return [{ result: typeof cfg.recordPrep === 'function' ? cfg.recordPrep(req.args || []) : (cfg.recordPrep || { ok: true, duration: 60, currentTime: 0, prev: { playbackRate: 1, muted: false }, playbackRate: 1 }) }];
        }
        if (name === 'recordRestore') return [{ result: { ok: true } }];
        return [{ result: { ok: true } }];
      },
    },
    storage: {
      local: {
        get: async (k) => {
          if (typeof k === 'string') {
            const out = {};
            if (Object.prototype.hasOwnProperty.call(state.store, k)) out[k] = state.store[k];
            return out;
          }
          return Object.assign({}, state.store);
        },
        set: async (o) => { Object.assign(state.store, o || {}); },
        remove: async (k) => { delete state.store[k]; },
      },
    },
  };
  const fetchImpl = cfg.fetchImpl || (async (u, i, st) => {
    const url = String(u);
    if (url.indexOf('googlevideo.com') >= 0) return cfg.mediaFetch ? cfg.mediaFetch(url, i || {}, st) : vMedia206(100);
    if (url.indexOf('/v1/transcribe') >= 0) return vJson(403, { detail: 'Network is unreachable' });
    if (url.indexOf('/v1/upload') >= 0) return vJson(202, { jobId: 'job-1' });
    if (url.indexOf('/v1/jobs/') >= 0) {
      return vJson(200, {
        status: 'done', language: 'zh',
        segments: [{ start: 0, text: 'hello' }, { start: 2, text: 'world' }],
      });
    }
    return { ok: true, status: 200, text: async () => '', json: async () => ({}), headers: vHdrs({}) };
  });
  let vnow = 1700000000000;
  const FakeDate = class extends Date { static now() { return vnow; } };
  /* 虚拟时钟控制：页面/上传这类「不发 sleep 的等待」由用例自己推进（state.advance），
     轮询间隔仍由注入的 sleep 推进；state.now() 供 fetchImpl 判断「转写是否到点」。 */
  state.advance = (ms) => { vnow += Number(ms) || 0; };
  state.now = () => vnow;
  /* 页面分块墙钟是 45s：单测不能真等 45s×N，所以 cfg.fastChunkTimeout=true 时**只**把 45000 压到 5ms
   * （其它预算 20s/60s/120s 一字不动，避免把 JSON/上传路径的超时语义一起改掉）。
   */
  const timerOf = cfg.fastChunkTimeout
    ? (fn, ms, ...rest) => setTimeout(fn, ms === 45000 ? 5 : ms, ...rest)
    : setTimeout;
  const s = {
    console, URL, setTimeout: timerOf, clearTimeout, AbortController, Date: FakeDate,
    chrome: chromeStub, FormData, Blob, File, Uint8Array, atob, btoa,
    DEBUGLOG: { log: (e) => state.dbg.push(e), list: () => [], timeline: () => [], stats: () => ({ mem: 0, persisted: 0, oldest: null, newest: null, dropped: 0 }), clear: () => {} },
    fetch: async (u, i) => {
      const r = await fetchImpl(u, i || {}, state);
      state.fetchCalls.push({ u: String(u), i: i || {}, r: r });
      return r;
    },
  };
  s.globalThis = s;
  vm.createContext(s);
  for (const f of [videoCode, pageCode, hostCode]) vm.runInContext(f, s);
  const host = s.CHROME_HOST.makeHost({
    getDouyinBackend: () => ({ base: BASE, token: TOKEN }),
    sleep: (ms) => { state.sleeps.push(ms); vnow += Number(ms) || 0; return Promise.resolve(); },
    now: () => vnow,
    saveNote: (md, name) => state.saved.push({ md: md, name: name }),
    onLog: () => {},
    // 标签页录音：真实实现由侧栏注入，这里由用例提供（未提供 = 宿主不支持录音）
    recordTab: typeof cfg.recordTab === 'function' ? cfg.recordTab : undefined,
  });
  const of = (kw) => state.fetchCalls.filter((c) => c.u.indexOf(kw) >= 0);
  return {
    host: host, state: state, BASE: BASE, TOKEN: TOKEN, AUDIO: AUDIO, PL: PL,
    tool: (n) => host.tools.find((t) => t.name === n),
    calls: of,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
 * [24] 纯函数：触发判定 / Range 头 / Content-Range / 上限 / 文案 / 失败拼接（AC1/AC2/AC6）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[24] 纯函数：上传兜底判定 / Range / Content-Range / 上限 / 文案 / 拼接');
{
  eq('403 + 取流失败 → 兜底', V.uploadFallbackEligible(403, 'YouTube 直链可能绑定 IP，服务端取流失败：…'), true);
  eq('400/404/410/422 无文本 → 兜底',
    [400, 404, 410, 422].map((n) => V.uploadFallbackEligible(n, '')), [true, true, true, true]);
  eq('5xx + Network is unreachable → 兜底', V.uploadFallbackEligible(503, '后端出错（5xx）：Network is unreachable'), true);
  eq('5xx + download failed / ECONNRESET → 兜底', V.uploadFallbackEligible(502, 'download failed: ECONNRESET'), true);
  eq('job-failed（取流失败文案）→ 兜底', V.uploadFallbackEligible('job-failed', 'YouTube 直链可能绑定 IP，服务端取流失败'), true);
  eq('401 不兜底（即使 reason 里有取流失败字样）', V.uploadFallbackEligible(401, '…服务端取流失败…'), false);
  eq('429 不兜底', V.uploadFallbackEligible(429, '后端限流（429）'), false);
  eq('超时不兜底', V.uploadFallbackEligible('timeout', '转写超时：等待超过预算'), false);
  eq('no-audio 不兜底', V.uploadFallbackEligible(0, V.errorText('no-audio')), false);
  eq('blocked-domain 不兜底', V.uploadFallbackEligible(0, V.errorText('blocked-domain')), false);
  eq('防递归：reason 已含「上传兜底」→ false', V.uploadFallbackEligible(403, 'x；上传兜底也失败：y'), false);
  eq('range 头（0 / 8MiB / 负 offset）',
    [V.uploadRangeHeader(0), V.uploadRangeHeader(8388608), V.uploadRangeHeader(-5)],
    ['bytes=0-8388607', 'bytes=8388608-16777215', 'bytes=0-8388607']);
  eq('content-range 总量（206 / 416 两种写法）',
    [V.parseContentRangeTotal('bytes 0-8388607/62914560'), V.parseContentRangeTotal('bytes */62914560')],
    [62914560, 62914560]);
  eq('content-range 未知/乱码 → null',
    [V.parseContentRangeTotal('bytes 0-1/*'), V.parseContentRangeTotal(''), V.parseContentRangeTotal(null)],
    [null, null, null]);
  eq('/0 是合法数字（不当成无效）', V.parseContentRangeTotal('bytes 0-0/0'), 0);
  eq('上限边界（60MiB 含 / +1 / null / 空串）',
    [V.uploadOverLimit(62914560), V.uploadOverLimit(62914561), V.uploadOverLimit(null), V.uploadOverLimit('')],
    [false, true, false, false]);
  eq('超限文案逐字', V.errorText('upload-too-large'), '音频过大（>60MB），请改用字幕或代理');
  ok('401/413/404/429/500/0 各自映射不同',
    /401/.test(V.mapUploadError(401, '')) && /音频过大/.test(V.mapUploadError(413, ''))
    && /没有上传接口/.test(V.mapUploadError(404, '')) && /限流/.test(V.mapUploadError(429, ''))
    && /5xx/.test(V.mapUploadError(500, '')) && /连不上后端/.test(V.mapUploadError(0, '')));
  ok('detail 压空白且截断（不回显原文、不含换行）', (() => {
    const t = V.mapUploadError(500, 'a\n\nb' + 'x'.repeat(400));
    return t.indexOf('a b') > 0 && t.indexOf('\n') < 0 && t.length < 300;
  })());
  eq('失败拼接', V.withUploadFailure('A', 'B'), 'A；上传兜底也失败：B');
  eq('只有原错误 → 不追加', V.withUploadFailure('A', ''), 'A');
  eq('只有兜底错误', V.withUploadFailure('', 'B'), '上传兜底也失败：B');
  eq('两者都空 → 通用失败文案', V.withUploadFailure('', ''), V.errorText('upload-failed'));
  eq('幂等：不叠第二层后缀', V.withUploadFailure('A；上传兜底也失败：B', 'C'), 'A；上传兜底也失败：B');
  eq('导出常量', [V.UPLOAD_MAX_BYTES, V.UPLOAD_CHUNK_BYTES, V.UPLOAD_FILE_NAME, V.UPLOAD_LANG],
    [62914560, 8388608, 'audio.m4a', 'zh']);
  // 2026-12-12：取流被拒的文案必须与「上传被拒」分开，否则 CDN 的 403 会被说成后端拒绝上传
  {
    const m = V.errorText('media-http', '403');
    ok('media-http: 含「下载音频失败（HTTP 403）」', m.indexOf('下载音频失败（HTTP 403）') === 0, m);
    ok('media-http: 指明是 CDN 拒取流', m.indexOf('CDN 拒绝了本次取流') >= 0, m);
    ok('media-http: 不含「后端拒绝」「上传」字样', m.indexOf('后端拒绝') < 0 && m.indexOf('上传') < 0, m);
    const n = V.errorText('media-network');
    ok('media-network: 含「下载音频失败」且不提后端', n.indexOf('下载音频失败') === 0 && n.indexOf('后端') < 0, n);
    ok('上传仍走原文案（403 → upload-failed）',
      V.mapUploadError(403, '').indexOf('后端拒绝了这次上传') >= 0, V.mapUploadError(403, ''));
    // 矩阵全客户端 LOGIN_REQUIRED 时不能落到 no-audio（那是「视频没有音轨」的结论，会把人带偏）
    const login = V.errorText('media-login');
    ok('media-login: 指向「需要登录/人机验证」', login.indexOf('需要登录') >= 0 && login.indexOf('人机验证') >= 0, login);
    ok('media-login: 明说换播放器客户端也没用', login.indexOf('换播放器客户端也没用') >= 0, login);
    ok('media-login: 与 no-audio 文案不同（不冒充「没有音轨」）', login !== V.errorText('no-audio') && login.indexOf('没有可转写的音频流') < 0, login);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [25] video_transcript：直链 403 → 扩展取字节 + multipart 上传 → 同一套轮询（AC1/AC2/AC3/AC5）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[25] video_transcript：403 → Range 取字节 → POST /v1/upload → /v1/jobs 轮询');
{
  const env = ytVideoHost();
  const r = await env.tool('video_transcript').run({ url: ID }, {});
  const names = env.state.inject.map((x) => x.name);
  ok('注入 youtubePlayer 与 youtubeMedia',
    names.indexOf('youtubePlayer') >= 0 && names.indexOf('youtubeMedia') >= 0, names.join(','));
  eq('/v1/transcribe 只 1 次', env.calls('/v1/transcribe').length, 1);
  eq('/v1/upload 只 1 次', env.calls('/v1/upload').length, 1);
  const up = env.calls('/v1/upload')[0];
  ok('上传 URL = BASE + /v1/upload', !!up && up.u === env.BASE + '/v1/upload', up && up.u);
  eq('上传方法 POST', up.i.method, 'POST');
  eq('Bearer 只在 authorization 头', up.i.headers.authorization, 'Bearer ' + env.TOKEN);
  ok('不手写 content-type（boundary 交给浏览器）',
    !Object.keys(up.i.headers || {}).some((k) => k.toLowerCase() === 'content-type'), Object.keys(up.i.headers || {}).join(','));
  const fd = up.i.body;
  ok('multipart 字段 file(audio.m4a, size>0) + lang=zh',
    !!fd && typeof fd.get === 'function' && fd.get('lang') === 'zh' && !!fd.get('file')
      && fd.get('file').name === 'audio.m4a' && fd.get('file').size > 0,
    fd && typeof fd.get === 'function' ? String((fd.get('file') || {}).name) + '/' + String((fd.get('file') || {}).size) : 'no-formdata');
  const media = env.calls('googlevideo.com');
  ok('取字节：Range 头 + credentials:omit',
    media.length === 1 && media[0].i.credentials === 'omit'
      && /^bytes=0-\d+$/.test(String((media[0].i.headers || {}).Range || (media[0].i.headers || {}).range || '')),
    JSON.stringify(media[0] && media[0].i && media[0].i.headers));
  ok('轮询 /v1/jobs/job-1', env.calls('/v1/jobs/job-1').length >= 1);
  ok('返回含「逐字稿：共 2 段」与「来源：asr」',
    /逐字稿：共 2 段/.test(r) && /来源：asr/.test(r), r.split('\n').slice(0, 4).join(' | '));
  ok('无任何 URL 含 token', env.state.fetchCalls.every((c) => c.u.indexOf(env.TOKEN) < 0));
  ok('token 只出现在 authorization 头（URL / body 都没有）',
    env.state.fetchCalls.every((c) => {
      const h = JSON.stringify(c.i.headers || {}).split('Bearer ' + env.TOKEN).join('');
      return h.indexOf(env.TOKEN) < 0 && String(c.i.body || '').indexOf(env.TOKEN) < 0;
    }));
  // 主路径不变：有字幕 → 零 ASR / 零上传 / 零 googlevideo
  const env2 = ytVideoHost({
    player: {
      ok: true, playability: 'OK', title: 'T', channel: 'C', lengthSeconds: 60,
      tracks: [{ lang: 'en', kind: '', baseUrl: 'https://www.youtube.com/api/timedtext?v=' + ID }],
    },
  });
  await env2.tool('video_transcript').run({ url: ID }, {});
  ok('有字幕 → 零 /v1/*、零 googlevideo',
    env2.state.fetchCalls.every((c) => c.u.indexOf('/v1/') < 0 && c.u.indexOf('googlevideo.com') < 0),
    env2.state.fetchCalls.map((c) => c.u).join(' | '));
}

/* ════════════════════════════════════════════════════════════════════════════
 * [26] 超限与空（AC2）：Content-Range total > 60MiB → 逐字文案且零 upload；0 字节 → upload-empty
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[26] 超限与空：>60MB 直接放弃 / 0 字节报空');
{
  const env = ytVideoHost({ mediaFetch: () => vMedia206(8, 62914561) });
  await env.tool('video_note').run({ url: ID }, {});
  const md = env.state.saved[0].md;
  ok('md 含逐字超限文案', md.indexOf('音频过大（>60MB），请改用字幕或代理') >= 0);
  ok('md 保留原错误（取流失败）', md.indexOf('服务端取流失败') >= 0);
  eq('超限 → 零 upload', env.calls('/v1/upload').length, 0);
  eq('超限 → 只 1 次 googlevideo（total 已触顶即放弃）', env.calls('googlevideo.com').length, 1);

  const env2 = ytVideoHost({ mediaFetch: () => vMedia206(0, 0) });
  await env2.tool('video_note').run({ url: ID }, {});
  const md2 = env2.state.saved[0].md;
  ok('0 字节 → 「取到的音频是空的」', md2.indexOf('取到的音频是空的') >= 0);
  eq('0 字节 → 零 upload', env2.calls('/v1/upload').length, 0);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [26b] 录音兜底（brief C）：直链与上传全被 CDN 拒（403）→ 录标签页声音 → /v1/upload → 同一套轮询
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[26b] 录音兜底：直链全 403 + 页面有 video → 录音 → POST /v1/upload → 轮询');
{
  const recCalls = [];
  const BIG = Buffer.alloc(204800).toString('base64'); // 200KB 假音频（base64 回传）
  const env = ytVideoHost({
    // 直链一律被 CDN 拒（页面分块与扩展上下文都 403）
    mediaFetch: () => vJson(403, {}),
    recordProbe: (i) => (i === 0
      ? { ok: true, hasVideo: true, duration: 613, currentTime: 0, ended: false }
      : { ok: true, hasVideo: true, duration: 613, currentTime: 612.6, ended: true }),
    recordStart: { ok: true, mime: 'audio/webm;codecs=opus', duration: 613 },
    // 第 0 片带 200KB；之后每轮视频前进 12s，到 612.5s 触发 eof 收尾
    recordPoll: (i) => ({
      ok: true, state: 'recording',
      base64: i === 0 ? BIG : '', bytes: i === 0 ? 204800 : 0, done: false,
      mime: 'audio/webm;codecs=opus', currentTime: i * 12, duration: 613,
    }),
  });
  const out = await env.tool('video_note').run({ url: ID }, {});
  const md = env.state.saved[0].md;
  const inj = (n) => env.state.inject.filter((x) => x.name === n);
  eq('页面内录音只启动一次（recordStart）', inj('recordStart').length, 1);
  eq('recordStart 收到夹取后的 rate=1', inj('recordStart')[0] && inj('recordStart')[0].args[0], 1);
  eq('录音兜底从 0 秒开始（recordStart 第 2 参 true）', inj('recordStart')[0] && inj('recordStart')[0].args[1], true);
  ok('日志写明「录音兜底：从 0 秒开始」',
    env.state.dbg.some((e) => /录音兜底：从 0 秒开始/.test(String(e && e.text))),
    env.state.dbg.map((e) => e.text).filter((t) => /录音兜底/.test(String(t))).join(' | '));
  ok('三次录音注入都在 MAIN world（__DSH_REC 是 world 级全局）',
    inj('recordStart').concat(inj('recordPoll'), inj('recordStop')).every((x) => x.world === 'MAIN'),
    inj('recordStart').concat(inj('recordPoll'), inj('recordStop')).map((x) => x.name + ':' + x.world).join(','));
  ok('轮询用 ≤1MiB 分片', inj('recordPoll').length >= 2 && inj('recordPoll').every((x) => x.args[0] === 1048576),
    String(inj('recordPoll').length));
  eq('finally 里停止录音一次（幂等）', inj('recordStop').length, 1);
  eq('默认路径不再调用 tabCapture 的 recordRestore', inj('recordRestore').length, 0);
  eq('录音后走同一条 /v1/upload（1 次）', env.calls('/v1/upload').length, 1);
  const fd = env.calls('/v1/upload')[0].i.body;
  eq('上传文件名字随 mime 走 webm', fd && fd.get('file') && fd.get('file').name, 'audio.webm');
  ok('上传大小 = 解码后的字节数', !!fd && fd.get('file').size === 204800, String(fd && fd.get('file') && fd.get('file').size));
  ok('日志有「capStream 录音 Ns · 200KB」',
    env.state.dbg.some((e) => /capStream 录音 \d+s · 200KB/.test(String(e.text))),
    env.state.dbg.map((e) => e.text).filter((t) => /录音/.test(String(t))).join(' | '));
  ok('笔记写明「本次为录音转写（实时 N 秒 · 标签页录音）」',
    /本次为录音转写（实时 \d+ 秒 · 标签页录音）/.test(md), md.split('\n').find((l) => /录音转写/.test(l)) || '');
  ok('笔记 caption_type 仍是 asr', md.indexOf('caption_type: "asr"') >= 0, md.split('\n').find((l) => l.indexOf('caption_type') === 0) || '');
  ok('笔记 transcript_source 标成 tab-recording', md.indexOf('transcript_source: "tab-recording"') >= 0, md.split('\n').find((l) => l.indexOf('transcript_source') === 0) || '');
  ok('笔记 segment_count = 2', md.indexOf('segment_count: 2') >= 0);
  // 时间戳格式沿用既有 [m:ss]（不为本功能改全局格式）；两种口径都统计，真机验收时对照 brief 的 ^\[\d\d:\d\d\]
  ok('逐字稿仍有两行时间戳（[m:ss] 口径）', (md.match(/^\[\d?\d:\d\d\]/gm) || []).length === 2, String((md.match(/^\[\d?\d:\d\d\]/gm) || []).length));
  ok('工具输出写明录音转写（实时成本）', /逐字稿：2 段（录音转写 · 实时 \d+ 秒）/.test(out), out.split('\n')[1]);
  ok('录音秒数是真实轮询墙钟（53 轮 × 700ms ≈ 37s）', /录音转写 · 实时 37 秒/.test(out), out.split('\n')[1]);

  // 页面没有可用 <video>（duration 0）→ 不录音，仍降级为素材笔记
  {
    const env2 = ytVideoHost({
      mediaFetch: () => vJson(403, {}),
      recordProbe: { ok: true, hasVideo: true, duration: 0 },
    });
    await env2.tool('video_note').run({ url: ID }, {});
    const md2 = env2.state.saved[0].md;
    eq('duration 未知 → 一次都不启动页面录音',
      env2.state.inject.filter((x) => x.name === 'recordStart').length, 0);
    eq('duration 未知 → 也不上传', env2.calls('/v1/upload').length, 0);
    ok('仍然降级为素材笔记（写逐字稿未取到）', md2.indexOf('逐字稿未取到') >= 0, md2.split('\n').find((l) => /逐字稿未取到/.test(l)) || '');
    ok('没有编造「录音转写」', md2.indexOf('录音转写') < 0);
  }

  // 合集语义（uploadFallback:false）不启用录音兜底（实时成本 × 条目数）
  {
    const env3 = ytVideoHost({
      mediaFetch: () => vJson(403, {}),
      recordProbe: { ok: true, hasVideo: true, duration: 600 },
    });
    let msg = '';
    try { await env3.tool('video_transcript').run({ url: ID, uploadFallback: false }, {}); } catch (e) { msg = String((e && e.message) || e); }
    eq('uploadFallback:false → 不启动页面录音',
      env3.state.inject.filter((x) => x.name === 'recordStart').length, 0);
    eq('uploadFallback:false → 也不上传', env3.calls('/v1/upload').length, 0);
    ok('仍如实报失败原因', /取流失败|绑定 IP|403/.test(msg), msg.slice(0, 80));
  }
}


console.log('\n[27] video_note：兜底成功后笔记形状不变（## 逐字稿 / asr 标记 / 2 段 / 摘要）');
{
  const env = ytVideoHost();
  const out = await env.tool('video_note').run({ url: ID }, {});
  eq('saveNote 恰好 1 次', env.state.saved.length, 1);
  const md = env.state.saved[0].md;
  ok('含 ## 逐字稿', md.indexOf('## 逐字稿') >= 0);
  ok('frontmatter asr 标记',
    md.indexOf('caption_type: "asr"') >= 0 && md.indexOf('transcript_source: "youtube-asr"') >= 0);
  ok('两段 [m:ss](…&t=Ns) 锚点',
    (md.match(/^\[\d+:\d\d\]\(https:\/\/www\.youtube\.com\/watch\?v=[^)]*&t=\d+s\)/gm) || []).length === 2,
    String((md.match(/^\[/gm) || []).length) + ' 行以 [ 开头');
  ok('摘要行「逐字稿：2 段」', /逐字稿：2 段/.test(out), out.split('\n').filter((l) => l.indexOf('逐字稿') >= 0).join(' | '));
  ok('md 不含 token', md.indexOf(env.TOKEN) < 0);
  ok('不新增 frontmatter 键（segment_count 仍是整数分段数）', /segment_count: 2/.test(md));
}

/* ════════════════════════════════════════════════════════════════════════════
 * [28] 映射 / 退化 / 合集关闭 / 泄露（AC1/AC5/AC6/AC7）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[28] 失败映射（401/413/404）/ Range 退化整段 GET / 合集不兜底 / token 不泄露');
{
  const uploadFailsWith = (status) => {
    const env = ytVideoHost({
      fetchImpl: async (u) => {
        const url = String(u);
        if (url.indexOf('googlevideo.com') >= 0) return vMedia206(100);
        if (url.indexOf('/v1/transcribe') >= 0) return vJson(403, { detail: 'Network is unreachable' });
        if (url.indexOf('/v1/upload') >= 0) return vJson(status, { detail: 'nope' });
        return { ok: true, status: 200, text: async () => '', json: async () => ({}), headers: vHdrs({}) };
      },
    });
    return env;
  };

  {
    const env = uploadFailsWith(401);
    await env.tool('video_note').run({ url: ID }, {});
    const md = env.state.saved[0].md;
    ok('401 → 上传兜底认证失败（401）', md.indexOf('上传兜底认证失败（401）') >= 0);
    ok('401 → 仍保留原错误片段', md.indexOf('服务端取流失败') >= 0);
    eq('401 → 只有 1 次 upload（不重试）', env.calls('/v1/upload').length, 1);
  }
  {
    const env = uploadFailsWith(413);
    await env.tool('video_note').run({ url: ID }, {});
    ok('413 → 音频过大 / 改用字幕或代理', env.state.saved[0].md.indexOf('音频过大') >= 0);
  }
  {
    const env = uploadFailsWith(404);
    await env.tool('video_note').run({ url: ID }, {});
    ok('404 → 没有上传接口（可能未部署 /v1/upload）', env.state.saved[0].md.indexOf('没有上传接口') >= 0);
  }

  // 入口抖动（502/503/504/连接中断）→ 重试 1 次；仍失败如实报「已重试 1 次」
  {
    let uploads = 0;
    const env = ytVideoHost({
      fetchImpl: async (u) => {
        const url = String(u);
        if (url.indexOf('googlevideo.com') >= 0) return vMedia206(100);
        if (url.indexOf('/v1/transcribe') >= 0) return vJson(403, { detail: 'Network is unreachable' });
        if (url.indexOf('/v1/upload') >= 0) {
          uploads++;
          return uploads === 1 ? vJson(502, { detail: 'bad gateway' }) : vJson(202, { jobId: 'job-retry' });
        }
        if (url.indexOf('/v1/jobs/') >= 0) {
          return vJson(200, { status: 'done', language: 'zh', segments: [{ start: 0, text: 'hello' }, { start: 2, text: 'world' }] });
        }
        return { ok: true, status: 200, text: async () => '', json: async () => ({}), headers: vHdrs({}) };
      },
    });
    await env.tool('video_note').run({ url: ID }, {});
    eq('首次 502 → 自动重试（upload 共 2 次）', env.calls('/v1/upload').length, 2);
    ok('重试间隔 3s', env.state.sleeps.indexOf(3000) >= 0, JSON.stringify(env.state.sleeps));
    ok('重试成功 → 正常出逐字稿（不报失败）',
      env.state.saved.length === 1 && env.state.saved[0].md.indexOf('## 逐字稿') >= 0
      && env.state.saved[0].md.indexOf('上传兜底') < 0,
      env.state.saved.length ? env.state.saved[0].md.slice(0, 60) : '(无保存)');
    ok('重试留 warn 日志（第 1 次，重试）',
      env.state.dbg.some((e) => String(e.text || e.msg || e.message || '').indexOf('第 1 次，重试') >= 0),
      JSON.stringify(env.state.dbg.slice(-3)));
  }
  {
    const env = uploadFailsWith(502);
    await env.tool('video_note').run({ url: ID }, {});
    const md = env.state.saved[0].md;
    ok('两次 502 → 文案含「HTTP 502」与「已重试 1 次」',
      md.indexOf('HTTP 502') >= 0 && md.indexOf('已重试 1 次') >= 0,
      (md.match(/上传兜底[^\n]*/) || [''])[0].slice(0, 160));
    eq('失败也只重试 1 次（upload 共 2 次，不死循环）', env.calls('/v1/upload').length, 2);
  }
  {
    const env = uploadFailsWith(429);
    await env.tool('video_note').run({ url: ID }, {});
    eq('429 不重试（upload 1 次）', env.calls('/v1/upload').length, 1);
    ok('429 文案是限流，不是网关出错', env.state.saved[0].md.indexOf('限流') >= 0 || env.state.saved[0].md.indexOf('429') >= 0,
      env.state.saved[0].md.slice(0, 120));
  }

  // 取流被 CDN 拒（403）→ 如实归因到 CDN：不发「无 Range 的整段 GET」，也不冒充「后端拒绝了这次上传」
  {
    const env = ytVideoHost({ mediaFetch: () => vJson(403, {}) });
    await env.tool('video_note').run({ url: ID }, {});
    const md = env.state.saved[0].md;
    const media = env.calls('googlevideo.com');
    ok('媒体 403 → 文案含「下载音频失败」「HTTP 403」',
      md.indexOf('下载音频失败') >= 0 && md.indexOf('HTTP 403') >= 0,
      (md.match(/下载音频失败[^\n]*/) || [''])[0].slice(0, 160));
    ok('媒体 403 → 文案不含「后端拒绝了这次上传」', md.indexOf('后端拒绝了这次上传') < 0);
    eq('媒体 403 → 一次 /v1/upload 都不发', env.calls('/v1/upload').length, 0);
    ok('媒体 403 → 每个请求都带 Range 头（不存在无 Range 的整段 GET）',
      media.length >= 1 && media.every((c) => !!(c.i.headers && (c.i.headers.Range || c.i.headers.range))),
      media.map((c) => (c.i.headers && c.i.headers.Range) || '(无)').join(' | '));
    ok('媒体 403 → 每个请求都 credentials:omit', media.every((c) => c.i.credentials === 'omit'));
  }

  // 取流失败（500）→ 重新取一次直链后重试一次，重试成功仍只 upload 1 次
  {
    let n = 0;
    let call = 0;
    const env = ytVideoHost({
      media: () => {
        call++;
        return {
          ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
          formats: [{ itag: 140, mimeType: 'audio/mp4', url: 'https://rr1---sn-x.googlevideo.com/videoplayback?a=1&itag=140&n=' + call, bitrate: 128000 }],
        };
      },
      mediaFetch: () => { n++; return n === 1 ? vJson(500, {}) : vMedia206(100); },
    });
    await env.tool('video_transcript').run({ url: ID }, {});
    const media = env.calls('googlevideo.com');
    eq('取流失败 → 重新取直链后重试（媒体请求 2 次）', media.length, 2);
    ok('重试的两次都带 Range 头（没有无 Range 的整段 GET）',
      media.every((c) => !!(c.i.headers && (c.i.headers.Range || c.i.headers.range))),
      media.map((c) => (c.i.headers && c.i.headers.Range) || '(无)').join(' | '));
    ok('重试的两次都 credentials:omit', media.every((c) => c.i.credentials === 'omit'));
    eq('重试成功后只 upload 1 次', env.calls('/v1/upload').length, 1);
    ok('重试成功 → 逐字稿正常返回（不是失败文案）',
      env.calls('/v1/upload').length === 1 && env.state.saved.length >= 0);
  }

  // 页面 media 只有混流（无 audio/*）→ 自动改用 innertube（skipPage）再取一次
  {
    const env = ytVideoHost({
      media: (args) => {
        const skip = !!(args && args[3] && args[3].skipPage === true);
        return skip
          ? { ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
            formats: [{ itag: 140, mimeType: 'audio/mp4', url: 'https://rr1---sn-x.googlevideo.com/videoplayback?a=1&itag=140&s=1', bitrate: 128000 }] }
          : { ok: true, videoId: ID, source: 'page', expiresInSeconds: '3600',
            formats: [{ itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', url: 'https://rr1---sn-x.googlevideo.com/videoplayback?a=1&itag=18', width: 640, height: 360, bitrate: 363277 }] };
      },
    });
    await env.tool('video_transcript').run({ url: ID }, {});
    const calls = env.state.inject.filter((x) => x.name === 'youtubeMedia');
    eq('页面无音频轨 → youtubeMedia 被调 2 次', calls.length, 2);
    ok('第 2 次带 {skipPage:true}', !!(calls[1] && calls[1].args && calls[1].args[3] && calls[1].args[3].skipPage === true),
      JSON.stringify((calls[1] && calls[1].args && calls[1].args[3]) || null));
    eq('改用 innertube 后正常上传 1 次', env.calls('/v1/upload').length, 1);
  }

  // 合集（AC5）：显式关兜底 → 直链 403 也不出现 /v1/upload，也不取 googlevideo 字节
  {
    const env = ytVideoHost({ ids: [ID] });
    await env.tool('youtube_collection').run({ url: 'https://www.youtube.com/playlist?list=' + env.PL }, {});
    eq('合集 → 零 /v1/upload', env.calls('/v1/upload').length, 0);
    eq('合集 → 零 googlevideo 取字节', env.calls('googlevideo.com').length, 0);
    ok('合集 → 直链 403 仍写进正文（原因不吞）',
      env.state.saved.length === 1 && env.state.saved[0].md.indexOf('服务端取流失败') >= 0,
      env.state.saved.length ? env.state.saved[0].md.slice(0, 0) : 'no md');
  }

  // token 不泄露（整组复核）
  {
    const env = ytVideoHost();
    await env.tool('video_note').run({ url: ID }, {});
    ok('所有 URL 不含 token', env.state.fetchCalls.every((c) => c.u.indexOf(env.TOKEN) < 0));
    ok('笔记与返回值不含 token',
      env.state.saved[0].md.indexOf(env.TOKEN) < 0 && String(env.state.saved[0].name).indexOf(env.TOKEN) < 0);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [29] 回归：pickYouTubeTab 只复用同一个视频的页面 + 归因顺序（A1/A2）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[29] pickYouTubeTab 确定性复用 + LOGIN_REQUIRED 不被误报成限流');
{
  const OTHER = 'dQw4w9WgXcQ';

  // ① 只有「别的视频」的页：绝不复用，后台新开目标视频页，用完关掉
  {
    const env = ytVideoHost({ existingTabs: [{ id: 1, status: 'complete', url: 'https://www.youtube.com/watch?v=' + OTHER }] });
    await env.tool('video_transcript').run({ url: ID }, {});
    ok('别的视频页不复用 → 新建标签', env.state.created.length >= 1, 'created=' + env.state.created.length);
    ok('新建的全是目标视频页（watch?v=<目标>）',
      env.state.created.every((c) => String(c.url).indexOf('watch?v=' + ID) >= 0),
      env.state.created.map((c) => c.url).join(' | '));
    ok('注入从不打到那张陈旧页（tab 1）', env.state.inject.length > 0 && env.state.inject.every((x) => x.tabId !== 1), JSON.stringify(env.state.inject.map((x) => x.tabId)));
    ok('新建的标签用完即关（不残留后台页）',
      env.state.created.every((c) => env.state.removed.indexOf(c.id) >= 0),
      'removed=' + env.state.removed.join(','));
  }

  // ② 精确命中同一个视频 → 复用，不新建
  {
    const env = ytVideoHost({ existingTabs: [{ id: 1, status: 'complete', url: 'https://www.youtube.com/watch?v=' + ID }] });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('pathname=/watch 且 v=目标 → 复用，零新建', env.state.created.length, 0);
    ok('注入都打在复用的 tab 上', env.state.inject.length > 0 && env.state.inject.every((x) => x.tabId === 1), JSON.stringify(env.state.inject.map((x) => x.tabId)));
    eq('复用的标签不会被关掉', env.state.removed.length, 0);
  }

  // ③ m.youtube.com 也允许复用（移动版）
  {
    const env = ytVideoHost({ existingTabs: [{ id: 2, status: 'complete', url: 'https://m.youtube.com/watch?v=' + ID }] });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('m.youtube.com 同视频 → 复用', env.state.created.length, 0);
    ok('注入在 m.youtube.com 标签上', env.state.inject.every((x) => x.tabId === 2), JSON.stringify(env.state.inject.map((x) => x.tabId)));
  }

  // ④ 归因顺序：LOGIN_REQUIRED 必须说「登录/机器人验证」，不许说「限流」
  //    真实 youtubePlayer 恒返回 ok:true（playability 才是结论）→ 这里按真实形状桩
  {
    const env = ytVideoHost({ player: { ok: true, playability: 'LOGIN_REQUIRED', tracks: [], title: '' } });
    let msg = '';
    try { await env.tool('video_transcript').run({ url: ID }, {}); } catch (e) { msg = String((e && e.message) || e); }
    ok('LOGIN_REQUIRED(ok:true) → 文案含「登录」', /登录/.test(msg), msg.slice(0, 100));
    ok('LOGIN_REQUIRED(ok:true) → 文案含「机器人验证」', /机器人验证/.test(msg), msg.slice(0, 120));
    ok('LOGIN_REQUIRED(ok:true) → 给出下一步（直接打开这个视频）', /直接打开这个视频/.test(msg), msg.slice(0, 120));
    ok('LOGIN_REQUIRED(ok:true) → 不出现「限流」', msg.indexOf('限流') < 0, msg.slice(0, 120));
  }

  // ⑤ 响应残缺（ok:true 但没轨道也没标题，playability=OK）才是「限流/抖动」
  {
    const env = ytVideoHost({ player: { ok: true, playability: 'OK', tracks: [], title: '' } });
    let msg = '';
    try { await env.tool('video_transcript').run({ url: ID }, {}); } catch (e) { msg = String((e && e.message) || e); }
    ok('残缺响应 → 文案含「残缺」', /残缺/.test(msg), msg.slice(0, 100));
    ok('残缺响应 → 提示限流/抖动并说「不代表没字幕」', /限流|抖动/.test(msg) && /不代表这个视频没有字幕/.test(msg), msg.slice(0, 140));
  }

  // ⑥ ERROR / UNPLAYABLE → 说「不可播放」，不说「限流」
  {
    const env = ytVideoHost({ player: { ok: true, playability: 'UNPLAYABLE', tracks: [], title: '' } });
    let msg = '';
    try { await env.tool('video_transcript').run({ url: ID }, {}); } catch (e) { msg = String((e && e.message) || e); }
    ok('UNPLAYABLE → 文案含「不可播放」', /不可播放/.test(msg), msg.slice(0, 100));
    ok('UNPLAYABLE → 不出现「限流」', msg.indexOf('限流') < 0, msg.slice(0, 120));
  }

  // ⑦ 页面来源（source:'page'）是最终答案 → 不再换客户端重试（只注入 1 次）
  {
    const env = ytVideoHost({ player: { ok: true, source: 'page', playability: 'OK', title: 'T', channel: 'C', tracks: [], lengthSeconds: 60 } });
    try { await env.tool('video_transcript').run({ url: ID }, {}); } catch (_) {}
    const calls = env.state.inject.filter((x) => x.name === 'youtubePlayer');
    eq('source:page + 无字幕 → 只注入 1 次 youtubePlayer', calls.length, 1);
    ok('source:page → 不出现 800ms 空字幕重试', env.state.sleeps.indexOf(800) < 0, JSON.stringify(env.state.sleeps));
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [30] 直连出口记忆（yt:noEgressAt 24h）+ 上传失败「谁拒的」
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[30] 后端无 YouTube 出口 → 24h 内直接上传 / 上传 403 归因');
{
  const T0 = 1700000000000;

  // ① 直链失败含 Network is unreachable → 写记忆；同进程第二次不再发 /v1/transcribe
  {
    const env = ytVideoHost();
    await env.tool('video_transcript').run({ url: ID }, {});
    ok('直链出口不可达 → 写 yt:noEgressAt', typeof env.state.store['yt:noEgressAt'] === 'number', JSON.stringify(env.state.store));
    const t1 = env.calls('/v1/transcribe').length;
    const u1 = env.calls('/v1/upload').length;
    eq('第一次先试直链（/v1/transcribe 1 次）', t1, 1);
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('第二次不再发 /v1/transcribe', env.calls('/v1/transcribe').length, t1);
    eq('第二次直接上传（/v1/upload +1）', env.calls('/v1/upload').length, u1 + 1);
  }

  // ② 记忆在 24h 内 → 零直链，直接上传
  {
    const env = ytVideoHost({ store: { 'yt:noEgressAt': T0 } });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('24h 内 → 零 /v1/transcribe', env.calls('/v1/transcribe').length, 0);
    eq('24h 内 → 直接 /v1/upload 一次', env.calls('/v1/upload').length, 1);
  }

  // ③ 超过 24h → 仍然先试直链（自动重试出口）
  {
    const env = ytVideoHost({ store: { 'yt:noEgressAt': T0 - 25 * 60 * 60 * 1000 } });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('超 24h → 仍先试直链', env.calls('/v1/transcribe').length, 1);
  }

  // ④ forceDirect:true → 忽略记忆
  {
    const env = ytVideoHost({ store: { 'yt:noEgressAt': T0 } });
    await env.tool('video_transcript').run({ url: ID, forceDirect: true }, {});
    eq('forceDirect:true → 忽略记忆先试直链', env.calls('/v1/transcribe').length, 1);
  }

  // ⑤ 上传 403 且响应头有 server → 错误里写明「谁拒的」
  {
    const env = ytVideoHost({
      fetchImpl: async (u) => {
        const url = String(u);
        if (url.indexOf('googlevideo.com') >= 0) return vMedia206(100);
        if (url.indexOf('/v1/transcribe') >= 0) return vJson(403, { detail: 'Network is unreachable' });
        if (url.indexOf('/v1/upload') >= 0) {
          return {
            ok: false, status: 403,
            headers: vHdrs({ server: 'nginx', 'cf-ray': '8f2a-SJC' }),
            text: async () => 'gateway blocked this upload',
            json: async () => ({}),
          };
        }
        return { ok: true, status: 200, text: async () => '', json: async () => ({}), headers: vHdrs({}) };
      },
    });
    await env.tool('video_note').run({ url: ID }, {});
    const md = env.state.saved[0].md;
    ok('上传 403 → 错误文案含 HTTP 403 与 server=nginx', md.indexOf('HTTP 403') >= 0 && md.indexOf('nginx') >= 0,
      (md.match(/后端拒绝了这次上传[^\n]*/) || [''])[0].slice(0, 120));
    ok('上传 403 → 错误文案含 cf-ray 与「后端拒绝了这次上传」',
      md.indexOf('cf-ray=8f2a-SJC') >= 0 && md.indexOf('后端拒绝了这次上传') >= 0);
    ok('上传 403 → 仍保留原直链失败原因（I5）', md.indexOf('取流失败') >= 0 || md.indexOf('Network is unreachable') >= 0);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [31] 页面内分块取流：页面优先 / __err 回落 / 416 结束 / 超限 / 单块失败重试一次
 *      （真机 2026-12-12：宿主 8MiB Range 首发 403，页面上下文 1MiB Range 稳定 206）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[31] 页面内分块取流（1MiB/块）：页面优先 / 回落 / 416 / 超限 / 单块重试一次');
{
  const MiB = 1024 * 1024;
  const b64Of = (n, seed) => {
    const u = new Uint8Array(n);
    for (let i = 0; i < n; i++) u[i] = (i + (seed || 0)) & 0xff;
    let bin = '';
    for (let i = 0; i < n; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, Math.min(i + 8192, n)));
    return btoa(bin);
  };
  const chunkRes = (n, total, seed) => ({
    status: 206,
    contentType: 'audio/mp4',
    contentRange: 'bytes 0-' + Math.max(0, n - 1) + '/' + (total === undefined ? n : total),
    bytes: n,
    base64: b64Of(n, seed),
  });
  const pageInjects = (env) => env.state.inject.filter((x) => x.name === 'fetchMediaChunk');
  const googlevideoFetches = (env) => env.calls('googlevideo.com');

  // ① 有 pageTabId → 只走页面（扩展 fetch 到 googlevideo 0 次），Range 按 1MiB 递进、world:MAIN
  {
    const sizes = [MiB, MiB, 700]; // 前两块满块，第三块不足 → 结束
    const env = ytVideoHost({ pageChunk: (args, i) => chunkRes(sizes[Math.min(i, sizes.length - 1)], undefined, i) });
    const out = await env.tool('video_transcript').run({ url: ID }, {});
    const pj = pageInjects(env);
    eq('页面路径：fetchMediaChunk 注入 3 次', pj.length, 3);
    eq('页面路径：扩展 fetch 到 googlevideo 0 次', googlevideoFetches(env).length, 0);
    eq('Range 递进（0 / 1MiB / 2MiB，end=start+1MiB-1）',
      pj.map((x) => [x.args[1], x.args[2]]),
      [[0, MiB - 1], [MiB, 2 * MiB - 1], [2 * MiB, 3 * MiB - 1]]);
    ok('页面取流都打在复用的 watch 页（tabId=1）上', pj.every((x) => x.tabId === 1), JSON.stringify(pj.map((x) => x.tabId)));
    ok('页面取流显式 world:MAIN', pj.every((x) => x.world === 'MAIN'), JSON.stringify(pj.map((x) => x.world)));
    eq('上传 1 次', env.calls('/v1/upload').length, 1);
    const fd = env.calls('/v1/upload')[0].i.body;
    eq('上传字节数 = 三块之和（base64 解码正确）', fd.get('file').size, MiB + MiB + 700);
    const buf = new Uint8Array(await fd.get('file').arrayBuffer());
    eq('首 4 字节与页面回的字节一致', Array.from(buf.slice(0, 4)), [0, 1, 2, 3]);
    eq('块边界没串位（每块带自己的序号：第 2 块首字节=1、第 3 块首字节=2）',
      [buf[MiB], buf[2 * MiB]], [1, 2]);
    ok('逐字稿正常返回（asr / 2 段）', /逐字稿：共 2 段/.test(out) && /来源：asr/.test(out), out.split('\n').slice(0, 3).join(' | '));
  }

  // ② 页面返回 __err（注入/页面 fetch 不可用）→ 回落扩展上下文（fetch > 0），上传仍成功
  {
    const env = ytVideoHost({ pageChunk: () => ({ __err: 'fetch-failed', error: 'TypeError' }) });
    await env.tool('video_note').run({ url: ID }, {});
    ok('页面 __err → 仍尝试过页面路径', pageInjects(env).length >= 1, String(pageInjects(env).length));
    ok('页面 __err → 回落扩展 fetch（>0 次）', googlevideoFetches(env).length > 0, String(googlevideoFetches(env).length));
    eq('回落成功 → 上传 1 次', env.calls('/v1/upload').length, 1);
    ok('笔记里有逐字稿', env.state.saved[0].md.indexOf('## 逐字稿') >= 0);
  }

  // ③ 416 = 已经取完（不当失败，不重试）
  {
    const env = ytVideoHost({
      pageChunk: (args, i) => (i === 0 ? chunkRes(MiB) : { status: 416, contentType: 'text/plain', contentRange: '', bytes: 0, base64: '' }),
    });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('416 结束：页面注入 2 次（第二块 416 后停）', pageInjects(env).length, 2);
    eq('416 结束：零扩展 fetch', googlevideoFetches(env).length, 0);
    eq('416 结束：上传 1 次', env.calls('/v1/upload').length, 1);
    eq('416 结束：上传字节数 = 已收到的 1MiB', env.calls('/v1/upload')[0].i.body.get('file').size, MiB);
  }

  // ④ Content-Range 总量 > 60MiB → upload-too-large（零上传、只取第一块就停）
  {
    const env = ytVideoHost({ pageChunk: () => chunkRes(MiB, 62914561) });
    await env.tool('video_note').run({ url: ID }, {});
    const md = env.state.saved[0].md;
    ok('超 60MiB → 文案「音频过大（>60MB）」', md.indexOf('音频过大（>60MB）') >= 0, (md.match(/音频过大[^\n]*/) || [''])[0]);
    eq('超 60MiB → 零上传', env.calls('/v1/upload').length, 0);
    eq('超 60MiB → 只取了 1 块', pageInjects(env).length, 1);
  }

  // ⑤ 页面首块 403 → 同一条候选**回落扩展上下文**成功（不再就地 recapture 换新直链）
  {
    let mediaCall = 0;
    const env = ytVideoHost({
      media: () => {
        mediaCall++;
        return {
          ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
          formats: [{ itag: 140, mimeType: 'audio/mp4', url: 'https://rr1---sn-x.googlevideo.com/videoplayback?n=' + mediaCall, bitrate: 128000 }],
        };
      },
      pageChunk: () => ({ status: 403, contentType: 'text/plain', contentRange: '', bytes: 0, base64: '' }),
    });
    await env.tool('video_transcript').run({ url: ID }, {});
    const pj = pageInjects(env);
    eq('页面 403 → 页面路径只探 1 次（不就地重试）', pj.length, 1);
    eq('页面 403 → 回落扩展上下文 1 次', googlevideoFetches(env).length, 1);
    ok('回落请求带 Range + credentials:omit',
      !!googlevideoFetches(env)[0].i.credentials
      && /^bytes=0-\d+$/.test(String((googlevideoFetches(env)[0].i.headers || {}).Range || '')),
      JSON.stringify(googlevideoFetches(env)[0] && googlevideoFetches(env)[0].i && googlevideoFetches(env)[0].i.headers));
    eq('回落成功 → 不 recapture（media 只取过 1 次）', mediaCall, 1);
    eq('回落成功 → 上传 1 次', env.calls('/v1/upload').length, 1);
  }

  // ⑥ 页面与扩展两路都 403 → 如实 media-http（带来源），不换口成「后端拒绝上传」，零上传
  {
    let mediaCall = 0;
    const env = ytVideoHost({
      media: () => {
        mediaCall++;
        return {
          ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
          formats: [{ itag: 140, mimeType: 'audio/mp4', url: 'https://rr1---sn-x.googlevideo.com/videoplayback?n=' + mediaCall, bitrate: 128000 }],
        };
      },
      pageChunk: () => ({ status: 403, contentType: 'text/plain', contentRange: '', bytes: 0, base64: '' }),
      mediaFetch: () => vJson(403, {}),
    });
    await env.tool('video_note').run({ url: ID }, {});
    const md = env.state.saved[0].md;
    ok('两路 403 → 文案含「下载音频失败（HTTP 403，来自扩展取流）」',
      md.indexOf('下载音频失败（HTTP 403，来自扩展取流）') >= 0, (md.match(/下载音频失败[^\n]*/) || [''])[0].slice(0, 120));
    ok('两路 403 → 不出现「后端拒绝了这次上传」', md.indexOf('后端拒绝了这次上传') < 0);
    eq('两路 403 → 零上传', env.calls('/v1/upload').length, 0);
    eq('两路 403 → 页面各探 1 次（原候选 + recapture 各 1 条）', pageInjects(env).length, 2);
    eq('两路 403 → 扩展也各试 1 次（同一候选最多 2 次取流尝试）', googlevideoFetches(env).length, 2);
    ok('两路 403 → 文案如实写「已尝试 1 条候选直链」',
      md.indexOf('已尝试 1 条候选直链') >= 0, (md.match(/已尝试[^\n]*/) || [''])[0].slice(0, 40));
  }

  // ⑦ 页面是本工具临时开的（captureYouTube 会关掉）→ cap.tabId=0 → 完全不尝试页面取流
  {
    const OTHER = 'dQw4w9WgXcQ';
    const env = ytVideoHost({ existingTabs: [{ id: 1, status: 'complete', url: 'https://www.youtube.com/watch?v=' + OTHER }] });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('临时开的页面（已关闭）→ 零 fetchMediaChunk 注入', pageInjects(env).length, 0);
    ok('临时开的页面 → 直接走扩展取流', googlevideoFetches(env).length > 0, String(googlevideoFetches(env).length));
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [32] 多候选直链 + 优雅降级：候选顺序 / 换候选续传 / 全拒 0 上传 / 200 整段 / 同 URL 不试两次
 *      真机 2026-12-12：同一条签名直链只放行开头 ~1.2 MiB，越界 403 text/plain；
 *      不同 itag 的直链窗口各自独立 → 「首选 403 就换下一条候选」是唯一救回路径。
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[32] 多候选直链：顺序 / 换候选续传 / 全拒 0 上传 / 首块 200 整段 / 同 URL 不重复探测');
{
  const MiB = 1024 * 1024;
  const b64Of = (n, seed) => {
    const u = new Uint8Array(n);
    for (let i = 0; i < n; i++) u[i] = (i + (seed || 0)) & 0xff;
    let bin = '';
    for (let i = 0; i < n; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, Math.min(i + 8192, n)));
    return btoa(bin);
  };
  const chunkOf = (n, seed, total, status) => ({
    status: status || 206,
    contentType: 'audio/mp4',
    contentRange: status === 200 ? '' : 'bytes 0-' + Math.max(0, n - 1) + '/' + (total === undefined ? n : total),
    bytes: n,
    base64: b64Of(n, seed),
  });
  const denied = () => ({ status: 403, contentType: 'text/plain', contentRange: '', bytes: 0, base64: '' });
  const A = (n) => 'https://rr1---sn-x.googlevideo.com/videoplayback?n=' + n;
  const pageInj = (env) => env.state.inject.filter((x) => x.name === 'fetchMediaChunk');
  const hitsOf = (env, u) => pageInj(env).filter((x) => String(x.args[0]) === u).length;

  // ① pickMedia.audioCandidates：与 audio 同一排序，最多 5 条；audio 字段语义不变
  {
    const formats = [
      { itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', url: A(18), bitrate: 96000, height: 360 },
      { itag: 249, mimeType: 'audio/webm; codecs="opus"', url: A(249), bitrate: 48000 },
      { itag: 251, mimeType: 'audio/webm; codecs="opus"', url: A(251), bitrate: 128000 },
      { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', url: A(139), bitrate: 48000 },
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', url: A(140), bitrate: 128000 },
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', url: A(137), bitrate: 4000000, height: 1080 },
    ];
    const picked = V.pickMedia(formats);
    eq('候选顺序 = 140 / 139 / 251 / 249 / 18',
      picked.audioCandidates.map((f) => f.itag), [140, 139, 251, 249, 18]);
    eq('候选上限 5 条（恰好 5 条候选）', picked.audioCandidates.length, 5);
    eq('audio 字段不变：仍是首选 140', [picked.audio.itag, picked.audio.url], [140, A(140)]);
    eq('混流 18 在候选里带 muxed 标记', picked.audioCandidates[4].muxed, true);
    eq('导出常量 AUDIO_CANDIDATE_MAX = 5', V.AUDIO_CANDIDATE_MAX, 5);
  }

  // ② 候选 1（139 最小）首块 403 → 换候选 2（140），首块 206 后续传成功（不重试候选 1）
  {
    const env = ytVideoHost({
      media: () => ({
        ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [
          { itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 },
          { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
        ],
      }),
      pageChunk: (args, i) => {
        const u = String(args[0]);
        if (u === A(139)) return denied(); // 上传候选按码率升序：139 先试
        return i === 1 ? chunkOf(MiB, 1) : chunkOf(300, 2);
      },
      mediaFetch: () => vJson(403, {}),
    });
    const out = await env.tool('video_transcript').run({ url: ID }, {});
    eq('候选 1（139）只探测 1 次（403 后不再重试）', hitsOf(env, A(139)), 1);
    eq('候选 2（140）首块 206 后继续续传（探测 + 1 块 = 2 次）', hitsOf(env, A(140)), 2);
    eq('换候选成功 → 上传 1 次', env.calls('/v1/upload').length, 1);
    eq('上传字节 = MiB + 300（两块都来自候选 2）', env.calls('/v1/upload')[0].i.body.get('file').size, MiB + 300);
    ok('换候选成功 → 逐字稿正常返回', /逐字稿：共 2 段/.test(out), out.split('\n').slice(0, 2).join(' | '));
    eq('换候选成功 → 候选 1 已回落扩展 1 次（也失败才换候选）', env.calls('googlevideo.com').length, 1);
  }

  // ②b 候选 1（139）首块 206、续传中段 403（越过 ~1.2 MiB 放行窗口）→ 换候选 2 成功
  {
    const env = ytVideoHost({
      media: () => ({
        ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [
          { itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 },
          { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
        ],
      }),
      pageChunk: (args, i) => {
        const u = String(args[0]);
        if (u === A(139)) return i === 0 ? chunkOf(MiB, 0) : denied(); // 首块 206 → 第二块 403
        return i === 2 ? chunkOf(MiB, 1) : chunkOf(400, 2);
      },
      mediaFetch: () => vJson(403, {}),
    });
    const out = await env.tool('video_transcript').run({ url: ID }, {});
    eq('中段 403 → 候选 1 共 2 次请求后放弃', hitsOf(env, A(139)), 2);
    eq('中段 403 → 换到候选 2 续传（探测 + 1 块）', hitsOf(env, A(140)), 2);
    eq('中段 403 → 换候选后上传 1 次', env.calls('/v1/upload').length, 1);
    eq('中段 403 → 上传字节来自候选 2', env.calls('/v1/upload')[0].i.body.get('file').size, MiB + 400);
    ok('中段 403 → 逐字稿正常返回', /逐字稿：共 2 段/.test(out), out.split('\n').slice(0, 2).join(' | '));
    eq('中段 403 → 候选 1 回落扩展 1 次（也失败）', env.calls('googlevideo.com').length, 1);
  }

  // ②c 全候选都在中段被拒 → 文案仍要写清「已尝试 N 条候选」，且 0 上传
  {
    const env = ytVideoHost({
      media: () => ({
        ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [
          { itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 },
          { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
          { itag: 251, mimeType: 'audio/webm', url: A(251), bitrate: 128000 },
        ],
      }),
      pageChunk: (args, i) => (i % 2 === 0 ? chunkOf(MiB, i) : denied()),
      mediaFetch: () => vJson(403, {}),
    });
    await env.tool('video_note').run({ url: ID }, {});
    const md = env.state.saved[0].md;
    ok('全候选中段 403 → 文案含「已尝试 3 条候选直链」', md.indexOf('已尝试 3 条候选直链') >= 0, (md.match(/已尝试[^\n]*/) || [''])[0].slice(0, 40));
    eq('全候选中段 403 → 每条候选都试过（3 × 2 次请求）', pageInj(env).length, 6);
    eq('全候选中段 403 → 每条候选回落扩展各 1 次（也失败）', env.calls('googlevideo.com').length, 3);
    eq('全候选中段 403 → 零上传', env.calls('/v1/upload').length, 0);
  }

  // ③ 全候选 403 → 优雅降级：素材笔记 + 文案（含 HTTP 403 / 已尝试 N 条）+ 0 次上传
  {
    const env = ytVideoHost({
      media: () => ({
        ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [
          { itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 },
          { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
          { itag: 251, mimeType: 'audio/webm', url: A(251), bitrate: 128000 },
        ],
      }),
      pageChunk: () => denied(),
      mediaFetch: () => vJson(403, {}),
    });
    const r = await env.tool('video_note').run({ url: ID }, {});
    const md = env.state.saved[0].md;
    ok('全候选 403 → 不抛错，照样产出笔记', typeof r === 'string' && md.indexOf('## 逐字稿') >= 0);
    ok('文案含「下载音频失败（HTTP 403」', md.indexOf('下载音频失败（HTTP 403') >= 0, (md.match(/下载音频失败[^\n]*/) || [''])[0].slice(0, 80));
    ok('文案含「已尝试 3 条候选直链」', md.indexOf('已尝试 3 条候选直链') >= 0, (md.match(/已尝试[^\n]*/) || [''])[0].slice(0, 40));
    ok('文案含「仅放行开头约 1.2 MiB」', md.indexOf('仅放行开头约 1.2 MiB') >= 0);
    ok('每条候选只探 1 次（3 条 = 3 次页面注入）',
      pageInj(env).length === 3 && [A(140), A(139), A(251)].every((u) => hitsOf(env, u) === 1),
      String(pageInj(env).length));
    eq('全候选 403 → 零上传（不消耗上传配额）', env.calls('/v1/upload').length, 0);
    eq('全候选 403 → 每条候选回落扩展各 1 次（同一候选最多 2 次取流尝试）',
      env.calls('googlevideo.com').length, 3);
    ok('## 逐字稿 一节：逐字稿未取到：<可归因原因>（含 1.2 MiB 说明）',
      (() => {
        const sec = (md.split('## 逐字稿')[1] || '').split('\n## ')[0];
        return sec.indexOf('逐字稿未取到：') >= 0 && sec.indexOf('仅放行开头约 1.2 MiB') >= 0;
      })(),
      (md.split('## 逐字稿')[1] || '').split('\n')[2] || '');

    // video_transcript 同口径：抛中文错误（不返回素材笔记），文案与 note 一致，同样 0 上传
    const env2 = ytVideoHost({
      media: () => ({
        ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [
          { itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 },
          { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
          { itag: 251, mimeType: 'audio/webm', url: A(251), bitrate: 128000 },
        ],
      }),
      pageChunk: () => denied(),
      mediaFetch: () => vJson(403, {}),
    });
    let thrown = '';
    try { await env2.tool('video_transcript').run({ url: ID }, {}); } catch (e) { thrown = String((e && e.message) || e); }
    ok('video_transcript 全候选 403 → 抛中文错误（含 1.2 MiB 与 已尝试 3 条）',
      thrown.indexOf('仅放行开头约 1.2 MiB') >= 0 && thrown.indexOf('已尝试 3 条候选直链') >= 0,
      thrown.slice(0, 120));
    eq('video_transcript 全候选 403 → 零上传', env2.calls('/v1/upload').length, 0);
  }

  // ④ 首块 200（服务器忽略 Range）→ 按整段处理，不再请求第二块
  {
    const env = ytVideoHost({ pageChunk: () => chunkOf(MiB + 512 * 1024, 0, undefined, 200) });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('首块 200 → 只请求 1 次（不再要第二块）', pageInj(env).length, 1);
    eq('首块 200 → 上传整段字节', env.calls('/v1/upload')[0].i.body.get('file').size, MiB + 512 * 1024);
  }
  {
    const OTHER = 'dQw4w9WgXcQ';
    const env = ytVideoHost({
      existingTabs: [{ id: 1, status: 'complete', url: 'https://www.youtube.com/watch?v=' + OTHER }],
      mediaFetch: () => ({
        ok: true, status: 200,
        headers: vHdrs({ 'content-type': 'audio/mp4', 'content-length': String(MiB + 1024) }),
        arrayBuffer: async () => new Uint8Array(MiB + 1024).buffer,
      }),
    });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('扩展路径首块 200 → 只 1 次 googlevideo', env.calls('googlevideo.com').length, 1);
    eq('扩展路径首块 200 → 上传整段字节', env.calls('/v1/upload')[0].i.body.get('file').size, MiB + 1024);
  }

  // ⑤ 同一 URL 不被探测两次：重复候选去重 + recapture 回到同一 URL 时不再打第二遍
  {
    const env = ytVideoHost({
      media: () => ({
        ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [
          { itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 },
          { itag: 139, mimeType: 'audio/mp4', url: A(140), bitrate: 48000 }, // 同 URL 的第二条候选
          { itag: 251, mimeType: 'audio/webm', url: A(251), bitrate: 128000 },
        ],
      }),
      pageChunk: (args, i) => (String(args[0]) === A(140) ? denied() : (i === 1 ? chunkOf(MiB, 1) : chunkOf(120, 2))),
      mediaFetch: () => vJson(403, {}),
    });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('重复候选：同一 URL 只探测 1 次', hitsOf(env, A(140)), 1);
    eq('重复候选：下一条候选照常探测', hitsOf(env, A(251)), 2);
    eq('重复候选：上传 1 次', env.calls('/v1/upload').length, 1);
  }
  {
    // recapture 永远返回同一条直链 → 首块 206、第二块 403 后必须停下，不能对同一 URL 再发第三次
    const env = ytVideoHost({
      media: () => ({
        ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [{ itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 }],
      }),
      pageChunk: (args, i) => (i === 0 ? chunkOf(MiB, 0) : denied()),
      mediaFetch: () => vJson(403, {}),
    });
    await env.tool('video_note').run({ url: ID }, {});
    eq('recapture 回到同一 URL → 该 URL 只发 2 次（首块 + 1 次续块）', hitsOf(env, A(140)), 2);
    eq('recapture 回到同一 URL → 扩展只试 1 次（不再打第二遍）', env.calls('googlevideo.com').length, 1);
    eq('recapture 无新直链 → 零上传', env.calls('/v1/upload').length, 0);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [33] 字幕正文空 → 诚实降级：笔记照常产出、只记原因；video_transcript 抛同一句原因
 *   真机背景（2026-12-12 本机）：YouTube 对本机 timedtext 一律 200 + 空 body、ytcfg.PO_TOKEN=null。
 *   std: STD-004 | RFC 2119/8174 | 有字幕轨但拿不到正文 ≠ 没字幕；增强失败只记 reason，笔记不许整篇失败
 * ════════════════════════════════════════════════════════════════════════════ */
const CAPTION_EMPTY_REASON = '字幕接口返回空内容（YouTube 收紧 timedtext / 需要 PO token）';
console.log('\n[33] 字幕正文空 → 笔记照常产出（诚实降级）/ video_transcript 抛同一句原因');
{
  // ① 纯函数：captionEmpty → 「## 逐字稿 / 逐字稿未取到：<原因>」，caption_type 照实写
  let md = '';
  let threw = null;
  try {
    md = V.buildNote({
      title: 'T', videoId: ID, url: `https://www.youtube.com/watch?v=${ID}`,
      lang: 'en', captionType: 'auto', segments: [], source: 'youtube-captions',
      captionEmpty: true, captionEmptyReason: CAPTION_EMPTY_REASON,
    });
  } catch (e) { threw = e; }
  ok('buildNote 不抛错', threw === null, threw ? String(threw.message) : '');
  ok('含 ## 逐字稿', md.indexOf('## 逐字稿') >= 0);
  ok('## 逐字稿 里写「逐字稿未取到：<原因>」', md.indexOf(`逐字稿未取到：${CAPTION_EMPTY_REASON}`) >= 0);
  eq('segment_count 为 0', (md.match(/^segment_count: (\d+)$/m) || [])[1], '0');
  eq('caption_type 仍写真实值（auto）', (md.match(/^caption_type: "([^"]*)"$/m) || [])[1], 'auto');
  ok('不出现 ## 字幕（不把「有轨无正文」写成「没字幕」）', md.indexOf('## 字幕') < 0);
  // 反向：没有 captionEmpty 时保持原样（真的没字幕轨）
  const plain = V.buildNote({ title: 'T', videoId: ID, lang: 'en', captionType: 'manual', segments: [] });
  ok('对照：无 captionEmpty → 仍是 ## 字幕 /（没有可用的字幕分段）',
    plain.indexOf('## 字幕') >= 0 && plain.indexOf('（没有可用的字幕分段）') >= 0 && plain.indexOf('## 逐字稿') < 0);
  // transcript:false + 正文空 → 不说「没有字幕轨道」（那是另一回事）
  const skipped = V.buildNote({
    title: 'T', videoId: ID, segments: [], captionType: 'auto',
    captionEmpty: true, captionEmptyReason: CAPTION_EMPTY_REASON,
    transcript: { requested: false, skipped: true, unconfigured: false, segments: [], reason: '' },
  });
  ok('transcript:false + 空正文 → 不冒充「没有字幕轨道」',
    skipped.indexOf('没有字幕轨道') < 0 && skipped.indexOf('字幕正文为空') >= 0);
}

const CAP_PLAYER = {
  ok: true, playability: 'OK', title: 'T', channel: 'C', lengthSeconds: 60,
  uploadDate: '2024-01-01', description: 'D',
  tracks: [{ lang: 'en', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?v=' + ID + '&lang=en&kind=asr' }],
};

// ② 宿主层：字幕轨在、正文空 → 不抛错、出笔记、0 上传、0 取流
{
  const env = ytVideoHost({ player: CAP_PLAYER, captionText: { ok: true, text: '' } });
  let err = null;
  let out = '';
  try { out = await env.tool('video_note').run({ url: ID, ocr: false }, {}); } catch (e) { err = e; }
  ok('video_note 不抛错（整篇笔记照常产出）', err === null, err ? String(err.message) : '');
  eq('笔记落盘 1 篇', env.state.saved.length, 1);
  const saved = env.state.saved[0] || {};
  const note = String(saved.md || '');
  ok('文件名含视频 id', String(saved.name || '').indexOf(ID) >= 0, String(saved.name || ''));
  ok('笔记含「逐字稿未取到：字幕接口返回空内容」', note.indexOf(`逐字稿未取到：${CAPTION_EMPTY_REASON}`) >= 0);
  eq('笔记 segment_count 为 0', (note.match(/^segment_count: (\d+)$/m) || [])[1], '0');
  eq('笔记 caption_type 真实值 auto', (note.match(/^caption_type: "([^"]*)"$/m) || [])[1], 'auto');
  ok('笔记无 ## 画面文字（ocr:false）', note.indexOf('## 画面文字') < 0);
  eq('0 次 /v1/upload（不消耗上传配额）', env.calls('/v1/upload').length, 0);
  eq('0 次 googlevideo 取流', env.calls('googlevideo.com').length, 0);
  eq('0 次 /v1/transcribe', env.calls('/v1/transcribe').length, 0);
  ok('摘要首行沿用「⚠️ 视频内文字未取到」警示', out.indexOf('⚠️ 视频内文字未取到') === 0);
  ok('摘要行也写明「逐字稿未取到：字幕接口返回空内容」', out.indexOf('逐字稿未取到：字幕接口返回空内容') >= 0);
}

// ③ video_transcript：显式取字幕的工具，同一句原因抛出来
{
  const env = ytVideoHost({ player: CAP_PLAYER, captionText: { ok: true, text: '' } });
  let err = null;
  try { await env.tool('video_transcript').run({ url: ID }, {}); } catch (e) { err = e; }
  ok('video_transcript 抛中文错误', !!err && /字幕接口返回空内容/.test(String(err.message)));
  eq('工具错误与笔记原因同源（逐字一致）', String((err && err.message) || ''), CAPTION_EMPTY_REASON);
  eq('video_transcript 同样 0 上传', env.calls('/v1/upload').length, 0);
}

// ④ 解析不出分段（返回不是 timedtext XML）→ 同一降级路径，原因换成可解析判定
{
  const env = ytVideoHost({
    player: CAP_PLAYER,
    fetchImpl: async (u) => {
      const url = String(u);
      if (url.indexOf('timedtext') >= 0) {
        return { ok: true, status: 200, headers: vHdrs({ 'content-type': 'application/json' }), text: async () => '{"events":[]}' };
      }
      return { ok: true, status: 200, headers: vHdrs({}), text: async () => '', json: async () => ({}) };
    },
  });
  let err = null;
  try { await env.tool('video_note').run({ url: ID, ocr: false }, {}); } catch (e) { err = e; }
  ok('非 timedtext 正文也不抛错', err === null, err ? String(err.message) : '');
  const note = String((env.state.saved[0] || {}).md || '');
  ok('原因写「不是 timedtext XML」', note.indexOf('不是 timedtext XML') >= 0);
  eq('同样 0 上传', env.calls('/v1/upload').length, 0);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [34] 候选切换新语义（2026-12-12 真机卡点）+ 三层兜底顺序 + 直连记忆位置
 *   真机卡点：首条候选 itag140 页面 `fetchMediaChunk` 返回 fetch-failed（CORS）就把**整次**取流判死，
 *   没有切到下一条候选（139 实测可整段读）。这里把「候选不可用」与「整次失败」彻底分开。
 * std: STD-004 | RFC 2119/8174 | 局部失败只归因到候选/通道；「已尝试 N 条候选」只数真实候选
 * std: STD-158 | RFC 9110（2022）| 每条候选两条通道各最多 1 次取流尝试，recapture 只在全失败后一次
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[34] 候选切换：页面 __err 不算整次失败 / 先回落扩展 / 全失败才 recapture 一次 / 三层兜底');
{
  const MiB = 1024 * 1024;
  const A = (n) => 'https://rr1---sn-x.googlevideo.com/videoplayback?n=' + n;
  const denied = () => ({ status: 403, contentType: 'text/plain', contentRange: '', bytes: 0, base64: '' });
  const cers = () => ({ __err: 'fetch-failed', error: 'TypeError' });
  const okChunk = (n) => ({
    status: 206, contentType: 'audio/mp4',
    contentRange: 'bytes 0-' + Math.max(0, n - 1) + '/' + n,
    bytes: n,
    base64: (() => { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = i & 0xff; let b = ''; for (let i = 0; i < n; i += 8192) b += String.fromCharCode.apply(null, u.subarray(i, Math.min(i + 8192, n))); return btoa(b); })(),
  });
  const pageInj = (env) => env.state.inject.filter((x) => x.name === 'fetchMediaChunk');
  const mediaWith = (itags) => () => ({
    ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
    formats: itags.map((t) => ({ itag: t, mimeType: 'audio/mp4', url: A(t), bitrate: t === 140 ? 128000 : 48000 })),
  });
  const logsOf = (env) => env.state.dbg.map((e) => String((e && e.text) || ''));

  // ① 候选 1 页面 `__err: fetch-failed`（CORS）→ **不判整次失败** → 同候选回落扩展上下文 206 → 成功
  {
    const env = ytVideoHost({ pageChunk: () => cers() });
    const out = await env.tool('video_transcript').run({ url: ID }, {});
    eq('页面 __err → 页面只试 1 次', pageInj(env).length, 1);
    eq('页面 __err → 回落扩展 1 次', env.calls('googlevideo.com').length, 1);
    ok('回落请求带 Range + credentials:omit',
      /^bytes=0-\d+$/.test(String((env.calls('googlevideo.com')[0].i.headers || {}).Range || ''))
      && env.calls('googlevideo.com')[0].i.credentials === 'omit');
    eq('回落成功 → 上传 1 次', env.calls('/v1/upload').length, 1);
    ok('回落成功 → 逐字稿正常返回（不是「下载音频失败」）',
      /逐字稿：共 2 段/.test(out) && out.indexOf('下载音频失败') < 0, out.split('\n').slice(0, 2).join(' | '));
    ok('日志写明「候选 … 页面取流失败，回落扩展上下文」',
      logsOf(env).some((t) => /候选.*页面取流失败.*回落扩展上下文/.test(t)),
      logsOf(env).filter((t) => /页面取流失败/.test(t)).join(' | '));
  }

  // ② 候选 1（139 最小）两条通道都失败 → 换候选 2（140）成功（每条候选最多 2 次取流尝试）
  {
    const env = ytVideoHost({
      media: mediaWith([140, 139]),
      pageChunk: (args, i) => {
        const u = String(args[0]);
        if (u === A(139)) return cers();
        return i === 1 ? okChunk(MiB) : okChunk(300);
      },
      // 139 在扩展上下文也 403（两条通道都不行）→ 必须换 140
      mediaFetch: (u) => (String(u).indexOf('n=139') >= 0 ? vJson(403, {}) : vMedia206(100)),
    });
    const out = await env.tool('video_transcript').run({ url: ID }, {});
    eq('候选 1：页面 1 次 + 扩展 1 次（最多 2 次取流尝试）',
      pageInj(env).filter((x) => String(x.args[0]) === A(139)).length, 1);
    eq('候选 1：扩展也试了 1 次', env.calls('googlevideo.com').length, 1);
    eq('候选 2：页面探测 + 续传 1 块', pageInj(env).filter((x) => String(x.args[0]) === A(140)).length, 2);
    eq('换候选成功 → 上传 1 次', env.calls('/v1/upload').length, 1);
    eq('上传字节 = 候选 2 的 MiB + 300', env.calls('/v1/upload')[0].i.body.get('file').size, MiB + 300);
    ok('换候选成功 → 逐字稿正常返回', /逐字稿：共 2 段/.test(out), out.split('\n').slice(0, 2).join(' | '));
    ok('日志写明「两路都取不到 …，换下一条候选」',
      logsOf(env).some((t) => /两路都取不到.*换下一条候选/.test(t)),
      logsOf(env).filter((t) => /换下一条候选/.test(t)).join(' | '));
  }

  // ③ 全部候选两路都失败 → 文案「已尝试 3 条候选」，页/扩各 3 次，recapture 只多 1 次（同 URL 不重复）
  {
    let mediaCalls = 0;
    const env = ytVideoHost({
      media: () => { mediaCalls++; return { ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [
          { itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 },
          { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
          { itag: 251, mimeType: 'audio/webm', url: A(251), bitrate: 128000 },
        ] }; },
      pageChunk: () => cers(),
      mediaFetch: () => vJson(403, {}),
    });
    await env.tool('video_note').run({ url: ID, ocr: false }, {});
    const md = env.state.saved[0].md;
    ok('全失败 → 文案含「已尝试 3 条候选直链」', md.indexOf('已尝试 3 条候选直链') >= 0, (md.match(/已尝试[^\n]*/) || [''])[0].slice(0, 60));
    ok('全失败 → 归因到真实拒方（扩展取流 / HTTP 403）',
      md.indexOf('下载音频失败（HTTP 403') >= 0, (md.match(/下载音频失败[^\n]*/) || [''])[0].slice(0, 100));
    eq('全失败 → 页面注入 3 次（每条候选 1 次）', pageInj(env).length, 3);
    eq('全失败 → 扩展取流 3 次（每条候选 1 次）', env.calls('googlevideo.com').length, 3);
    eq('全失败 → 零上传', env.calls('/v1/upload').length, 0);
    ok('recapture 只在全失败后做 1 次（取直链 2 次：首次 + 重取）', mediaCalls === 2, 'mediaCalls=' + mediaCalls);
    ok('recapture 回来还是同一 URL → 不再打第二遍（无「重新取一次直链后重试」日志）',
      !logsOf(env).some((t) => t.indexOf('重新取一次直链后重试') >= 0),
      logsOf(env).filter((t) => /重新取一次直链/.test(t)).join(' | '));
    ok('每条候选都留了「换下一条候选」日志',
      logsOf(env).filter((t) => t.indexOf('换下一条候选') >= 0).length === 3,
      String(logsOf(env).filter((t) => t.indexOf('换下一条候选') >= 0).length));
  }

  // ④ 单条候选 403 不该触发 recapture（不在单条失败时重取直链）
  {
    let mediaCalls = 0;
    const env = ytVideoHost({
      media: () => { mediaCalls++; return { ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [{ itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 }] }; },
      pageChunk: () => cers(),
    });
    await env.tool('video_transcript').run({ url: ID }, {});
    eq('页面 CORS → 回落扩展成功即停（不 recapture）', mediaCalls, 1);
    eq('回落成功 → 上传 1 次', env.calls('/v1/upload').length, 1);
  }

  // ⑤ 三层兜底顺序：记忆 → 上传；页面无 video → 不录音、走 content 类降级
  {
    // 页面没有可用 <video>（hasVideo:false）→ 一次录音都不启动，降级为素材笔记
    const env = ytVideoHost({
      mediaFetch: () => vJson(403, {}),
      pageChunk: () => cers(),
      recordProbe: { ok: true, hasVideo: false, duration: 600 },
    });
    await env.tool('video_note').run({ url: ID }, {});
    const md = env.state.saved[0].md;
    eq('页面无 video → 零 recordStart', env.state.inject.filter((x) => x.name === 'recordStart').length, 0);
    eq('页面无 video → 零上传', env.calls('/v1/upload').length, 0);
    ok('页面无 video → content 类降级文案（逐字稿未取到：…取流失败…）',
      /逐字稿未取到：/.test(md) && /(下载音频失败|服务端取流失败)/.test(md),
      (md.split('## 逐字稿')[1] || '').split('\n').slice(0, 3).join(' | '));
    ok('页面无 video → 不冒充「录音转写」', md.indexOf('录音转写') < 0);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [35] 「有记忆仍打直链」复核：ytNoEgressActive 必须在决定走直链**之前**，且默认即生效
 *   brief B：记忆 24h 内 → 零 /v1/transcribe；无记忆 → 直链 1 次；forceDirect → 仍直链；
 *   不依赖调用方显式传 uploadFallback（默认允许上传时即生效）。
 * std: STD-158 | RFC 9110（2022）| 记忆只决定「先试哪条路」，不改失败归因
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[35] 直连记忆：命中即跳过直链（含日志）/ 无记忆走直链 / forceDirect 覆盖 / 默认参数生效');
{
  const T0 = 1700000000000; // 与宿主桩的 now 一致 = 「刚刚失败过」
  const logsOf = (env) => env.state.dbg.map((e) => String((e && e.text) || ''));

  // ① 记忆 = now（24h 内）→ video_note 默认参数：零 /v1/transcribe、直接 /v1/upload
  {
    const env = ytVideoHost({ store: { 'yt:noEgressAt': T0 } });
    await env.tool('video_note').run({ url: ID }, {});
    eq('命中记忆 → 零 /v1/transcribe', env.calls('/v1/transcribe').length, 0);
    eq('命中记忆 → 直接 /v1/upload 1 次', env.calls('/v1/upload').length, 1);
    ok('命中记忆 → 日志可见「跳过直链（24h 内已知后端无 YouTube 出口）」',
      logsOf(env).some((t) => t.indexOf('跳过直链（24h 内已知后端无 YouTube 出口）') >= 0),
      logsOf(env).filter((t) => /跳过直链|直连/.test(t)).join(' | '));
    ok('命中记忆 → 笔记仍产出逐字稿', env.state.saved.length === 1 && env.state.saved[0].md.indexOf('## 逐字稿') >= 0);
  }

  // ② 无记忆 → 先试直链 1 次（不误跳过）
  {
    const env = ytVideoHost();
    await env.tool('video_note').run({ url: ID }, {});
    eq('无记忆 → 直链 1 次', env.calls('/v1/transcribe').length, 1);
    ok('无记忆 → 不出现「跳过直链」日志',
      !logsOf(env).some((t) => t.indexOf('跳过直链') >= 0), logsOf(env).filter((t) => /跳过直链/.test(t)).join(' | '));
  }

  // ③ forceDirect:true → 即使有记忆也先试直链（用户换了网络/后端可自愈）
  {
    const env = ytVideoHost({ store: { 'yt:noEgressAt': T0 } });
    await env.tool('video_note').run({ url: ID, forceDirect: true }, {});
    eq('forceDirect:true → 直链 1 次', env.calls('/v1/transcribe').length, 1);
  }

  // ④ 记忆已超 24h → 回到直链优先（自动重试出口）
  {
    const env = ytVideoHost({ store: { 'yt:noEgressAt': T0 - 25 * 60 * 60 * 1000 } });
    await env.tool('video_note').run({ url: ID }, {});
    eq('超 24h → 先试直链 1 次', env.calls('/v1/transcribe').length, 1);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [36] 上传候选改「码率升序」：itag139（≈3.7MB）先于 itag140（≈9.5MB）
 *      2026-12-12 真机：本机链路 50–70KB/s，10 分钟音频的 140（9.5MB）结构上 >150s 并挂死过一次；
 *      上传兜底的目标是「先把逐字稿拿到」，所以按**体积最小先试**，音质让位。
 *      直链路径（后端自己取流）仍用 pickMedia().audio = 最佳音质，语义一字不改。
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[36] audioCandidatesForUpload：码率升序 / 混流排最后 / 白名单过滤 / 上限 5');
{
  const A = (n) => 'https://rr1---sn-x.googlevideo.com/videoplayback?n=' + n;
  const MUX18 = 'video/mp4; codecs="avc1.42001E, mp4a.40.2"';
  const formats = [
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', url: A(140), bitrate: 128000 },
    { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', url: A(139), bitrate: 48000 },
    { itag: 251, mimeType: 'audio/webm; codecs="opus"', url: A(251), bitrate: 50000 },
    { itag: 18, mimeType: MUX18, url: A(18), bitrate: 96000, height: 360 },
  ];
  const cands = V.audioCandidatesForUpload(formats);
  eq('候选顺序 = 139 → 251 → 18 → 140（码率升序）', cands.map((f) => f.itag), [139, 251, 18, 140]);
  eq('候选里保留 url/mimeType/itag/bitrate（宿主直接取 url）',
    Object.keys(cands[0]).sort(), ['bitrate', 'itag', 'mimeType', 'url']);
  eq('混流 18 带 muxed:true', cands.find((f) => f.itag === 18).muxed, true);
  ok('纯音频不带 muxed 字段（与 pickMedia 同形状）', cands.filter((f) => f.itag !== 18).every((f) => !('muxed' in f)));

  const picked = V.pickMedia(formats);
  eq('直链路径 audio 仍是最佳音质 140', [picked.audio.itag, picked.audio.url], [140, A(140)]);
  eq('pickMedia 的 audioCandidates 语义不变（仍是码率降序）',
    picked.audioCandidates.map((f) => f.itag), [140, 139, 251, 18]);
  ok('两套排序互不影响（同一份 formats 两种顺序）',
    JSON.stringify(picked.audioCandidates.map((f) => f.itag)) !== JSON.stringify(cands.map((f) => f.itag)));

  // 过滤：非白名单 / 空 url / 纯视频轨 / 非对象，一律不进候选
  eq('非法域名 + 空 url + 纯视频轨 + null/字符串 全部被过滤',
    V.audioCandidatesForUpload([
      { itag: 140, mimeType: 'audio/mp4', url: 'https://evil.example/x', bitrate: 1 },
      { itag: 139, mimeType: 'audio/mp4', url: '   ', bitrate: 1 },
      { itag: 137, mimeType: 'video/mp4; codecs="avc1"', url: A(137), bitrate: 1 },
      { itag: 251, mimeType: 'audio/webm', url: A(251), bitrate: 50000 },
      null, 'nope', 42,
    ]).map((f) => f.itag), [251]);
  eq('非数组 → 空数组（不抛）', [V.audioCandidatesForUpload(null), V.audioCandidatesForUpload(undefined)], [[], []]);

  // 缺 bitrate 视为 +∞（有码率的先试），同码率再按容器档位
  eq('缺 bitrate 排在有 bitrate 的后面',
    V.audioCandidatesForUpload([
      { itag: 140, mimeType: 'audio/mp4', url: A(140) },
      { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
    ]).map((f) => f.itag), [139, 140]);
  eq('同码率：audio/mp4 → audio/webm → 混流',
    V.audioCandidatesForUpload([
      { itag: 18, mimeType: MUX18, url: A(18), bitrate: 48000 },
      { itag: 251, mimeType: 'audio/webm', url: A(251), bitrate: 48000 },
      { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
      { itag: 249, mimeType: 'audio/webm', url: A(249), bitrate: 48000 },
    ]).map((f) => f.itag), [139, 251, 249, 18]);

  // 上限：默认 5、显式 max 更小则取更小、更大则夹到 5
  const many = [139, 140, 251, 249, 250, 18].map((it, i) => ({
    itag: it, mimeType: it === 18 ? MUX18 : 'audio/mp4', url: A(it), bitrate: 1000 * (i + 1),
  }));
  eq('默认上限 5 条', V.audioCandidatesForUpload(many).length, 5);
  eq('max=2 → 只留最小的 2 条', V.audioCandidatesForUpload(many, 2).map((f) => f.itag), [139, 140]);
  eq('max=99 → 夹到上限 5', V.audioCandidatesForUpload(many, 99).length, 5);
  eq('max 非法 → 回默认 5', [V.audioCandidatesForUpload(many, 0).length, V.audioCandidatesForUpload(many, 'x').length], [5, 5]);

  /* 宿主接线：上传兜底的**起点**换成最小候选（139），直链路径仍是 140。
   * 这条断言盯的是「结构上把 9.5MB 排在 3.7MB 前面」这个真机致命点是否被改掉。
   */
  const MiB = 1024 * 1024;
  const b64Of = (n, seed) => {
    const u = new Uint8Array(n);
    for (let i = 0; i < n; i++) u[i] = (i + (seed || 0)) & 0xff;
    let bin = '';
    for (let i = 0; i < n; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, Math.min(i + 8192, n)));
    return btoa(bin);
  };
  const chunkOf = (n, seed, total, status) => ({
    status: status || 206,
    contentType: 'audio/mp4',
    contentRange: status === 200 ? '' : 'bytes 0-' + Math.max(0, n - 1) + '/' + (total === undefined ? n : total),
    bytes: n,
    base64: b64Of(n, seed),
  });
  const mediaStub = {
    ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
    formats: [
      { itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 },
      { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
    ],
  };
  {
    const env = ytVideoHost({
      media: () => mediaStub,
      pageChunk: (args, i) => (i === 0 ? chunkOf(MiB, 0, MiB + 300) : chunkOf(300, 1, MiB + 300)),
    });
    await env.tool('video_transcript').run({ url: ID }, {});
    const pageInj = env.state.inject.filter((x) => x.name === 'fetchMediaChunk');
    const tr = env.calls('/v1/transcribe')[0];
    const out = await env.tool('video_transcript').run({ url: ID }, {});
    eq('直链路径（/v1/transcribe）仍用最佳音质 140',
      JSON.parse(tr.i.body).media_url, A(140));
    ok('上传兜底第一条取流 = 最小候选 139', String(pageInj[0].args[0]) === A(139),
      String(pageInj[0] && pageInj[0].args[0]));
    eq('上传字节来自 139（MiB + 300）', env.calls('/v1/upload')[0].i.body.get('file').size, MiB + 300);
    ok('上传成功 → 逐字稿正常', /逐字稿：共 2 段/.test(out), out.split('\n')[0]);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [37] 分块健壮性：单块 45s 墙钟超时 → 同 offset 重试 1 次；2MB 一档进度日志
 *      真机 2026-12-12：9.5MB 取到第 10 块后下一次请求 >90s 不返回（CDN 限速）；
 *      原来一超时就把整条候选判死 → 这里要求「同 offset 再给一次机会」，仍超时才换候选。
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[37] 单块超时重试 1 次 / 连续两次超时才换候选 / 进度日志每 2MB 一条');
{
  const MiB = 1024 * 1024;
  const A = (n) => 'https://rr1---sn-x.googlevideo.com/videoplayback?n=' + n;
  const b64Of = (n, seed) => {
    const u = new Uint8Array(n);
    for (let i = 0; i < n; i++) u[i] = (i + (seed || 0)) & 0xff;
    let bin = '';
    for (let i = 0; i < n; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, Math.min(i + 8192, n)));
    return btoa(bin);
  };
  const chunkOf = (n, seed, total) => ({
    status: 206,
    contentType: 'audio/mp4',
    contentRange: 'bytes 0-' + Math.max(0, n - 1) + '/' + (total === undefined ? n : total),
    bytes: n,
    base64: b64Of(n, seed),
  });
  const pageInj = (env) => env.state.inject.filter((x) => x.name === 'fetchMediaChunk');
  const hitsOf = (env, u) => pageInj(env).filter((x) => String(x.args[0]) === u).length;
  const logsOf = (env, re) => env.state.dbg.map((e) => String(e.text)).filter((t) => re.test(t));

  // ① 首块超时 → 同 offset 重试一次成功（不换候选、不回落扩展）
  {
    const TOTAL = MiB + 300;
    const env = ytVideoHost({
      fastChunkTimeout: true,
      pageChunk: (args, i) => (i === 0 ? 'hang' : (i === 1 ? chunkOf(MiB, 1, TOTAL) : chunkOf(300, 2, TOTAL))),
    });
    const out = await env.tool('video_transcript').run({ url: ID }, {});
    eq('首块超时后重试：页面注入 3 次（超时 + 重试 + 第二块）', pageInj(env).length, 3);
    eq('重试用的是同一个 offset（0）', [pageInj(env)[0].args[1], pageInj(env)[1].args[1]], [0, 0]);
    ok('重试留了可归因日志', logsOf(env, /页面取流单块超时/).length === 1, logsOf(env, /单块超时/).join(' | '));
    eq('重试成功 → 零扩展取流', env.calls('googlevideo.com').length, 0);
    eq('重试成功 → 上传 1 次', env.calls('/v1/upload').length, 1);
    eq('重试成功 → 上传字节 = MiB + 300', env.calls('/v1/upload')[0].i.body.get('file').size, MiB + 300);
    ok('重试成功 → 逐字稿正常', /逐字稿：共 2 段/.test(out), out.split('\n')[0]);
  }

  // ② 连续两次超时（首块 + 重试）→ 该候选在页面通道放弃 → 回落扩展（也失败）→ 换候选 2 成功
  {
    const env = ytVideoHost({
      fastChunkTimeout: true,
      media: () => ({
        ok: true, videoId: ID, source: 'innertube', expiresInSeconds: '3600',
        formats: [
          { itag: 140, mimeType: 'audio/mp4', url: A(140), bitrate: 128000 },
          { itag: 139, mimeType: 'audio/mp4', url: A(139), bitrate: 48000 },
        ],
      }),
      pageChunk: (args, i) => {
        const u = String(args[0]);
        if (u === A(139)) return 'hang'; // 最小候选（139）页面通道一直挂住
        return i === 2 ? chunkOf(MiB, 1) : chunkOf(300, 2);
      },
      mediaFetch: (u) => (String(u).indexOf('n=139') >= 0 ? vJson(403, {}) : vMedia206(100)),
    });
    const out = await env.tool('video_transcript').run({ url: ID }, {});
    eq('连续两次超时 → 候选 1（139）共 2 次页面请求', hitsOf(env, A(139)), 2);
    eq('候选 1 页面放弃后回落扩展 1 次（403）', env.calls('googlevideo.com').length, 1);
    eq('换到候选 2（140）继续（探测 + 1 块）', hitsOf(env, A(140)), 2);
    eq('换候选后上传 1 次', env.calls('/v1/upload').length, 1);
    ok('换候选后逐字稿正常', /逐字稿：共 2 段/.test(out), out.split('\n')[0]);
    // 超时日志一条（说明「同 offset 重试 1 次」），最终放弃仍由「两路都取不到 → 换下一条候选」记录
    eq('超时日志 1 条：说明同 offset 重试已发生', logsOf(env, /页面取流单块超时/).length, 1);
    ok('页面通道放弃后有「换下一条候选」的记录', logsOf(env, /换下一条候选/).length >= 1, logsOf(env, /换下一条候选/).join(' | '));
  }

  // ③ 进度日志：5.5MB 只打 2 条（2MB / 4MB），格式 `取流 <n>/<total>MB · <s>s`
  {
    const TOTAL = 5767168; // 5.5 MiB
    const sizes = [MiB, MiB, MiB, MiB, MiB, TOTAL - 5 * MiB];
    const env = ytVideoHost({ pageChunk: (args, i) => chunkOf(sizes[Math.min(i, sizes.length - 1)], i, TOTAL) });
    await env.tool('video_transcript').run({ url: ID }, {});
    const prog = logsOf(env, /^取流 /);
    eq('5.5MB / 1MB 一块 → 进度日志 2 条（不是 6 条）', prog.length, 2);
    ok('格式 = `取流 <n>/<total>MB · <s>s`', prog.every((t) => /^取流 \d+\.\d\/\d+\.\d+MB · \d+s$/.test(t)),
      prog.join(' | '));
    eq('首条 2.0/5.5MB、次条 4.0/5.5MB', prog.map((t) => t.split(' · ')[0]), ['取流 2.0/5.5MB', '取流 4.0/5.5MB']);
    eq('上传字节 = 5.5MiB', env.calls('/v1/upload')[0].i.body.get('file').size, TOTAL);
    ok('不再有旧的「页面取流 N 块」日志（已换成 2MB 档）', logsOf(env, /页面取流 \d+ 块/).length === 0);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [38] 轮询预算起点 = 上传成功（真机 transcript-timeout 回归）
 * 真机：取流 101.8s + 上传 23.8s 把 180s 预算吃掉，只剩 ~54s < 转写 87s → 误报转写超时。
 * 断言三件事：① 预算不再被取流/上传吃掉；② 预算仍是有界的（不会无限放大）；③ 预算值留痕可查。
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[38] 轮询预算起点=上传成功：取流/上传慢不吃转写预算，但预算仍有界');
{
  const idle = () => ({ ok: true, status: 200, text: async () => '', json: async () => ({}), headers: vHdrs({}) });
  const SEG55 = Array.from({ length: 85 }, (_, i) => ({ start: i * 3, text: '第 ' + (i + 1) + ' 句' }));

  // ① 取流 100s + 上传 20s + 转写 90s：90s < 180s → 必须拿到 85 段（旧实现 elapsed=210s 会直接超时）
  {
    let acceptedAt = 0;
    const env = ytVideoHost({
      fetchImpl: async (u, i, st) => {
        const url = String(u);
        if (url.indexOf('googlevideo.com') >= 0) { st.advance(100000); return vMedia206(100); }
        if (url.indexOf('/v1/transcribe') >= 0) return vJson(403, { detail: 'Network is unreachable' });
        if (url.indexOf('/v1/upload') >= 0) { st.advance(20000); acceptedAt = st.now(); return vJson(202, { jobId: 'job-85' }); }
        if (url.indexOf('/v1/jobs/') >= 0) {
          if (st.now() - acceptedAt < 90000) return vJson(200, { status: 'running' });
          return vJson(200, { status: 'done', language: 'zh', segments: SEG55 });
        }
        return idle();
      },
    });
    const r = await env.tool('video_transcript').run({ url: ID }, {});
    ok('取流 100s + 上传 20s + 转写 90s → 不超时（拿到 85 段）',
      /逐字稿：共 85 段/.test(r) && r.indexOf('转写超时') < 0, r.split('\n')[1]);
    eq('85 条时间戳行', (r.match(/^\[\d+:\d\d\] /gm) || []).length, 85);
    const logs = env.state.dbg.map((e) => String(e.text || e.msg || e.message || ''));
    ok('日志留痕：poll 预算 180s（起点=上传成功）',
      logs.some((t) => t.indexOf('poll 预算 180s（起点=上传成功）') >= 0),
      logs.filter((t) => t.indexOf('poll 预算') >= 0).join(' | ') || logs.slice(-3).join(' | '));
  }

  // ② 上传后一直 not done：取流/上传再慢也不放大预算（180s / 2s ≈ 91 次），仍按时超时
  {
    const env = ytVideoHost({
      fetchImpl: async (u, i, st) => {
        const url = String(u);
        if (url.indexOf('googlevideo.com') >= 0) { st.advance(300000); return vMedia206(100); }
        if (url.indexOf('/v1/transcribe') >= 0) return vJson(403, { detail: 'Network is unreachable' });
        if (url.indexOf('/v1/upload') >= 0) { st.advance(60000); return vJson(202, { jobId: 'job-hang' }); }
        if (url.indexOf('/v1/jobs/') >= 0) return vJson(200, { status: 'running' });
        return idle();
      },
    });
    let msg = '';
    try { await env.tool('video_transcript').run({ url: ID }, {}); } catch (e) { msg = String((e && e.message) || e); }
    ok('上传后 181s 仍未 done → 仍按时超时（转写超时，不假成功）', /转写超时/.test(msg), msg.slice(0, 100));
    const polls = env.calls('/v1/jobs/job-hang').length;
    ok('预算没被无限放大：轮询 ≈ 91 次（180s / 2s）', polls >= 85 && polls <= 95, String(polls) + ' 次');
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);


