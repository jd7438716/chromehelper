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
const videoSandbox = { console, URL };
videoSandbox.globalThis = videoSandbox;
vm.createContext(videoSandbox);
vm.runInContext(videoCode, videoSandbox);
const V = videoSandbox.VIDEO;

const pageCode = await readFile('lib/page-fns.js', 'utf8');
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
    eq('请求体用 ANDROID 客户端', JSON.parse(f.calls[0].init.body).context.client.clientName, 'ANDROID');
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

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
