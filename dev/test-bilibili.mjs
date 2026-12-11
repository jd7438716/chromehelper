// dev/test-bilibili.mjs — B 站单作品链路（纯函数 / 注入层 / 宿主工具 / skill）单测
// 用法: node dev/test-bilibili.mjs
//
// 覆盖 spec AC1–AC9：
//   [1] 链接与 BV 解析   [2] state 归一与身份   [3] 播放源白名单与优先级
//   [4] 评论清洗与失败文案   [5] 笔记渲染
// 不联网、不依赖真实站点；沙箱只给宿主/浏览器内置对象（与 executeScript 的真实环境对齐）。
// std: STD-014 | 项目测试口径（测试即契约）| vm.createContext 载入 classic script + eq/ok + process.exit(失败即非 0)
// std: STD-001 | Chrome MV3 scripting.executeScript | 注入函数自包含、失败 return {__err} 不 throw
// std: STD-006 | OWASP Top 10 2021 A02 | 锁 token 只进请求头、credentials:'omit'、URL 不含 token
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const BV = 'BV1xx411c7mD';
const BV2 = 'BV1Ab411c7mE';
const OTHER = 'BV1zz411c7mZ';

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  if (good) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)); }
};
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

/* ── 纯函数层沙箱：只给 console / URL / Date / JSON ─────────────────────────── */
const code = await readFile('lib/bilibili.js', 'utf8');
const pageCode = await readFile('lib/page-fns.js', 'utf8');
const hostCode = await readFile('lib/host-chrome.js', 'utf8');
const douyinCode = await readFile('lib/douyin.js', 'utf8');
const sandbox = { console, URL, Date, JSON };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const B = sandbox.BILIBILI;
if (!B) throw new Error('lib/bilibili.js 没挂载 g.BILIBILI');

/* ════════════════════════════════════════════════════════════════════════════
 * [1] 链接 / BV 解析（AC1）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[1] 链接 / BV / 短链解析（纯离线，绝不联网）');
{
  const bare = B.parseInput(BV);
  eq('裸 BV → bare-bvid', [bare.kind, bare.bvid, bare.page], ['bare-bvid', BV, 1]);

  const std = B.parseInput(`https://www.bilibili.com/video/${BV}/`);
  eq('标准视频页 → video-url', [std.kind, std.bvid, std.page], ['video-url', BV, 1]);
  eq('标准视频页 url 原样保留', std.url, `https://www.bilibili.com/video/${BV}/`);

  const p2 = B.parseInput(`https://www.bilibili.com/video/${BV}/?p=2&spm_id_from=333.999`);
  eq('?p=2 → page 2', [p2.bvid, p2.page], [BV, 2]);
  eq('?p=abc → page 1', B.parseInput(`https://www.bilibili.com/video/${BV}/?p=abc`).page, 1);
  eq('?p=0 → page 1', B.parseInput(`https://www.bilibili.com/video/${BV}/?p=0`).page, 1);
  eq('?p=-3 → page 1', B.parseInput(`https://www.bilibili.com/video/${BV}/?p=-3`).page, 1);
  eq('?p=2.9 → page 2（向下取整）', B.parseInput(`https://www.bilibili.com/video/${BV}/?p=2.9`).page, 2);

  const short1 = B.parseInput('https://b23.tv/abcd123');
  eq('b23.tv → short-url（不猜 BV）', [short1.kind, short1.bvid, short1.shortUrl], ['short-url', null, 'https://b23.tv/abcd123']);
  const short2 = B.parseInput('b23.tv/abcd123');
  eq('无协议 b23.tv 补 https', [short2.kind, short2.shortUrl], ['short-url', 'https://b23.tv/abcd123']);

  const bangumi = B.parseInput('https://www.bilibili.com/bangumi/play/ep123456');
  eq('番剧 → unsupported-kind', [bangumi.kind, bangumi.reason], ['none', 'unsupported-kind']);
  eq('空间 → unsupported-kind', B.parseInput('https://space.bilibili.com/12345').reason, 'unsupported-kind');
  eq('首页 → unsupported-kind', B.parseInput('https://www.bilibili.com/').reason, 'unsupported-kind');
  eq('搜索页 → unsupported-kind', B.parseInput('https://search.bilibili.com/all?keyword=x').reason, 'unsupported-kind');

  eq('非 B 站域名 → not-bilibili', B.parseInput('https://example.com/video/' + BV).reason, 'not-bilibili');
  eq('仿冒域 → not-bilibili', B.parseInput(`https://bilibili.com.evil.example/video/${BV}`).reason, 'not-bilibili');
  eq('空输入 → no-bvid', B.parseInput('').reason, 'no-bvid');
  eq('undefined → no-bvid', B.parseInput(undefined).kind, 'none');

  eq('videoUrl 第 1 页无 p', B.videoUrl(BV, 1), `https://www.bilibili.com/video/${BV}/`);
  eq('videoUrl 第 3 页带 ?p=3', B.videoUrl(BV, 3), `https://www.bilibili.com/video/${BV}/?p=3`);

  eq('shortCode 4 位', B.shortCode('https://b23.tv/abcd'), 'abcd');
  eq('shortCode 3 位 → null', B.shortCode('https://b23.tv/abc'), null);
  eq('shortCode 带连字符 → null', B.shortCode('https://b23.tv/ab-cd'), null);
  eq('shortCode 非 b23.tv → null', B.shortCode(`https://www.bilibili.com/video/${BV}`), null);

  ok('isShortUrl 严格等于 b23.tv', B.isShortUrl('https://b23.tv/x') === true && B.isShortUrl('https://www.b23.tv/x') === false);
  ok('isBilibiliUrl 接受子域', B.isBilibiliUrl('https://space.bilibili.com/1') === true);
  ok('isBilibiliUrl 拒绝仿冒域', B.isBilibiliUrl('https://bilibili.com.evil.example/x') === false);
  eq('bvidOf 从 URL 取', B.bvidOf(`https://www.bilibili.com/video/${BV}/?p=2`), BV);
  eq('bvidOf 非 B 站 → null', B.bvidOf('https://example.com/video/' + BV), null);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [2] state 归一与身份（AC2）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[2] __INITIAL_STATE__ 归一 + 身份判定');
const videoData = (extra = {}) => Object.assign({
  bvid: BV, aid: 12345, cid: 111, title: '线性回归 30 分钟', desc: '这是简介',
  pic: 'https://i0.hdslb.com/bfs/archive/cover.jpg',
  owner: { mid: 42, name: '某UP' },
  stat: { view: '1.2万', danmaku: 33, reply: '3,456', favorite: 7, coin: 8, share: 9, like: 10 },
  duration: 1801, pubdate: 1700000000,
  pages: [{ cid: 111, page: 1, part: 'P1' }, { cid: 222, page: 2, part: 'P2' }],
}, extra);
{
  const info = B.normalizeInfo({ videoData: videoData() }, { bvid: BV, page: 2 });
  eq('bvid', info.bvid, BV);
  eq('aid 字符串化', info.aid, '12345');
  eq('选中页 cid', info.cid, '222');
  eq('page', info.page, 2);
  eq('pageTitle', info.pageTitle, 'P2');
  eq('title', info.title, '线性回归 30 分钟');
  eq('owner', info.owner, { mid: '42', name: '某UP' });
  eq('duration 秒', info.duration, 1801);
  eq('pubdate', info.pubdate, 1700000000);
  eq('pubDate 东八区（CST 00–08 不跨天）', info.pubDate, '2023-11-15');
  eq('pages 归一', info.pages, [{ cid: '111', page: 1, part: 'P1' }, { cid: '222', page: 2, part: 'P2' }]);
  eq('封面白名单内保留', info.cover, 'https://i0.hdslb.com/bfs/archive/cover.jpg');
  eq('统计 "1.2万" → 12000', info.stat.view, 12000);
  eq('统计 "3,456" → 3456', info.stat.reply, 3456);
  eq('statsKnown', info.statsKnown, true);
  eq('statsFound 全 true', info.statsFound, { view: true, danmaku: true, reply: true, favorite: true, coin: true, share: true, like: true });
  eq('empty=false', info.empty, false);

  eq('http 封面 → 空串（只认 https）', B.normalizeInfo({ videoData: videoData({ pic: 'http://i0.hdslb.com/x.jpg' }) }).cover, '');
  eq('外域封面 → 空串', B.normalizeInfo({ videoData: videoData({ pic: 'https://evil.example/x.jpg' }) }).cover, '');

  const noStat = B.normalizeInfo({ videoData: videoData({ stat: {} }) });
  eq('没有 stat → statsKnown:false', noStat.statsKnown, false);
  eq('未知统计不写成假值', noStat.stat.view, 0);
  eq('statsFound.view=false', noStat.statsFound.view, false);

  const single = B.normalizeInfo({ videoData: videoData({ pages: undefined, cid: 999 }) }, { bvid: BV, page: 1 });
  eq('无 pages 时合成一页', single.pages, [{ cid: '999', page: 1, part: '' }]);

  const dirty = B.normalizeInfo(null);
  eq('null 输入不抛且 empty', [dirty.empty, dirty.statsKnown, dirty.pages.length], [true, false, 0]);
  eq('字符串输入不抛', B.normalizeInfo('oops').empty, true);
  eq('越界页夹回 1', B.normalizeInfo({ videoData: videoData() }, { bvid: BV, page: 9 }).page, 1);

  const okId = B.judgeIdentity(info, { bvid: BV, source: 'pathname' }, BV, 2);
  eq('身份 ok', [okId.ok, okId.source], [true, 'pathname']);
  const mis = B.judgeIdentity(info, { bvid: OTHER, source: 'pathname' }, BV, 1);
  eq('身份不符 → mismatch', [mis.ok, mis.kind], [false, 'mismatch']);
  const unv = B.judgeIdentity(info, {}, BV, 1);
  eq('页面不自证 → unverified', [unv.ok, unv.kind], [false, 'unverified']);
  const nsp = B.judgeIdentity(info, { bvid: BV, source: 'canonical' }, BV, 3);
  eq('页号越界 → no-such-page', [nsp.ok, nsp.kind], [false, 'no-such-page']);
  const misData = B.judgeIdentity(B.normalizeInfo({ videoData: videoData({ bvid: OTHER }) }), { bvid: BV, source: 'pathname' }, BV, 1);
  eq('页面数据 bvid 不符 → mismatch', [misData.ok, misData.source], [false, 'data']);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [3] 播放源白名单与优先级（AC3）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[3] 播放源：dash 优先 / DOM 兜底 / 白名单');
{
  const A = 'https://upos-sz-mirror.bilivideo.com/audio.m4s';
  const V = 'https://upos-sz-mirror.bilivideo.com/video.m4s';
  const both = B.pickPlayAddr({ data: { dash: { audio: [{ baseUrl: A }], video: [{ baseUrl: V }] } } }, '');
  eq('dash audio+video 都取到', [both.ok, both.audio, both.video], [true, A, V]);
  eq('来源都是 dash', [both.audioSource, both.videoSource], ['dash', 'dash']);

  const onlyAudio = B.pickPlayAddr({ dash: { audio: [{ baseUrl: A }] } }, 'https://upos-sz-mirror.bilivideo.com/dom.m4s');
  eq('只有 audio → video 走 DOM', [onlyAudio.audio, onlyAudio.video, onlyAudio.videoSource],
    [A, 'https://upos-sz-mirror.bilivideo.com/dom.m4s', 'dom']);

  const asString = B.pickPlayAddr(JSON.stringify({ data: { dash: { audio: [{ base_url: A }], video: [{ url: V }] } } }), '');
  eq('playinfo 为 JSON 字符串也能解析', [asString.audio, asString.video], [A, V]);

  const second = B.pickPlayAddr({ dash: { audio: [{ baseUrl: 'https://evil.example/a.m4s' }, { baseUrl: A }] } }, '');
  eq('第 0 条外域、第 1 条合法 → 取第 1 条', second.audio, A);

  const blocked = B.pickPlayAddr({ dash: { audio: [{ baseUrl: 'blob:https://www.bilibili.com/x' }], video: [{ baseUrl: 'https://evil.example/v.m4s' }] } }, 'data:video/mp4;base64,AA');
  eq('blob/data/外域 → blocked-domain', [blocked.ok, blocked.reason], [false, 'blocked-domain']);
  ok('blocked detail 可观测', typeof blocked.detail === 'string' && blocked.detail.length > 0, blocked.detail);

  const none = B.pickPlayAddr(null, '');
  eq('全空 → no-play-addr', [none.ok, none.reason], [false, 'no-play-addr']);

  ok('白名单接受 bilivideo 子域', B.isAllowedMediaUrl('https://x.bilivideo.com/a'));
  ok('白名单接受 hdslb / akamaized / bilibili', ['https://i0.hdslb.com/a', 'https://x.akamaized.net/a', 'https://www.bilibili.com/a'].every(B.isAllowedMediaUrl));
  ok('白名单拒绝 http / blob / 仿冒域',
    !B.isAllowedMediaUrl('http://x.bilivideo.com/a') && !B.isAllowedMediaUrl('blob:https://www.bilibili.com/x')
    && !B.isAllowedMediaUrl('https://bilivideo.com.evil.example/a'));
  ok('封面白名单只认 https + hdslb',
    B.isAllowedCoverUrl('https://i0.hdslb.com/a.jpg') === true
    && B.isAllowedCoverUrl('http://i0.hdslb.com/a.jpg') === false
    && B.isAllowedCoverUrl('https://hdslb.com.evil.example/a.jpg') === false);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [4] 评论清洗 + 失败文案（AC6）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[4] 评论清洗 / 归一 / 失败文案');
{
  eq('剥「作者名 + 冒号」前缀', B.cleanCommentText('某UP：这题我讲三次了', '某UP'), '这题我讲三次了');
  eq('剥「作者名 + 省略号」前缀', B.cleanCommentText('某UP……见评论区', '某UP'), '见评论区');
  eq('剥尾部 时间·地区 赞数 UI 词', B.cleanCommentText('不错的讲解3小时前·北京 12 点赞 回复 举报', ''), '不错的讲解');
  eq('剥尾部 时间 + 赞数 + 单 UI 词', B.cleanCommentText('正文… 2天前 3 举报', ''), '正文…');
  eq('纯正文不误伤（没有时间信号）', B.cleanCommentText('请分享回复，不要只看', ''), '请分享回复，不要只看');
  eq('只剩作者名 → 空串', B.cleanCommentText('某UP', '某UP'), '');
  eq('多行压单行', B.cleanCommentText('第一行\n第二行', ''), '第一行 第二行');

  const many = Array.from({ length: 60 }, (_, i) => ({ author: 'u' + i, text: '评论 ' + i }));
  eq('limit 缺省 20', B.normalizeComments(many).comments.length, 20);
  eq('limit 0 夹到 1（不用 || 默认）', B.normalizeComments(many, 0).comments.length, 1);
  eq('limit 999 夹到 50', B.normalizeComments(many, 999).comments.length, 50);
  const dup = B.normalizeComments([{ author: 'a', text: '同一句' }, { author: 'a', text: '同一句' }, { author: 'b', text: '不同' }]);
  eq('author+text 去重保序', dup.comments.map((c) => c.text), ['同一句', '不同']);
  eq('去重计入 dropped', dup.dropped, 1);
  const dirtyList = B.normalizeComments([null, 42, { author: 'a', text: '' }, '真实评论 1小时前 2 点赞']);
  eq('脏条目丢弃、字符串保留', dirtyList.comments.map((c) => c.text), ['真实评论']);
  eq('likes 走 toCount', B.normalizeComments([{ author: 'a', text: 'x', likes: '1.2万' }]).comments[0].likes, 12000);

  const codes = [
    ['not-bilibili', 'B 站'], ['unsupported-kind', '番剧'], ['short-link', 'b23.tv'], ['no-bvid', 'BV'],
    ['structure', '__INITIAL_STATE__'], ['login', '登录'], ['mismatch', '不一致'], ['unverified', '无法确认'],
    ['no-such-page', '分 P'], ['no-tab', '没有 B 站视频页'], ['no-play-addr', '播放地址'], ['blocked-domain', '白名单'],
    ['comments', '评论'], ['backend-unconfigured', '未配置'], ['backend-url', '后端地址'],
    ['transcript-auth', '401'], ['transcript-rate', '429'], ['transcript-server', '5xx'],
    ['transcript-network', '连不上'], ['transcript-timeout', '超时'], ['transcript-failed', '转写失败'],
    ['transcript-empty', '0 段'], ['ocr-unavailable', '404'], ['ocr-auth', '401'], ['ocr-rate', '429'],
    ['ocr-server', '5xx'], ['ocr-timeout', '超时'], ['ocr-failed', '失败'], ['ocr-empty', '0 段'], ['cancelled', '已取消'],
  ];
  for (const [code, word] of codes) {
    const t = B.errorText(code);
    ok(`errorText(${code}) 含「${word}」`, typeof t === 'string' && t.indexOf(word) >= 0, t.slice(0, 40));
  }
  ok('transcript-empty 明说「不代表没有语音」', B.errorText('transcript-empty').indexOf('不代表没有语音') >= 0);
  ok('ocr-empty 不说「没有内容」', B.errorText('ocr-empty').indexOf('这不代表视频没有内容') >= 0);
  ok('errorText detail 截断 200 字', B.errorText('structure', 'x'.repeat(300)).length < 400);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [5] 笔记渲染（AC7）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[5] 笔记渲染：frontmatter / 文件名 / 小节 / 截图上限');
{
  const info = B.normalizeInfo({ videoData: videoData() }, { bvid: BV, page: 1 });
  const comments = B.normalizeComments([{ author: '甲', text: '讲得清楚' }]).comments;
  const md = B.buildNote(info, comments, { url: `https://www.bilibili.com/video/${BV}/`, fetchedAt: '2026-12-11' });
  const fm = md.split('\n---\n')[0].split('\n').slice(1);
  eq('frontmatter 前 8 键顺序',
    fm.slice(0, 8).map((l) => l.split(':')[0]),
    ['title', 'author', 'url', 'bvid', 'fetched', 'type', 'cover', 'stats_known']);
  ok('frontmatter 恰好两条 ---', md.split('\n').filter((l) => l === '---').length === 2);
  ok('title 走 yamlQuote', fm[0] === 'title: "线性回归 30 分钟"', fm[0]);
  ok('bvid 写入', fm.indexOf(`bvid: "${BV}"`) >= 0);
  ok('多 P 作品 type=video-multi', fm.indexOf('type: "video-multi"') >= 0);
  ok('封面写白名单 URL', fm.some((l) => l === 'cover: "https://i0.hdslb.com/bfs/archive/cover.jpg"'));
  ok('stats_known: true', fm.indexOf('stats_known: true') >= 0);
  ok('已知统计项写成整数', fm.indexOf('view_count: 12000') >= 0 && fm.indexOf('reply_count: 3456') >= 0);
  ok('正文有标题与元信息行', md.indexOf('# 线性回归 30 分钟') >= 0 && md.indexOf('> UP主：某UP · 时长：30:01 · 发布：2023-11-15') >= 0);
  ok('## 简介 / ## 数据 / ## 评论 顺序',
    md.indexOf('## 简介') >= 0 && md.indexOf('## 数据') > md.indexOf('## 简介') && md.indexOf('## 评论') > md.indexOf('## 数据'));
  ok('评论行含作者', md.indexOf('- **甲**：讲得清楚') >= 0);
  ok('未请求逐字稿 → 不出现小节', md.indexOf('## 逐字稿') < 0 && md.indexOf('## 画面文字') < 0);

  // 统计未知：不写任何 *_count
  const unknown = B.normalizeInfo({ videoData: videoData({ stat: {} }) }, { bvid: BV, page: 1 });
  const mdUnknown = B.buildNote(unknown, [], { fetchedAt: '2026-12-11' });
  ok('stats_known:false', mdUnknown.indexOf('stats_known: false') >= 0);
  ok('未知统计不写任何 *_count', !/_count:/.test(mdUnknown));
  ok('数据节逐项「未取到」', mdUnknown.indexOf('播放：未取到') >= 0);

  // 部分已知：只写已知项
  const partial = B.normalizeInfo({ videoData: videoData({ stat: { like: 10 } }) }, { bvid: BV, page: 1 });
  const mdPartial = B.buildNote(partial, [], { fetchedAt: '2026-12-11' });
  ok('部分已知 → 写 like_count', mdPartial.indexOf('like_count: 10') >= 0);
  ok('部分已知 → 不写 view_count', mdPartial.indexOf('view_count:') < 0);
  ok('部分已知正文标「未取到」', mdPartial.indexOf('播放：未取到') >= 0);

  eq('文件名 <标题> - <bvid>.md', B.fileName('线性回归 30 分钟', BV), `线性回归 30 分钟 - ${BV}.md`);
  eq('文件名去 Windows 非法字符', B.fileName('a/b:c', BV), `a b c - ${BV}.md`);

  // 分 P：标题带 part，文件名仍 <标题> - <bvid>.md
  const p2 = B.normalizeInfo({ videoData: videoData() }, { bvid: BV, page: 2 });
  const mdP2 = B.buildNote(p2, [], { fetchedAt: '2026-12-11' });
  ok('分 P 标题含 part', B.noteTitle(p2) === '线性回归 30 分钟 - P2', B.noteTitle(p2));
  ok('分 P type=video-multi', mdP2.indexOf('type: "video-multi"') >= 0);
  ok('分 P 写 page 与 cid', mdP2.indexOf('page: 2') >= 0 && mdP2.indexOf('cid: "222"') >= 0);
  eq('分 P 文件名仍是 <标题> - <bvid>.md', B.fileName(B.noteTitle(p2), BV), `线性回归 30 分钟 - P2 - ${BV}.md`);

  // url 被规范化时写 source_url
  const mdSrc = B.buildNote(info, [], { url: `https://www.bilibili.com/video/${BV}/?p=1&spm_id_from=333`, fetchedAt: '2026-12-11' });
  ok('原始链接写 source_url', mdSrc.indexOf('source_url: "https://www.bilibili.com/video/' + BV + '/?p=1&spm_id_from=333"') >= 0);
  ok('url 写规范地址', mdSrc.indexOf('url: "https://www.bilibili.com/video/' + BV + '/"') >= 0);

  // 逐字稿三态：未配置 vs 失败 vs 成功
  const noteUnconf = B.buildNote(info, [], { fetchedAt: '2026-12-11', transcript: { requested: true, ok: false, unconfigured: true, segments: [] } });
  ok('未配置 → 只写提醒，不说「未取到」', noteUnconf.indexOf(B.TRANSCRIPT_UNCONFIGURED_NOTE) >= 0 && noteUnconf.indexOf('逐字稿未取到') < 0);
  ok('未配置 → transcript: false', noteUnconf.indexOf('transcript: false') >= 0);
  const noteFail = B.buildNote(info, [], { fetchedAt: '2026-12-11', transcript: { requested: true, ok: false, unconfigured: false, reason: B.errorText('transcript-rate') } });
  ok('失败 → 「逐字稿未取到：<原因>」', noteFail.indexOf('逐字稿未取到：后端限流（429）') >= 0);
  ok('失败文案不冒充未配置', noteFail.indexOf(B.TRANSCRIPT_UNCONFIGURED_NOTE) < 0);
  const noteOk = B.buildNote(info, [], {
    fetchedAt: '2026-12-11',
    transcript: { requested: true, ok: true, language: 'zh', segments: [{ start: 0, end: 3, text: '第一段' }, { start: 65, end: 70, text: '第二段' }] },
  });
  ok('成功 → [mm:ss] 行 + transcript: true', noteOk.indexOf('[00:00] 第一段') >= 0 && noteOk.indexOf('[01:05] 第二段') >= 0 && noteOk.indexOf('transcript: true') >= 0);
  ok('成功 → 写语言', noteOk.indexOf('transcript_language: "zh"') >= 0);

  // 画面文字 + 截图 23 张 → 20 + 另有 3 张
  const shots = Array.from({ length: 23 }, (_, i) => ({ t: i * 5, url: `/assets/j1/${i}.jpg` }));
  const noteOcr = B.buildNote(info, [], {
    fetchedAt: '2026-12-11',
    ocr: {
      requested: true, ok: true, base: 'https://douyin-helper.xiaozhai.dev',
      segments: [{ start: 0, end: 2, text: '幻灯片一' }], screenshots: shots,
    },
  });
  ok('画面文字小节', noteOcr.indexOf('## 画面文字') >= 0 && noteOcr.indexOf('[00:00] 幻灯片一') >= 0);
  ok('截图小节 + 绝对地址', noteOcr.indexOf('## 截图') >= 0 && noteOcr.indexOf('![t=00:00](https://douyin-helper.xiaozhai.dev/assets/j1/0.jpg)') >= 0);
  eq('截图最多列 20 张', (noteOcr.match(/!\[t=/g) || []).length, 20);
  ok('超出写「另有 3 张未列出」', noteOcr.indexOf('另有 3 张未列出') >= 0);
  ok('frontmatter screenshot_count=23 / ocr:true', noteOcr.indexOf('screenshot_count: 23') >= 0 && noteOcr.indexOf('ocr: true') >= 0);

  const noteNoShot = B.buildNote(info, [], { fetchedAt: '2026-12-11', ocr: { requested: true, ok: false, unconfigured: true, segments: [], screenshots: [] } });
  ok('未配置画面文字 → 提醒 + （没有截图）', noteNoShot.indexOf(B.OCR_UNCONFIGURED_NOTE) >= 0 && noteNoShot.indexOf('（没有截图）') >= 0);

  // 独立 --- 行被消成 —（否则 frontmatter 分隔线不唯一）
  const dash = B.normalizeInfo({ videoData: videoData({ desc: '第一行\n---\n第二行' }) }, { bvid: BV, page: 1 });
  const mdDash = B.buildNote(dash, [], { fetchedAt: '2026-12-11' });
  eq('独立 --- 行被消成 —', mdDash.split('\n').filter((l) => l === '---').length, 2);
  ok('正文保留「—」', mdDash.indexOf('\n—\n') >= 0);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [6] 页面注入层 biliInfo / biliComments（AC2/AC3/AC6）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[6] 注入层：B 站作品数据 / 评论 / 自包含');
{
  const loadPage = ({ document = null, window = null, location = null } = {}) => {
    const s = { console, URL, decodeURIComponent };
    if (document) s.document = document;
    if (window) s.window = window;
    if (location) s.location = location;
    s.globalThis = s;
    vm.createContext(s);
    vm.runInContext(pageCode, s);
    return s;
  };
  const fullState = () => ({
    __INITIAL_STATE__: {
      videoData: {
        bvid: BV, aid: 12345, cid: 111, title: '线性回归 30 分钟', desc: '简介',
        pic: 'https://i0.hdslb.com/x.jpg',
        owner: { mid: 42, name: '某UP' },
        stat: { view: 120, danmaku: 3, reply: 4, favorite: 5, coin: 6, share: 7, like: 8 },
        duration: 1801, pubdate: 1700000000,
        pages: [{ cid: 111, page: 1, part: 'P1' }, { cid: 222, page: 2, part: 'P2' }],
      },
    },
    __playinfo__: { data: { dash: { audio: [{ baseUrl: 'https://x.bilivideo.com/a.m4s' }], video: [{ baseUrl: 'https://x.bilivideo.com/v.m4s' }] } } },
  });
  const mkDoc = (opts = {}) => ({
    querySelector(sel) {
      if (sel.indexOf('canonical') >= 0) {
        return opts.canonical ? { getAttribute: () => opts.canonical, href: opts.canonical } : null;
      }
      if (sel === 'video') return opts.video === undefined ? null : opts.video;
      return null;
    },
    querySelectorAll(sel) {
      if (opts.throwOnQuery) throw new Error('selector boom');
      return opts.replies && sel.indexOf('reply-item') >= 0 ? opts.replies : [];
    },
    body: { innerText: opts.bodyText || '' },
  });

  const noPage = loadPage().PAGE.biliInfo(BV);
  ok('不在页面里 → {__err}', !!(noPage && typeof noPage.__err === 'string') && /不在 B 站页面/.test(noPage.__err), noPage && noPage.__err);

  const noState = loadPage({ document: mkDoc(), window: {}, location: { pathname: '/video/' + BV + '/' } }).PAGE.biliInfo(BV);
  ok('没有 videoData → {__err} 含「页面结构变更」', !!(noState && noState.__err) && /页面结构变更/.test(noState.__err), noState && noState.__err);

  const st = fullState();
  const page1 = loadPage({
    document: mkDoc({ video: { currentSrc: 'https://x.bilivideo.com/dom.m4s', src: '' } }),
    window: st,
    location: { pathname: '/video/' + BV + '/' },
  }).PAGE.biliInfo(BV);
  ok('ok=true / source=ssr', page1.ok === true && page1.source === 'ssr');
  eq('pageIdentity 走 pathname', page1.pageIdentity, { bvid: BV, source: 'pathname' });
  eq('裁剪后的 videoData 九类字段',
    [page1.raw.videoData.bvid, page1.raw.videoData.aid, page1.raw.videoData.title,
      page1.raw.videoData.owner.name, page1.raw.videoData.duration, page1.raw.videoData.pubdate,
      page1.raw.videoData.pages.length],
    [BV, '12345', '线性回归 30 分钟', '某UP', 1801, 1700000000, 2]);
  eq('playinfo 原样对象', page1.raw.playinfo.data.dash.audio[0].baseUrl, 'https://x.bilivideo.com/a.m4s');
  eq('videoSrc 取 currentSrc', page1.raw.videoSrc, 'https://x.bilivideo.com/dom.m4s');
  eq('debug 摘要', page1.debug, { hasState: true, hasPlayinfo: true, pages: 2 });

  const noBvPath = loadPage({
    document: mkDoc({ canonical: 'https://www.bilibili.com/video/' + BV + '/' }),
    window: fullState(),
    location: { pathname: '/list/watchlater' },
  }).PAGE.biliInfo(BV);
  eq('pathname 无 BV → 退 canonical', noBvPath.pageIdentity, { bvid: BV, source: 'canonical' });

  const noIdent = loadPage({
    document: mkDoc(),
    window: fullState(),
    location: { pathname: '/video/' },
  }).PAGE.biliInfo(BV);
  eq('都不自证 → 空 identity', noIdent.pageIdentity, { bvid: '', source: '' });

  const strPlay = loadPage({
    document: mkDoc(),
    window: { __INITIAL_STATE__: fullState().__INITIAL_STATE__, __playinfo__: JSON.stringify({ data: { dash: {} } }) },
    location: { pathname: '/video/' + BV + '/' },
  }).PAGE.biliInfo(BV);
  ok('__playinfo__ 字符串原样交给纯函数层', typeof strPlay.raw.playinfo === 'string');

  const noVideoSrc = loadPage({
    document: mkDoc({ video: { currentSrc: '', src: '' } }),
    window: fullState(),
    location: { pathname: '/video/' + BV + '/' },
  }).PAGE.biliInfo(BV);
  eq('没有 <video> 地址 → 空串', noVideoSrc.raw.videoSrc, '');

  // 评论
  const reply = (author, text, time, like) => ({
    querySelector(sel) {
      if (sel.indexOf('user-name') >= 0) return { textContent: author };
      if (sel.indexOf('content') >= 0) return { textContent: text };
      if (sel.indexOf('time') >= 0) return { textContent: time };
      if (sel.indexOf('like') >= 0) return { textContent: like };
      return null;
    },
  });
  const many = Array.from({ length: 25 }, (_, i) => reply('u' + i, '评论 ' + i, i + '小时前', String(i)));
  const cDefault = loadPage({ document: mkDoc({ replies: many }) }).PAGE.biliComments();
  eq('默认 20 条', cDefault.comments.length, 20);
  eq('hasArea=true', cDefault.hasArea, true);
  eq('字段齐全', Object.keys(cDefault.comments[0]).sort(), ['author', 'likes', 'text', 'timeText']);
  eq('limit 0 夹到 1', loadPage({ document: mkDoc({ replies: many }) }).PAGE.biliComments(0).comments.length, 1);
  eq('limit 999 夹到 50', loadPage({ document: mkDoc({ replies: many }) }).PAGE.biliComments(999).comments.length, 25);
  const empty = loadPage({ document: mkDoc({ replies: [] }) }).PAGE.biliComments(20);
  eq('没有评论节点 → hasArea:false', [empty.ok, empty.hasArea, empty.comments.length], [true, false, 0]);
  const login = loadPage({ document: mkDoc({ replies: [], bodyText: '登录后查看评论' }) }).PAGE.biliComments(20);
  eq('登录墙上下文 → login:true', login.login, true);
  const boom = loadPage({ document: mkDoc({ throwOnQuery: true }) }).PAGE.biliComments(20);
  ok('querySelectorAll 抛错 → {__err} 而不是 throw', !!(boom && boom.__err) && /收集 B 站评论失败/.test(boom.__err), boom && boom.__err);

  // 自包含 + PAGE 导出
  eq('PAGE 挂上 biliInfo / biliComments', [typeof loadPage().PAGE.biliInfo, typeof loadPage().PAGE.biliComments], ['function', 'function']);
  ok('PAGE 既有 12 键仍在', ['snapshotPage', 'elementMeta', 'clickElement', 'doubleClickElement', 'typeIntoElement', 'dragElement', 'mouseGestureElement', 'pressKeyOnElement', 'selectTextInElement', 'scrollPage', 'youtubePlayer', 'youtubeCaptionText'].every((k) => typeof loadPage().PAGE[k] === 'function'));
  for (const name of ['biliInfo', 'biliComments']) {
    const src = loadPage().PAGE[name].toString();
    let built = false;
    try { new Function('return (' + src + ')'); built = true; } catch (_) {}
    ok(`${name} 可被 new Function 单独构造（自包含）`, built);
    ok(`${name} 源码不含外层标识符`, !/BILIBILI|PAGE\.|chrome\./.test(src));
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [7] 宿主工具 bili_info / bili_note + 后端客户端（AC1–AC7）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[7] 宿主层：工具注册 / 短链 / 身份 / 转写 / OCR / 错误映射 / 令牌合规');
{
  const AUDIO = 'https://upos-sz-mirror.bilivideo.com/audio.m4s';
  const VIDEO = 'https://upos-sz-mirror.bilivideo.com/video.m4s';
  const BASE = 'https://douyin-helper.xiaozhai.dev';
  const TOKEN = 'tok-SECRET-123';
  const NOTICE = '逐字稿：未配置抖音助手后端（设置里填地址与 token 后可自动生成）';

  const resp = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
    json: async () => (body === undefined ? null : body),
  });

  const defaultRaw = () => ({
    videoData: {
      bvid: BV, aid: '1', cid: '111', title: '线性回归 30 分钟', desc: '这是简介', pic: '',
      owner: { mid: '42', name: '某UP' }, stat: { view: 100 },
      duration: 1801, pubdate: 1700000000,
      pages: [{ cid: '111', page: 1, part: 'P1' }, { cid: '222', page: 2, part: 'P2' }],
    },
    playinfo: { data: { dash: { audio: [{ baseUrl: AUDIO }], video: [{ baseUrl: VIDEO }] } } },
    videoSrc: '',
  });

  /** 宿主沙箱：只给浏览器内置对象 + 桩；fetch / sleep / now / 注入全部可替换（绝不发真实请求） */
  function loadHost(cfg = {}) {
    const state = { fetchCalls: [], injectCalls: [], sleeps: [], notes: [], tabsRemoved: [], logs: [] };
    const clock = cfg.clock || { t: 0 };
    const tab = { id: 7, status: 'complete', url: 'https://www.bilibili.com/video/' + BV + '/' };
    const tabsStub = cfg.tabs || {
      query: async () => [],
      get: async () => tab,
      create: async (o) => ({ id: 8, status: 'complete', url: (o && o.url) || '' }),
      update: async () => ({}),
      remove: async (id) => { state.tabsRemoved.push(id); },
    };
    const injectStub = cfg.inject || ((req) => {
      const name = req.func && req.func.name;
      if (name === 'biliInfo') {
        return { ok: true, source: 'ssr', pageIdentity: { bvid: BV, source: 'pathname' }, raw: defaultRaw(), debug: {} };
      }
      if (name === 'biliComments') {
        return { ok: true, comments: [{ author: '甲', text: '讲得清楚', likes: '3', timeText: '1天前' }], hasArea: true, login: false };
      }
      return { ok: false, reason: 'no-play-addr' };
    });
    const chromeStub = {
      tabs: tabsStub,
      scripting: {
        executeScript: async (req) => {
          state.injectCalls.push({ name: req.func && req.func.name, args: req.args, world: req.world });
          return [{ result: injectStub(req) }];
        },
      },
      storage: { local: { get: async () => ({}), set: async () => {} } },
    };
    const s = {
      console, URL, setTimeout, clearTimeout, AbortController,
      fetch: async (u, i) => {
        state.fetchCalls.push({ u: String(u), i: i || {} });
        if (cfg.fetchImpl) return cfg.fetchImpl(String(u), i || {}, state);
        return resp(200, {});
      },
      chrome: chromeStub,
    };
    s.globalThis = s;
    vm.createContext(s);
    const files = [];
    if (cfg.douyin === true) files.push(douyinCode);
    if (cfg.bilibili !== false) files.push(code);
    files.push(pageCode, hostCode);
    for (const f of files) vm.runInContext(f, s);
    const host = s.CHROME_HOST.makeHost({
      getDouyinBackend: () => ({
        base: cfg.base === undefined ? BASE : cfg.base,
        token: cfg.token === undefined ? TOKEN : cfg.token,
      }),
      sleep: (ms) => { state.sleeps.push(ms); return Promise.resolve(); },
      now: typeof cfg.now === 'function' ? cfg.now : () => clock.t,
      onLog: (ev) => { state.logs.push(ev); },
      saveNote: cfg.saveNote === undefined
        ? ((text, name) => state.notes.push({ text, name }))
        : cfg.saveNote,
    });
    return { s, host, state, clock, tool: (n) => host.tools.find((x) => x.name === n) };
  }

  async function runTool(env, name, input, ctx) {
    const t = env.tool(name);
    if (!t) throw new Error('工具未注册：' + name);
    try {
      return { ok: true, out: await t.run(input || {}, ctx || {}) };
    } catch (err) {
      return { ok: false, msg: String((err && err.message) || err) };
    }
  }

  // 工具注册：独立闸门
  eq('只加载 bilibili → 19 个工具', loadHost().host.tools.length, 19);
  eq('不带 bilibili / douyin → 17 个工具', loadHost({ bilibili: false, douyin: false }).host.tools.length, 17);
  eq('douyin + bilibili → 25 个工具', loadHost({ douyin: true }).host.tools.length, 25);
  ok('bili_info / bili_note 已注册', ['bili_info', 'bili_note'].every((n) => !!loadHost().tool(n)));

  {
    const info = loadHost().tool('bili_info').input_schema;
    eq('bili_info 只有 url / comments', Object.keys(info.properties).sort(), ['comments', 'url']);
    eq('bili_info required 为空', info.required, []);
    const note = loadHost().tool('bili_note').input_schema;
    eq('bili_note required 为空', note.required, []);
    eq('bili_note 7 个属性', Object.keys(note.properties).sort(),
      ['comments', 'ocr', 'ocrMaxFrames', 'p', 'saveNote', 'transcript', 'transcriptMaxWaitSec', 'url'].sort());
    eq('transcript / ocr / saveNote 是 boolean',
      [note.properties.transcript.type, note.properties.ocr.type, note.properties.saveNote.type],
      ['boolean', 'boolean', 'boolean']);
  }

  // bili_info 零外发
  {
    const env = loadHost();
    const r = await runTool(env, 'bili_info', { url: BV });
    ok('bili_info 成功', r.ok === true, r.ok ? '' : r.msg);
    eq('bili_info 零 fetch', env.state.fetchCalls.length, 0);
    ok('bili_info 报告含标题 / 数据 / 评论', /标题：线性回归 30 分钟/.test(r.out) && /播放 100/.test(r.out) && /评论（1 条/.test(r.out));
    eq('注入走 MAIN 世界（biliInfo + biliComments）', env.state.injectCalls.map((c) => c.name + '@' + c.world),
      ['biliInfo@MAIN', 'biliComments@MAIN']);
  }

  // 短链：一次 follow；拿到 BV 与页号
  {
    const env = loadHost({
      fetchImpl: () => ({ url: 'https://www.bilibili.com/video/' + BV + '/?p=2' }),
    });
    const r = await runTool(env, 'bili_info', { url: 'https://b23.tv/abcd123' });
    ok('短链解析成功', r.ok === true, r.ok ? '' : r.msg);
    eq('短链只联网一次', env.state.fetchCalls.length, 1);
    eq('短链请求 redirect:follow', env.state.fetchCalls[0].i.redirect, 'follow');
    eq('跟随后的页号生效', env.state.injectCalls.length > 0 && r.out.indexOf('分 P：2') >= 0, true);

    const env2 = loadHost({ fetchImpl: () => ({ url: '' }) });
    const r2 = await runTool(env2, 'bili_note', { url: 'https://b23.tv/abcd123' });
    ok('短链拿不到 BV → 报「短链解析失败」', r2.ok === false && r2.msg.indexOf('短链解析失败') >= 0, r2.msg && r2.msg.slice(0, 40));
    eq('短链失败不落盘', env2.state.notes.length, 0);
  }

  // 身份不符 / 不自证 → 不交付
  {
    const env = loadHost({ inject: (req) => (req.func.name === 'biliInfo'
      ? { ok: true, pageIdentity: { bvid: OTHER, source: 'pathname' }, raw: defaultRaw() }
      : { ok: true, comments: [], hasArea: false, login: false }) });
    const r = await runTool(env, 'bili_note', { url: BV });
    ok('身份不符 → 报「不一致」', r.ok === false && r.msg.indexOf('不一致') >= 0, r.msg && r.msg.slice(0, 40));
    eq('身份不符不落盘', env.state.notes.length, 0);

    const env2 = loadHost({ inject: (req) => (req.func.name === 'biliInfo'
      ? { ok: true, pageIdentity: { bvid: '', source: '' }, raw: defaultRaw() }
      : { ok: true, comments: [], hasArea: false, login: false }) });
    const r2 = await runTool(env2, 'bili_note', { url: BV });
    ok('页面不自证 → 报「无法确认」', r2.ok === false && r2.msg.indexOf('无法确认') >= 0, r2.msg && r2.msg.slice(0, 40));
    eq('不自证不落盘', env2.state.notes.length, 0);
  }

  // bili_note 成功（未配置后端 → 提醒 + transcript:false）
  {
    const env = loadHost({ token: '' });
    const r = await runTool(env, 'bili_note', { url: BV });
    ok('笔记保存成功', r.ok === true && r.out.indexOf('已保存笔记') >= 0, r.ok ? '' : r.msg);
    eq('只落盘一次', env.state.notes.length, 1);
    eq('文件名 <标题> - <bvid>.md', env.state.notes[0].name, `线性回归 30 分钟 - ${BV}.md`);
    ok('md 含简介/数据/评论', /## 简介/.test(env.state.notes[0].text) && /## 数据/.test(env.state.notes[0].text) && /## 评论/.test(env.state.notes[0].text));
    ok('未配置 → 正文提醒', env.state.notes[0].text.indexOf(NOTICE) >= 0);
    ok('未配置 → transcript: false', /transcript: false/.test(env.state.notes[0].text));
    eq('未配置 → 零 fetch', env.state.fetchCalls.length, 0);
    ok('saveNote:false 只回预览', (await runTool(loadHost(), 'bili_note', { url: BV, saveNote: false })).out.indexOf('未落盘') >= 0);
  }

  // 转写请求形状 + 成功
  {
    const env = loadHost({
      fetchImpl: (u) => {
        if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'j1' });
        return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '第一段' }, { start: 4, end: 9, text: '第二段' }] });
      },
    });
    const r = await runTool(env, 'bili_note', { url: BV });
    ok('转写成功 → 摘要写段数', r.ok === true && r.out.indexOf('逐字稿：2 段') >= 0, r.out && r.out.slice(0, 80));
    const post = env.state.fetchCalls.find((c) => c.u.endsWith('/v1/transcribe'));
    ok('POST 到 /v1/transcribe', !!post);
    eq('body 精确（media_url + referer + lang）', JSON.parse(post.i.body || '{}'),
      { media_url: AUDIO, referer: 'https://www.bilibili.com/', lang: 'zh' });
    eq('authorization 头', (post.i.headers || {}).authorization, 'Bearer ' + TOKEN);
    eq('credentials=omit', post.i.credentials, 'omit');
    ok('轮询间隔 2s（注入 sleep）', env.state.sleeps.every((ms) => ms === 2000));
    ok('笔记 frontmatter transcript: true', /transcript: true/.test(env.state.notes[0].text));
    ok('正文含 [00:00] 分段', env.state.notes[0].text.indexOf('[00:00] 第一段') >= 0);
    ok('URL 与返回文本都不含 token',
      env.state.fetchCalls.every((c) => c.u.indexOf(TOKEN) < 0) && r.out.indexOf(TOKEN) < 0 && env.state.notes[0].text.indexOf(TOKEN) < 0);
  }

  // 错误映射：401 / 429 / 500 / 400 / 404 / 超时 → 笔记仍落盘
  {
    const cases = [
      { status: 401, word: '401' },
      { status: 429, word: '429' },
      { status: 500, word: '5xx' },
      { status: 400, word: 'HTTP 400' },
      { status: 404, word: 'HTTP 404' },
    ];
    for (const c of cases) {
      const env = loadHost({ fetchImpl: () => resp(c.status, { detail: 'x' }) });
      const r = await runTool(env, 'bili_note', { url: BV });
      ok(`HTTP ${c.status} → 笔记仍落盘且写明原因`,
        r.ok === true && env.state.notes.length === 1 && env.state.notes[0].text.indexOf('逐字稿未取到') >= 0
        && env.state.notes[0].text.indexOf(c.word) >= 0, r.ok ? '' : r.msg);
      eq(`HTTP ${c.status} → 只发一次 POST`, env.state.fetchCalls.filter((x) => x.u.endsWith('/v1/transcribe')).length, 1);
    }
    const clock = { t: 0 };
    const envT = loadHost({
      clock,
      now: () => { clock.t += 2000; return clock.t; },
      fetchImpl: (u) => (u.endsWith('/v1/transcribe') ? resp(202, { jobId: 'j2' }) : resp(200, { status: 'running' })),
    });
    const rT = await runTool(envT, 'bili_note', { url: BV, transcriptMaxWaitSec: 30 });
    ok('超时 → 「转写超时」且笔记仍落盘',
      rT.ok === true && envT.state.notes.length === 1 && envT.state.notes[0].text.indexOf('转写超时') >= 0, rT.ok ? '' : rT.msg);
  }

  // OCR：请求形状 + 23 张截图 → 20 + 另有 3 张
  {
    const shots = Array.from({ length: 23 }, (_, i) => ({ t: i * 5, url: `/assets/o1/${i}.jpg` }));
    const env = loadHost({
      fetchImpl: (u) => {
        if (u.endsWith('/v1/ocr')) return resp(202, { jobId: 'o1' });
        return resp(200, { status: 'done', language: 'zh', ocr_segments: [{ start: 0, end: 2, text: '幻灯片一' }], screenshots: shots });
      },
    });
    const r = await runTool(env, 'bili_note', { url: BV, ocr: true, transcript: false });
    ok('OCR 成功 → 摘要写截图数', r.ok === true && r.out.indexOf('画面文字：1 段 · 截图 23 张') >= 0, r.out && r.out.slice(0, 100));
    const post = env.state.fetchCalls.find((c) => c.u.endsWith('/v1/ocr'));
    const body = JSON.parse((post && post.i.body) || '{}');
    eq('OCR body 用视频直链 + referer', [body.media_url, body.referer], [VIDEO, 'https://www.bilibili.com/']);
    eq('OCR 默认 40 帧 / 1 秒', [body.max_frames, body.interval_sec], [40, 1]);
    const md = env.state.notes[0].text;
    eq('正文最多 20 张截图', (md.match(/!\[t=/g) || []).length, 20);
    ok('超出写「另有 3 张未列出」', md.indexOf('另有 3 张未列出') >= 0);
    ok('OCR 小节与 frontmatter', md.indexOf('## 画面文字') >= 0 && /screenshot_count: 23/.test(md) && /ocr: true/.test(md));
    ok('OCR 时 transcript:false 不产生逐字稿小节', md.indexOf('## 逐字稿') < 0);
    ok('截图绝对地址指向后端 /assets/', md.indexOf('![t=00:00](https://douyin-helper.xiaozhai.dev/assets/o1/0.jpg)') >= 0);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [8] skill 文档 + 索引 + 挂载顺序（AC8）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[8] skill bilibili-to-markdown / index.json / sidepanel 挂载顺序');
{
  const raw = await readFile('skills/bilibili-to-markdown.md', 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw.trim() + '\n');
  const front = m ? m[1] : '';
  const body = m ? m[2] : raw;
  const field = (name) => {
    const r = new RegExp('^' + name + ':\\s*(.+)$', 'm').exec(front);
    return r ? r[1].trim() : '';
  };
  eq('frontmatter id', field('id'), 'bilibili-to-markdown');
  ok('name / description 非空', field('name').length > 0 && field('description').length > 0);
  ok('requires 含 bili_note', /requires:\s*\[[^\]]*bili_note/.test(front), field('requires'));
  ok('正文非空', body.replace(/\s+/g, '').length > 200);

  const required = ['## 默认交付：学习笔记', '## 工具与形态', '## 成本', '## 为什么没有字幕', '## 失败语义', '## 纪律'];
  for (const h of required) ok(`含小节「${h}」`, body.indexOf(h) >= 0);
  const words = ['一句话结论', '概念卡', '操作步骤', '原理与公式', '易错点', '自测题', '时间锚点',
    'save_note', 'saveNote:false', 'transcript:false', '只读', '1080P', '大会员', '番剧', 'wbi 签名'];
  for (const w of words) ok(`正文含「${w}」`, body.indexOf(w) >= 0);

  const idx = JSON.parse(await readFile('skills/index.json', 'utf8'));
  ok('index.json 收录 bilibili-to-markdown.md', idx.indexOf('bilibili-to-markdown.md') >= 0);
  const files = (await readdir('skills')).filter((f) => f.endsWith('.md')).sort();
  eq('index.json 覆盖全部 .md', idx.slice().sort(), files);
  for (const f of idx) {
    let exists = true;
    try { await readFile(path.join('skills', f), 'utf8'); } catch (_) { exists = false; }
    ok(`index 条目存在：${f}`, exists);
  }

  const html = await readFile('sidepanel.html', 'utf8');
  const atBili = html.indexOf('src="lib/bilibili.js"');
  const atHost = html.indexOf('src="lib/host-chrome.js"');
  ok('sidepanel 挂载 lib/bilibili.js', atBili > 0);
  ok('bilibili.js 在 host-chrome.js 之前', atBili > 0 && atHost > 0 && atBili < atHost);
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);