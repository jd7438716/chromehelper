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

  // 工具注册：独立闸门（基础 24 = 21 + page_wait / page_dom + tab_record）
  eq('只加载 bilibili → 30 个工具', loadHost().host.tools.length, 30);
  eq('不带 bilibili / douyin → 24 个工具', loadHost({ bilibili: false, douyin: false }).host.tools.length, 24);
  eq('douyin + bilibili → 38 个工具（douyin + backend_jobs）', loadHost({ douyin: true }).host.tools.length, 38);
  ok('bili_info / bili_note 已注册', ['bili_info', 'bili_note'].every((n) => !!loadHost().tool(n)));

  {
    const info = loadHost().tool('bili_info').input_schema;
    eq('bili_info 只有 url / comments', Object.keys(info.properties).sort(), ['comments', 'url']);
    eq('bili_info required 为空', info.required, []);
    const note = loadHost().tool('bili_note').input_schema;
    eq('bili_note required 含 tags', note.required, ['tags']);
    eq('bili_note 10 个属性（含目录 folder / 标签 tags）', Object.keys(note.properties).sort(),
      ['comments', 'folder', 'ocr', 'ocrMaxFrames', 'p', 'saveNote', 'tags', 'transcript', 'transcriptMaxWaitSec', 'url'].sort());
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

/* ════════════════════════════════════════════════════════════════════════════
 * [9] 合集纯函数（AC1/AC3/AC4/AC7）：列表归一 / BV 去重 / 去重索引 / 进度 / 熔断 / md 组装
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[9] 合集纯函数：列表归一 / BV / 去重 / 进度 / 熔断 / 合集 md');
{
  const mkBv = (i) => 'BV1' + String(i).padStart(8, '0') + 'x';
  const LIST = 'https://space.bilibili.com/12345/lists/678?type=season';
  const LIST_NOISY = 'https://space.bilibili.com/12345/lists/678?type=season&spm_id_from=333.999&vd_source=abc&utm_source=x#foo';
  const LIST_REORDER = 'https://space.bilibili.com/12345/lists/678?spm_id_from=1&type=season';
  const SERIES = 'https://space.bilibili.com/12345/channel/seriesdetail?sid=99';

  // 列表 URL 白名单 / 归一 / key
  ok('isListUrl 认 lists', B.isListUrl(LIST) === true);
  ok('isListUrl 认 seriesdetail / collectiondetail',
    B.isListUrl(SERIES) === true && B.isListUrl('https://space.bilibili.com/1/channel/collectiondetail?sid=2') === true);
  ok('isListUrl 拒绝单作品 / 番剧 / 空间整页 / 搜索 / 外域',
    !B.isListUrl('https://www.bilibili.com/video/' + BV)
    && !B.isListUrl('https://www.bilibili.com/bangumi/play/ep1')
    && !B.isListUrl('https://www.bilibili.com/cheese/play/ss1')
    && !B.isListUrl('https://space.bilibili.com/12345')
    && !B.isListUrl('https://search.bilibili.com/all?keyword=x')
    && !B.isListUrl('https://space.bilibili.com.evil.example/1/lists/2'));
  ok('isListUrl 无协议也能认', B.isListUrl('space.bilibili.com/12345/lists/678') === true);
  const key = B.collectionKey(LIST);
  ok('collectionKey 形态 bili:collection:<8hex>', /^bili:collection:[0-9a-f]{8}$/.test(key), key);
  eq('易变参数 / 顺序 / hash 不影响归一', B.normListUrl(LIST_NOISY), B.normListUrl(LIST));
  eq('参数顺序不影响归一', B.normListUrl(LIST_REORDER), B.normListUrl(LIST));
  eq('重新排序后 key 不变', B.collectionKey(LIST_NOISY), key);
  ok('不同列表 → 不同 key', B.collectionKey(SERIES) !== key);
  eq('非列表 → 空 key', B.collectionKey('https://www.bilibili.com/video/' + BV), '');
  eq('空 / 垃圾 → 空 key', [B.collectionKey(''), B.collectionKey('foo'), B.collectionKey(null)], ['', '', '']);
  ok('normListUrl 不带协议、去尾斜杠',
    B.normListUrl('https://space.bilibili.com/12345/lists/678/?type=season').indexOf('://') < 0
    && B.normListUrl('https://space.bilibili.com/12345/lists/678/?type=season') === 'space.bilibili.com/12345/lists/678?type=season');

  // BV 归一
  eq('绝对 / 协议相对 / 裸 BV / 脏值 / 重复 → 去重保序',
    B.normalizeListIdsAll([
      'https://www.bilibili.com/video/' + BV + '?spm_id_from=333.999',
      '//www.bilibili.com/video/' + BV2,
      BV2, OTHER, 'https://example.com/x', null, {}, 5, '',
    ]),
    [BV, BV2, OTHER]);
  const many = Array.from({ length: 600 }, (_, i) => mkBv(i));
  eq('limit 缺省 = 不限', B.normalizeListIds(many).length, 600);
  eq('limit 0 = 不限', B.normalizeListIds(many, 0).length, 600);
  eq('limit 2 = 2', B.normalizeListIds(many, 2).length, 2);
  eq('limit 1000 夹 500', B.normalizeListIds(many, 1000).length, 500);
  eq("limit '' / NaN / 负数 → 不限", [B.normalizeListIds(many, '').length, B.normalizeListIds(many, 'x').length, B.normalizeListIds(many, -3).length], [600, 600, 600]);
  ok('脏输入不抛错', Array.isArray(B.normalizeListIds('not-array')));

  // 去重索引三件套
  eq('filterSeen 脏 seen 当空索引', B.filterSeen([BV, BV2], null), { kept: [BV, BV2], skipped: 0 });
  eq('filterSeen 跳过已见（值必须是对象）',
    B.filterSeen([BV, BV2], { [BV]: { title: 't' }, [BV2]: 'oops' }), { kept: [BV2], skipped: 1 });
  const merged = B.mergeSeen({}, [
    { id: BV, title: '旧', fetchedAt: '2026-01-01T00:00:00.000Z', listKey: 'k1' },
    { id: BV, title: '新', fetchedAt: '2026-02-01T00:00:00.000Z', listKey: 'k2' },
    { id: 'not-a-bv', title: 'x' },
  ]);
  eq('mergeSeen 首次 listKey 保留、title 刷新', [merged[BV].listKey, merged[BV].title], ['k1', '新']);
  eq('mergeSeen 拒绝非法 id', Object.keys(merged).length, 1);
  const seen5 = {};
  for (let i = 0; i < 5; i++) seen5[mkBv(i)] = { title: 't' + i, fetchedAt: '2026-01-0' + (i + 1) + 'T00:00:00Z', listKey: 'k' };
  eq('pruneSeen 保留最新 2 条', Object.keys(B.pruneSeen(seen5, 2)).sort(), [mkBv(3), mkBv(4)].sort());
  eq('pruneSeen <=0 → 空', B.pruneSeen(seen5, 0), {});
  eq('pruneSeen 脏值 → 空', B.pruneSeen(null, 5), {});
  const big = {};
  for (let i = 0; i < 5005; i++) big[mkBv(i)] = { title: '', fetchedAt: new Date(1700000000000 + i * 1000).toISOString(), listKey: '' };
  eq('pruneSeen 默认上限 5000', Object.keys(B.pruneSeen(big)).length, 5000);

  // 进度
  eq('pendingIds 去掉已完成、保持顺序', B.pendingIds([BV, BV2, OTHER], { v: 1, done: [BV2] }), [BV, OTHER]);
  eq('pendingIds 垃圾进度 → 全返回', [B.pendingIds([BV], null), B.pendingIds([BV], { done: 'x' })], [[BV], [BV]]);
  const p1 = B.mergeProgress(null, [BV], { url: 'u', at: 't1' });
  eq('首次合并', p1, { v: 1, url: 'u', done: [BV], updatedAt: 't1' });
  eq('并集幂等 + 保持首次顺序', B.mergeProgress(p1, [BV2, BV], { at: 't2' }).done, [BV, BV2]);
  eq('垃圾 prev 容错', B.mergeProgress({ done: 'x' }, [BV], {}).done, [BV]);

  // 熔断
  eq('风控 → risk', [B.breakerState(1, '被风控拦截：验证码').kind, B.breakerState(1, '访问过于频繁 412').kind], ['risk', 'risk']);
  eq('登录 → login', B.breakerState(1, '需要登录：请先登录').kind, 'login');
  eq('登录优先于风控（同一消息含两者）', B.breakerState(1, '需要登录 403').kind, 'login');
  // AC2：裸数字不是风控证据，只有「HTTP/状态码 + 412/429」与明确短语才算（T6 新增）
  // std: STD-057 | RFC 9110 | 状态码需要语义上下文；反例集与 AC2 原文逐字一致
  eq('风控反例 412/4290/1403/速度 429 → 不触发',
    ['412', '4290', '1403', '速度 429'].map((t) => B.breakerState(1, t).stop), [false, false, false, false]);
  eq('HTTP 412 仍触发', B.breakerState(1, 'HTTP 412').kind, 'risk');
  eq('状态码 429 仍触发', B.breakerState(1, '状态码 429').kind, 'risk');
  eq('短语仍触发', [B.breakerState(1, '访问过于频繁').kind, B.breakerState(1, '验证码').kind], ['risk', 'risk']);
  eq('登录优先于 HTTP 403', B.breakerState(1, '需要登录 HTTP 403').kind, 'login');
  eq('连续 3 → fails', [B.breakerState(3, '页面结构变更').stop, B.breakerState(3, 'x').kind], [true, 'fails']);
  eq('连续 2 不停', B.breakerState(2, '页面结构变更').stop, false);
  eq('脏 consecutive 收敛', B.breakerState('3', 'x').kind, 'fails');
  eq('0 次 + 空错误 → 不停', B.breakerState(0, undefined), { stop: false, kind: '', reason: '' });
  ok('风控 reason 是中文且不回显英文原文', /被风控拦截/.test(B.breakerState(1, '风控').reason) && !/[A-Za-z]{4,}/.test(B.breakerState(1, '风控').reason));

  // 合集 md 组装
  const infoA = {
    bvid: BV, title: '标题 A', owner: { mid: '42', name: '某UP' }, desc: '这是简介', duration: 1801, pubDate: '2023-11-15',
    stat: { view: 12000, danmaku: 3, reply: 4, favorite: 5, coin: 6, like: 7, share: 8 },
    statsKnown: true,
    statsFound: { view: true, danmaku: true, reply: true, favorite: true, coin: true, like: true, share: true },
  };
  const infoB = { bvid: BV2, title: '', owner: {}, statsKnown: false, duration: 0, pubDate: '' };
  const doc = B.buildCollection({
    items: [{ info: infoA, comments: [{ text: '第一条评论' }] }, { info: infoB, comments: [], commentsReason: '评论区未加载' }],
    failures: [{ id: OTHER, error: '被风控拦截：x' }],
    url: LIST,
    fetchedAt: '2026-12-11',
    stopReason: '被风控拦截：x',
    untried: 2,
  });
  const md = doc.md;
  ok('文件名 ^B站合集 - N条 - date.md$', /^B站合集 - 2条 - \d{4}-\d{2}-\d{2}\.md$/.test(doc.fileName), doc.fileName);
  eq('frontmatter 6 键顺序', md.split('\n---\n')[0].split('\n').slice(1).map((l) => l.split(':')[0]),
    ['title', 'collection_url', 'fetched', 'count', 'skipped_duplicates', 'source']);
  ok('title / count / source', md.indexOf('title: "B站合集 - 2条 - 2026-12-11"') >= 0 && /^count: 2$/m.test(md) && md.indexOf('source: "bilibili-collection"') >= 0);
  ok('目录表头 + 2 行', md.indexOf('| # | 标题 | BV号 |') >= 0 && md.split('\n').filter((l) => /^\| \d+ \|/.test(l)).length === 2);
  ok('空标题 → B站视频 <id>', md.indexOf('B站视频 ' + BV2) >= 0);
  ok('数据行逐项 + 评论摘要', md.indexOf('播放 1.2 万') >= 0 && md.indexOf('评论摘要：1 条（最新：第一条评论）') >= 0);
  ok('0 评论 → 带原因', md.indexOf('评论摘要：0 条（评论区未加载）') >= 0);
  ok('未完成小节：失败逐条 + 未尝试', md.indexOf('## 未完成') >= 0 && md.indexOf('- ' + OTHER + '：被风控拦截：x') >= 0 && md.indexOf('- （后续 2 条未尝试：被风控拦截：x）') >= 0);
  const clean = B.buildCollection({ items: [{ info: infoA, comments: [] }], failures: [], url: LIST, fetchedAt: '2026-12-11' });
  ok('无失败且无未尝试 → 不出现未完成小节', clean.md.indexOf('## 未完成') < 0);
  ok('未知统计写「未取到」不写 0', clean.md.indexOf('- 数据：') >= 0
    && B.buildCollection({ items: [{ info: infoB, comments: [] }], failures: [], url: LIST, fetchedAt: '2026-12-11' }).md.indexOf('- 数据：未取到') >= 0);
  const partial = B.buildCollection({
    items: [{ info: Object.assign({}, infoA, { statsKnown: true, statsFound: { view: false, danmaku: false, reply: false, favorite: false, coin: false, like: true, share: false } }), comments: [] }],
    failures: [], url: LIST, fetchedAt: '2026-12-11',
  });
  ok('部分已知 → 缺失项写「未取到」、已知项写数值', partial.md.indexOf('播放 未取到') >= 0 && partial.md.indexOf('点赞 7') >= 0);
  const piped = B.buildCollection({ items: [{ info: Object.assign({}, infoA, { title: 'a|b\nc' }), comments: [] }], failures: [], url: LIST, fetchedAt: '2026-12-11' });
  ok('表格 | 转义 + 换行压单行', piped.md.indexOf('a\\|b c') >= 0 && piped.md.indexOf('## a|b c') >= 0);
  const bigItems = Array.from({ length: 51 }, (_, i) => ({ info: { bvid: mkBv(i), title: 'T' + i }, comments: [] }));
  const bigDoc = B.buildCollection({ items: bigItems, failures: [], url: LIST, fetchedAt: '2026-12-11' });
  ok('>50 条只加提示不截断', bigDoc.count === 51 && bigDoc.md.indexOf('超过 50 条，建议按批查看') >= 0 && bigDoc.md.split('\n').filter((l) => /^\| \d+ \|/.test(l)).length === 51);
  const skippedDoc = B.buildCollection({ items: [{ info: infoA, comments: [] }], failures: [], url: LIST, fetchedAt: '2026-12-11', skippedDuplicates: 3 });
  ok('skipped_duplicates 整数 + 来源行提示', /^skipped_duplicates: 3$/m.test(skippedDoc.md) && skippedDoc.md.indexOf('跳过重复 3 条') >= 0);
  const trUnconf = B.buildCollection({ items: [{ info: infoA, comments: [], transcript: { requested: true, ok: false, unconfigured: true, segments: [] } }], failures: [], url: LIST, fetchedAt: '2026-12-11' });
  ok('逐字稿未配置 → 单源提醒', trUnconf.md.indexOf(B.TRANSCRIPT_UNCONFIGURED_NOTE) >= 0 && trUnconf.md.indexOf('逐字稿未取到') < 0);
  const trOk = B.buildCollection({ items: [{ info: infoA, comments: [], transcript: { requested: true, ok: true, segments: [{ start: 0, text: 'a' }, { start: 65, text: 'b' }] } }], failures: [], url: LIST, fetchedAt: '2026-12-11' });
  ok('逐字稿成功 → 段数 + [mm:ss] 行', trOk.md.indexOf('- 逐字稿：2 段') >= 0 && trOk.md.indexOf('  - [00:00] a') >= 0 && trOk.md.indexOf('  - [01:05] b') >= 0);
  const trFail = B.buildCollection({ items: [{ info: infoA, comments: [], transcript: { requested: true, ok: false, reason: B.errorText('transcript-rate') } }], failures: [], url: LIST, fetchedAt: '2026-12-11' });
  ok('逐字稿失败 → 「逐字稿未取到：原因」', trFail.md.indexOf('逐字稿未取到：后端限流（429）') >= 0);
  const dash = B.buildCollection({ items: [{ info: Object.assign({}, infoA, { desc: '第一行\n---\n第二行' }), comments: [] }], failures: [], url: LIST, fetchedAt: '2026-12-11' });
  eq('独立 --- 行被消成 —', dash.md.split('\n').filter((l) => l === '---').length, 2);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [10] 页面枚举 biliListIds（AC1/AC6/AC7）：假 DOM / 去重 / limit / 停止条件 / 只读 / 登录风控
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[10] 注入层 PAGE.biliListIds：假 DOM / 停止条件 / 只读');
{
  function listPageEnv(cfg = {}) {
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
      location: { pathname: '/12345/lists/678', search: '' },
    };
    s.globalThis = s;
    vm.createContext(s);
    vm.runInContext(pageCode, s);
    return s.PAGE;
  }
  const mkBv = (i) => 'BV1' + String(i).padStart(8, '0') + 'x';
  const videoHref = (id) => 'https://www.bilibili.com/video/' + id + '?spm_id_from=333.999';

  ok('PAGE.biliListIds 是函数', typeof listPageEnv().biliListIds === 'function');
  ok('既有注入函数仍在', ['snapshotPage', 'clickElement', 'biliInfo', 'biliComments', 'douyinListIds', 'youtubePlayer']
    .every((k) => typeof listPageEnv()[k] === 'function'));

  const r1 = await listPageEnv({ rounds: [[videoHref(BV), videoHref(BV2)], [videoHref(BV), videoHref(OTHER)]], scrollHeight: 320 })
    .biliListIds(20, { limit: 0, delayMs: 0 });
  eq('去重保序（文档顺序）', r1.ids, [BV, BV2, OTHER]);
  ok('返回形状', r1.ok === true && typeof r1.scanned === 'number' && typeof r1.atEnd === 'boolean' && typeof r1.reason === 'string');

  const r2 = await listPageEnv({ rounds: [[videoHref(BV), videoHref(BV2), videoHref(OTHER)]] }).biliListIds(20, { limit: 2, delayMs: 0 });
  eq('limit 提前停 ids', r2.ids, [BV, BV2]);
  eq('limit 提前停 reason', r2.reason, '达到上限');

  const r3 = await listPageEnv({ rounds: [[videoHref(BV)]], scrollHeight: 300, clientHeight: 100 }).biliListIds(20, { delayMs: 0 });
  eq('已到底 ids / reason / atEnd', [r3.ids, r3.reason, r3.atEnd], [[BV], '已到底', true]);

  const r4 = await listPageEnv({ readonly: true }).biliListIds(20, { delayMs: 0 });
  eq('无法滚动', r4.reason, '无法滚动');

  const r5 = await listPageEnv({ scrollHeight: 100000, clientHeight: 100 }).biliListIds(20, { delayMs: 0 });
  eq('连续 5 轮无新增', r5.reason, '连续 5 轮无新增');

  const noDoc = { console, URL, setTimeout, Promise };
  noDoc.globalThis = noDoc;
  vm.createContext(noDoc);
  vm.runInContext(pageCode, noDoc);
  const r6 = await noDoc.PAGE.biliListIds(3, { delayMs: 0 });
  ok('无 document → __err', !!r6 && typeof r6.__err === 'string' && /不在 B 站页面/.test(r6.__err), r6 && r6.__err);

  const r7 = await listPageEnv({ scrollHeight: 1000000 }).biliListIds(99, { delayMs: 0 });
  ok('maxScroll 夹 1..20', r7.scanned >= 1 && r7.scanned <= 20, 'scanned=' + r7.scanned);

  // 0 / 缺省 = 不限轮次：每轮新增 1 条、滚动容器一直没到底 → 跑到 25 轮（> 20 的夹取上限）
  const manyRounds = Array.from({ length: 25 }, (_, i) => [videoHref(mkBv(i + 1))]);
  const r8 = await listPageEnv({ rounds: manyRounds, scrollHeight: 10000000, clientHeight: 100 }).biliListIds(0, { limit: 0, delayMs: 0 });
  eq('maxScroll 0 = 不限（跑满 25 轮新增）', r8.ids.length, 25);

  const login = await listPageEnv({ bodyText: '登录后查看合集' }).biliListIds(5, { delayMs: 0 });
  eq('登录墙 → login:true + 中文 reason', [login.login, login.reason], [true, '需要登录']);
  const risk = await listPageEnv({ bodyText: '访问过于频繁，请稍后再试' }).biliListIds(5, { delayMs: 0 });
  eq('风控文本 → risk:true + 中文 reason', [risk.risk, risk.reason], [true, '被风控拦截']);

  // AC2：页面统计数字（412 播放 / 429 弹幕 / 14120 点赞）不得被当成风控（T6 新增）
  // std: STD-057 | RFC 9110 | body.innerText 里的裸数字不是状态码证据
  const stats = await listPageEnv({ bodyText: '共 412 播放 · 429 弹幕 · 14120 点赞', rounds: [[videoHref(BV), videoHref(BV2)]] })
    .biliListIds(5, { delayMs: 0 });
  eq('页面统计数字不误判', [stats.ids.length, !!stats.risk], [2, false]);

  const src = String(listPageEnv().biliListIds);
  for (const bad of ['.click(', 'dispatchEvent(', 'innerHTML =', 'removeChild(']) ok('只读：源码不含 ' + bad, src.indexOf(bad) < 0);
  ok('源码不引用宿主对象（BILIBILI / PAGE.）', src.indexOf('BILIBILI') < 0 && src.indexOf('PAGE.') < 0);
  let built = false;
  try { new Function('return (' + src + ')'); built = true; } catch (_) {}
  ok('可被 new Function 单独构造（自包含）', built);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [11b] VIDEO.listMatch：列表身份纯函数反例（AC3 / AC4 后半句）
 *   独立只读 sandbox 载入 lib/video.js；宿主级不匹配由 dev/test-video.mjs [19] 覆盖
 *   std: STD-005 | OWASP ASVS 4.0.3 V5 | 身份校验 fail-closed：不一致/混入/无证据一律 false
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[11b] VIDEO.listMatch：列表身份纯函数反例（AC3）');
{
  const videoCode2 = await readFile('lib/video.js', 'utf8');
  const vs = { console, URL, Date, JSON };
  vs.globalThis = vs;
  vm.createContext(vs);
  vm.runInContext(videoCode2, vs);
  const V = vs.VIDEO;

  eq('listId 一致 → ok', V.listMatch('PLabcdefghij', 'PLabcdefghij', ['PLabcdefghij']).ok, true);
  eq('listId 不一致 → 不匹配', [V.listMatch('PLabcdefghij', 'PLzzzzzzzzzz', ['PLzzzzzzzzzz']).ok,
    V.listMatch('PLabcdefghij', 'PLzzzzzzzzzz', ['PLzzzzzzzzzz']).reason], [false, 'page-list-differs']);
  eq('只有 DOM 证据且含本列表 → ok', V.listMatch('PLabcdefghij', '', ['PLabcdefghij']).ok, true);
  eq('DOM 混入别的列表 → 不匹配', V.listMatch('PLabcdefghij', '', ['PLabcdefghij', 'PLzzzzzzzzzz']).reason, 'dom-list-mixed');
  eq('两侧无证据 → fail-closed', V.listMatch('PLabcdefghij', '', []).reason, 'no-identity');
}

/* ════════════════════════════════════════════════════════════════════════════
 * [11] 宿主集成 bili_collection（AC1/AC3/AC4/AC5/AC6）：schema / 单文件 / 续跑 / reset / 风控 / 限速
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[11] 宿主层：bili_collection 流水线（宿主桩 + 虚拟时钟）');
{
  const LIST = 'https://space.bilibili.com/12345/lists/678?type=season';
  const mkBv = (i) => 'BV1' + String(i).padStart(8, '0') + 'x';
  const keyOf = (u) => B.collectionKey(u);

  function listHost(cfg = {}) {
    const store = Object.assign({}, cfg.store || {});
    const state = { saved: [], removedKeys: [], removed: [], created: [], inject: [], sleeps: [] };
    const listUrl = cfg.listUrl || LIST;
    const existing = cfg.existingTabs || [{ id: 1, status: 'complete', url: listUrl }];
    const defaultPage = (id) => ({
      ok: true,
      pageIdentity: { bvid: id, source: 'pathname' },
      raw: {
        videoData: {
          bvid: id, aid: '1', cid: '1', title: '作品 ' + id, desc: '简介', pic: '',
          owner: { mid: '42', name: 'UP' }, stat: { view: 100 }, duration: 60, pubdate: 0,
          pages: [{ cid: '1', page: 1, part: '' }],
        },
        playinfo: null,
        videoSrc: '',
      },
    });
    const tabs = {
      query: async () => existing,
      get: async (id) => {
        const hit = existing.find((t) => t.id === id);
        if (hit) return hit;
        const made = state.created.find((c) => c.id === id);
        return made ? { id, status: 'complete', url: made.url } : { id, status: 'complete', url: listUrl };
      },
      create: async (o) => {
        const id = 100 + state.created.length;
        state.created.push({ id, url: (o && o.url) || '' });
        return { id };
      },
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
          if (name === 'biliListIds') {
            return [{ result: { ok: true, ids: (cfg.ids || []).slice(), scanned: 1, atEnd: false, noNewRounds: 0, reason: '轮次上限' } }];
          }
          if (name === 'biliInfo') {
            const id = String(req.args[0]);
            const page = cfg.infoFor ? cfg.infoFor(id) : null;
            if (page && page.__err) return [{ result: page }];
            return [{ result: page || defaultPage(id) }];
          }
          if (name === 'biliComments') return [{ result: { ok: true, comments: [], hasArea: false, login: false } }];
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
    const s = { console, URL, setTimeout, clearTimeout, AbortController, fetch: async () => ({ url: '' }), chrome: chromeStub };
    let vnow = 1700000000000;
    const FakeDate = class extends Date { static now() { return vnow; } };
    s.Date = FakeDate;
    s.globalThis = s;
    vm.createContext(s);
    for (const f of [code, pageCode, hostCode]) vm.runInContext(f, s);
    const host = s.CHROME_HOST.makeHost({
      getDouyinBackend: () => ({ base: '', token: '' }),
      sleep: (ms) => { state.sleeps.push(ms); vnow += Number(ms) || 0; return Promise.resolve(); },
      now: () => vnow,
      saveNote: (md, name) => state.saved.push({ md, name }),
      onLog: () => {},
    });
    const tool = host.tools.find((t) => t.name === 'bili_collection');
    return { host, tool, state, store, listUrl };
  }
  async function runTool(env, input) {
    if (!env.tool) throw new Error('工具未注册：bili_collection');
    try { return { ok: true, out: await env.tool.run(input || {}, {}) }; }
    catch (err) { return { ok: false, msg: String((err && err.message) || err) }; }
  }

  // schema / 注册
  {
    const env = listHost({ ids: [] });
    ok('bili_collection 已注册', !!env.tool);
    const p = env.tool.input_schema.properties || {};
    eq('schema 4 属性类型', [p.url && p.url.type, p.limit && p.limit.type, p.intervalMs && p.intervalMs.type, p.reset && p.reset.type],
      ['string', 'integer', 'integer', 'boolean']);
    eq('required 含 tags', env.tool.input_schema.required, ['tags']);
    const desc = env.tool.description || '';
    for (const w of ['默认不限量', '只读', '不点赞', '不收藏']) ok('描述含「' + w + '」', desc.indexOf(w) >= 0);
    ok('limit 描述：0 或省略 = 不限 / 上限 500', /0 或省略 = 不限/.test(p.limit.description) && /上限 500/.test(p.limit.description));
    ok('intervalMs 描述：默认 2500 / 下限 1500', /默认 2500/.test(p.intervalMs.description) && /下限 1500/.test(p.intervalMs.description));
    ok('reset 描述写明不动 bili:seen', /bili:seen/.test(p.reset.description));
  }
  // 非列表页被拒
  for (const u of ['https://www.bilibili.com/video/' + BV, 'https://www.bilibili.com/bangumi/play/ep1']) {
    const env = listHost({ ids: [] });
    const r = await runTool(env, { url: u });
    ok('非列表页被拒：' + u.slice(0, 38), r.ok === false && /合集|系列页/.test(r.msg), r.ok ? '' : r.msg.slice(0, 40));
  }
  // 成功 3 条
  {
    const env = listHost({ ids: [BV, BV2, OTHER] });
    const r = await runTool(env, {});
    ok('成功', r.ok === true, r.ok ? '' : r.msg);
    eq('saveNote 恰好一次', env.state.saved.length, 1);
    ok('文件名格式', /^B站合集 - 3条 - \d{4}-\d{2}-\d{2}\.md$/.test(env.state.saved[0].name), env.state.saved[0].name);
    const md = env.state.saved[0].md;
    eq('目录 + 3 个作品小节', (md.match(/^## /gm) || []).length, 4);
    ok('每条都开规范视频页', [BV, BV2, OTHER].every((id) => env.state.created.some((c) => String(c.url).replace(/\/$/, '') === 'https://www.bilibili.com/video/' + id)));
    ok('biliInfo 注入走 MAIN', env.state.inject.filter((x) => x.name === 'biliInfo').every((x) => x.world === 'MAIN'));
    ok('摘要行固定', /成功 3 · 未完成 0 · 跳过 0 · 重复 0 · 未尝试 0/.test(r.out), r.out.split('\n')[1]);
  }
  // 单条失败 → 仍保存
  {
    const env = listHost({ ids: [BV, BV2], infoFor: (id) => (id === BV2 ? { __err: '页面结构变更：没找到 __INITIAL_STATE__' } : null) });
    const r = await runTool(env, {});
    ok('单条失败仍落盘', r.ok === true && env.state.saved.length === 1);
    ok('未完成小节含 id + 原因', env.state.saved[0].md.indexOf('## 未完成') >= 0 && env.state.saved[0].md.indexOf(BV2 + '：') >= 0);
    ok('摘要写未完成 1', /成功 1 · 未完成 1/.test(r.out));
  }
  // 风控 → 第 2 条即停
  {
    const ids = [BV, BV2, OTHER, mkBv(9)];
    const env = listHost({ ids, infoFor: (id) => (id === BV2 ? { __err: '被风控拦截：验证码' } : null) });
    const r = await runTool(env, {});
    eq('风控只尝试 2 条', env.state.inject.filter((x) => x.name === 'biliInfo').length, 2);
    ok('md 含「后续 2 条未尝试」', env.state.saved[0].md.indexOf('后续 2 条未尝试') >= 0);
    ok('摘要含停止原因', /停止原因：/.test(r.out) && /被风控拦截/.test(r.out));
  }
  // 续跑：进度已有 2 条 → 只抓第 3 条；再跑 → 全部已完成
  {
    const ids = [BV, BV2, OTHER];
    const key = keyOf(LIST);
    const env = listHost({ ids, store: { [key]: { v: 1, url: LIST, done: [BV, BV2], updatedAt: '2026-01-01T00:00:00.000Z' } } });
    const r1 = await runTool(env, {});
    eq('只抓未完成的第 3 条', env.state.inject.filter((x) => x.name === 'biliInfo').map((x) => x.arg), [OTHER]);
    eq('仍只落一个文件', env.state.saved.length, 1);
    const r2 = await runTool(env, {});
    ok('第二次 → 全部已完成', /全部已完成/.test(r2.out), r2.out.slice(0, 40));
    eq('全部已完成不再下载', env.state.saved.length, 1);
  }
  // reset 只删进度，不动 bili:seen
  {
    const key = keyOf(LIST);
    const env = listHost({
      ids: [BV, BV2],
      store: {
        [key]: { v: 1, url: LIST, done: [BV, BV2], updatedAt: '2026-01-01T00:00:00.000Z' },
        'bili:seen': { [OTHER]: { title: 'x', fetchedAt: '2026-01-01T00:00:00.000Z', listKey: 'k' } },
      },
    });
    const r = await runTool(env, { reset: true });
    ok('reset 删除当前 progress key', env.state.removedKeys.indexOf(key) >= 0, env.state.removedKeys.join(','));
    ok('reset 不删 bili:seen', env.state.removedKeys.indexOf('bili:seen') < 0);
    eq('reset 后重抓全部', env.state.inject.filter((x) => x.name === 'biliInfo').length, 2);
    ok('reset 仍只落一个文件', r.ok === true && env.state.saved.length === 1);
  }
  // bili:seen 命中 → 跳过重复
  {
    const env = listHost({
      ids: [BV, BV2, OTHER],
      store: { 'bili:seen': { [BV]: { title: 't', fetchedAt: '2026-01-01T00:00:00.000Z', listKey: 'k' } } },
    });
    const r = await runTool(env, {});
    eq('去重后只抓 2 条', env.state.inject.filter((x) => x.name === 'biliInfo').length, 2);
    ok('摘要写「跳过重复 1 条」', /跳过重复 1 条/.test(r.out) && /去重：跳过重复 1 条（bili:seen/.test(r.out));
    ok('md 来源行含跳过重复', env.state.saved[0].md.indexOf('跳过重复 1 条') >= 0);
  }
  // 无 storage → 降级
  {
    const env = listHost({ ids: [BV], storage: false });
    const r = await runTool(env, {});
    ok('无 storage 仍落盘', r.ok === true && env.state.saved.length === 1);
    ok('无 storage 写「未保存进度」', r.out.indexOf('未保存进度') >= 0);
  }
  // 空枚举 → 引导文案，不下载
  {
    const env = listHost({ ids: [] });
    const r = await runTool(env, {});
    ok('空枚举给引导文案', r.ok === true && /没有枚举到/.test(r.out), r.ok ? r.out.slice(0, 40) : r.msg);
    eq('空枚举不下载', env.state.saved.length, 0);
  }
  // limit 语义（0=不限 / 5 / 1000→500）与限速
  {
    const ids = Array.from({ length: 8 }, (_, i) => mkBv(i + 1));
    const e0 = listHost({ ids });
    await runTool(e0, {});
    eq('limit 0 = 不限（8 条全抓）', e0.state.inject.filter((x) => x.name === 'biliInfo').length, 8);
    const e5 = listHost({ ids });
    await runTool(e5, { limit: 5 });
    eq('limit 5 → 只抓 5 条', e5.state.inject.filter((x) => x.name === 'biliInfo').length, 5);
    const e1k = listHost({ ids });
    const r1k = await runTool(e1k, { limit: 1000 });
    eq('limit 1000 夹 500（本列表只有 8 条）', e1k.state.inject.filter((x) => x.name === 'biliInfo').length, 8);
    ok('limit 外剩 0 时摘要不写「limit 外」', r1k.out.indexOf('limit 外') < 0);
    const eDef = listHost({ ids: [BV, BV2] });
    await runTool(eDef, {});
    ok('intervalMs 缺省 → 补足 2500ms', eDef.state.sleeps.length >= 1 && eDef.state.sleeps.every((ms) => ms >= 2500), JSON.stringify(eDef.state.sleeps));
    const e0ms = listHost({ ids: [BV, BV2] });
    await runTool(e0ms, { intervalMs: 0 });
    ok('intervalMs=0 → 仍 ≥1500ms', e0ms.state.sleeps.length >= 1 && e0ms.state.sleeps.every((ms) => ms >= 1500), JSON.stringify(e0ms.state.sleeps));
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [12] 文档（AC9）：skill 合集小节 + HANDOFF / README 记录
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[12] 文档：skill「合集」小节 / HANDOFF / README');
{
  const skill = await readFile('skills/bilibili-to-markdown.md', 'utf8');
  ok('skill 含「## 合集」', skill.indexOf('## 合集') >= 0);
  for (const w of ['默认不限量', '2500', '1500', '跳过重复', 'reset', '熔断', 'bili_collection']) {
    ok('skill 含「' + w + '」', skill.indexOf(w) >= 0);
  }
  ok('skill 写明不支持空间整页 / 番剧 / 课程', /空间整页/.test(skill) && /番剧/.test(skill) && /课程/.test(skill));
  ok('skill 写明只读', /只读/.test(skill));
  const handoff = await readFile('docs/HANDOFF.md', 'utf8');
  for (const w of ['bili_collection', 'youtube_collection', '30']) ok('HANDOFF 含「' + w + '」', handoff.indexOf(w) >= 0);
  const readme = await readFile('README.md', 'utf8');
  ok('README 含两个合集工具', readme.indexOf('bili_collection') >= 0 && readme.indexOf('youtube_collection') >= 0);
}

/* ════════════════════════════════════════════════════════════════════════════
 * 三新工具（bili_transcript / bili_ocr / bili_batch）专用宿主桩
 *   section [7] 的 loadHost 在块作用域内，[14]/[15] 需要自己的桩：
 *   能按 tabId 还原「正在注入的是第几页」，并可让指定页注入失败（单页失败用例）。
 *   std: STD-014 | 项目测试口径 | vm 沙箱 + 注入桩；绝不联网、绝不真等
 * ════════════════════════════════════════════════════════════════════════════ */
function jsonResp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
    json: async () => (body === undefined ? null : body),
  };
}

function mkBiliHost(cfg = {}) {
  const state = { fetchCalls: [], injectCalls: [], sleeps: [], notes: [], tabsRemoved: [], created: [], logs: [] };
  const store = Object.assign({}, cfg.store || {});
  const pages = cfg.pages || [{ cid: '111', page: 1, part: 'P1' }, { cid: '222', page: 2, part: 'P2' }];
  const pageOfTab = new Map();
  let vnow = 1700000000000;
  const rawFor = (id, page) => {
    const hit = pages.find((p) => p.page === page) || { cid: '', page };
    return {
      videoData: {
        bvid: id, aid: '1', cid: String(hit.cid), title: '作品 ' + id, desc: '简介', pic: '',
        owner: { mid: '42', name: 'UP' }, stat: { view: 100 }, duration: 60, pubdate: 0,
        pages,
      },
      playinfo: { data: { dash: {
        audio: [{ baseUrl: 'https://upos-sz-mirror.bilivideo.com/a.m4s' }],
        video: [{ baseUrl: 'https://upos-sz-mirror.bilivideo.com/v.m4s' }],
      } } },
      videoSrc: '',
    };
  };
  const tabs = {
    query: async () => [],
    get: async (id) => {
      const made = state.created.find((c) => c.id === id);
      if (made) return { id, status: 'complete', url: made.url };
      return { id, status: 'complete', url: 'https://www.bilibili.com/video/' + (cfg.tabBvid || BV) + '/' };
    },
    create: async (o) => {
      const id = 100 + state.created.length;
      const url = (o && o.url) || '';
      state.created.push({ id, url });
      const m = /[?&]p=(\d+)/.exec(url);
      pageOfTab.set(id, m ? Math.floor(Number(m[1])) : 1);
      return { id, status: 'complete', url };
    },
    update: async () => ({}),
    remove: async (id) => { state.tabsRemoved.push(id); },
  };
  const injectFor = cfg.inject || ((req) => {
    const name = req.func && req.func.name;
    const tabId = req.target && req.target.tabId;
    const page = pageOfTab.get(tabId) || 1;
    if (name === 'biliInfo') {
      const id = String(req.args[0]);
      if (cfg.failPage && page === cfg.failPage) return { __err: cfg.failReason || '页面结构变更：没找到 __INITIAL_STATE__' };
      return { ok: true, source: 'ssr', pageIdentity: { bvid: id, source: 'pathname' }, raw: rawFor(id, page), debug: {} };
    }
    if (name === 'biliComments') return { ok: true, comments: [], hasArea: false, login: false };
    return { ok: true };
  });
  const chromeStub = {
    tabs,
    scripting: {
      executeScript: async (req) => {
        const tabId = req.target && req.target.tabId;
        state.injectCalls.push({
          name: req.func && req.func.name,
          args: req.args,
          world: req.world,
          page: pageOfTab.get(tabId) || 1,
        });
        return [{ result: injectFor(req) }];
      },
    },
  };
  if (cfg.storage !== false) {
    chromeStub.storage = {
      local: {
        get: async (k) => ({ [k]: store[k] }),
        set: async (obj) => { Object.assign(store, obj); },
        remove: async (k) => { delete store[k]; },
      },
    };
  }
  const s = {
    console, URL, setTimeout, clearTimeout, AbortController,
    fetch: async (u, i2) => {
      state.fetchCalls.push({ u: String(u), i: i2 || {} });
      if (cfg.fetchImpl) return cfg.fetchImpl(String(u), i2 || {}, state);
      return jsonResp(200, {});
    },
    chrome: chromeStub,
  };
  const FakeDate = class extends Date { static now() { return vnow; } };
  s.Date = FakeDate;
  s.globalThis = s;
  vm.createContext(s);
  const files = cfg.bilibili === false ? [pageCode, hostCode] : [code, pageCode, hostCode];
  for (const f of files) vm.runInContext(f, s);
  const host = s.CHROME_HOST.makeHost({
    getDouyinBackend: () => ({
      base: cfg.base === undefined ? 'https://douyin-helper.xiaozhai.dev' : cfg.base,
      token: cfg.token === undefined ? 'tok-SECRET-123' : cfg.token,
    }),
    sleep: (ms) => { state.sleeps.push(ms); vnow += Number(ms) || 0; return Promise.resolve(); },
    now: () => vnow,
    saveNote: cfg.saveNote === undefined ? ((text, name) => state.notes.push({ text, name })) : cfg.saveNote,
    onLog: (ev) => state.logs.push(ev),
  });
  return { host, state, store, tool: (n) => host.tools.find((t) => t.name === n) };
}

async function runBiliTool(env, name, input) {
  const t = env.tool(name);
  if (!t) throw new Error('工具未注册：' + name);
  try { return { ok: true, out: await t.run(input || {}, {}) }; }
  catch (err) { return { ok: false, msg: String((err && err.message) || err) }; }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [13] 直链候选与回落（AC5 / MT-01 / MT-02）
 *   std: STD-005 | OWASP ASVS 4.0.3 V5 | 全部候选（含 backupUrl / backup_url）逐个过白名单
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[13] 直链候选与回落（AC5：backupUrl / backup_url / 白名单）');
{
  const A = 'https://upos-sz-mirror.bilivideo.com/audio.m4s';
  const S = 'https://cdn.bilivideo.com/a.m4s';

  const r1 = B.pickPlayAddr({ dash: { audio: [{ baseUrl: 'blob:https://x', backupUrl: S }] } });
  ok('AC5 backupUrl（字符串）作为候选', r1.ok === true && r1.audio === S && r1.audioSource === 'dash', r1.audio);

  const r2 = B.pickPlayAddr({ dash: { audio: [{ baseUrl: 'blob:x', backupUrl: ['data:audio', 'https://evil.example/a.m4s', S] }] } });
  ok('AC5 backupUrl 数组逐项过白名单（前两项非法 → 取第三项）', r2.ok === true && r2.audio === S, String(r2.audio));

  const r3 = B.pickPlayAddr({ dash: { video: [{ baseUrl: 'blob:x', backup_url: 'https://x.hdslb.com/v.m4s' }] } });
  ok('AC5 backup_url（下划线）同样生效', r3.ok === true && /hdslb/.test(r3.video) && r3.videoSource === 'dash', r3.video);

  const r4 = B.pickPlayAddr({ dash: { audio: [{ baseUrl: A, backupUrl: S }] } });
  ok('AC5 主链合法时优先主链（不改既有优先级）', r4.audio === A, r4.audio);

  const r5 = B.pickPlayAddr({ dash: {
    audio: [{ baseUrl: 'blob:x', backupUrl: ['data:audio', 'https://evil.example/a.m4s', 'https://bilivideo.com.evil.example/a.m4s'] }],
    video: [{ baseUrl: 'https://evil.example/v.m4s', backup_url: 'blob:y' }],
  } }, 'data:video/mp4;base64,AA');
  eq('AC5 全部候选非法 → blocked-domain', [r5.ok, r5.reason], [false, 'blocked-domain']);
  ok('AC5 blocked detail 非空且 ≤200', typeof r5.detail === 'string' && r5.detail.length > 0 && r5.detail.length <= 200, r5.detail);

  ok('AC5 白名单拒绝 http / 非白名单主机',
    B.isAllowedMediaUrl('http://cdn.bilivideo.com/a') === false
    && B.isAllowedMediaUrl('https://cdn.example.com/a') === false
    && B.isAllowedMediaUrl('https://bilivideo.com.evil.example/a') === false);

  const r6 = B.pickPlayAddr({ dash: { audio: [{ backupUrl: [null, 42, '', S] }] } });
  ok('AC5 脏候选（null / 数字 / 空串）跳过不抛', r6.ok === true && r6.audio === S, String(r6.audio));

  const r7 = B.pickPlayAddr({ dash: { audio: [{ baseUrl: A }], video: [{ baseUrl: 'https://x.bilivideo.com/v.m4s' }] } }, 'https://x.bilivideo.com/dom.m4s');
  eq('AC5 回归：audio / video 都取 dash', [r7.audio, r7.audioSource, r7.videoSource], [A, 'dash', 'dash']);

  const r8 = B.pickPlayAddr({ dash: { audio: [{ baseUrl: A }] } }, 'https://x.bilivideo.com/dom.m4s');
  eq('AC5 回归：DOM 兜底只补 video', [r8.videoSource, r8.audio], ['dom', A]);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [14] 三新工具：注册 / schema / 闸门 / 未配置零外发（AC1 / AC2 / AC3）
 *   MT-03 / MT-04 / MT-05
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[14] 三新工具：注册 / schema / 闸门 / 未配置零外发（AC1/AC2/AC3）');
{
  // AC1：注册 + schema（全部在 if (BILIBILI) 内）
  {
    const env = mkBiliHost();
    ok('AC1 三个新工具都注册', ['bili_transcript', 'bili_ocr', 'bili_batch'].every((n) => !!env.tool(n)));
    for (const n of ['bili_transcript', 'bili_ocr', 'bili_batch']) {
      const sc = env.tool(n).input_schema || {};
      const props = sc.properties || {};
      ok('AC1 ' + n + ' schema 含 url（string）', !!(props.url && props.url.type === 'string'));
      if (n === 'bili_batch') eq('AC1 ' + n + ' required 含 tags', sc.required, ['tags']);
      else ok('AC1 ' + n + ' required 为空数组', Array.isArray(sc.required) && sc.required.length === 0);
    }
    const ocr = env.tool('bili_ocr').input_schema.properties;
    eq('AC1 ocrMaxFrames 是 integer', ocr.ocrMaxFrames && ocr.ocrMaxFrames.type, 'integer');
    const b = env.tool('bili_batch').input_schema.properties;
    eq('AC1 urls 是 array of string', [b.urls.type, b.urls.items && b.urls.items.type], ['array', 'string']);
    eq('AC1 bili_batch 其余参数类型正确',
      [b.pStart.type, b.pEnd.type, b.limit.type, b.intervalMs.type, b.reset.type, b.transcript.type, b.ocr.type],
      ['integer', 'integer', 'integer', 'integer', 'boolean', 'boolean', 'boolean']);
    ok('AC1 batch.limit 描述写明「默认 500」', /默认 500/.test(b.limit.description));
    ok('AC1 batch.intervalMs 描述写明「下限 1500」', /下限 1500/.test(b.intervalMs.description));
    ok('AC1 batch.reset 描述写明不动 bili:seen', /bili:seen/.test(b.reset.description));
    ok('AC1 transcript/ocr 工具描述写明需要后端 token', /token/.test(env.tool('bili_transcript').description)
      && /token/.test(env.tool('bili_ocr').description));
  }

  // AC2：闸门（未加载 bilibili.js → 24 个工具，与既有守门断言同口径）
  {
    const off = mkBiliHost({ bilibili: false });
    eq('AC2 未加载 lib/bilibili.js → 24 个工具（数字不变）', off.host.tools.length, 24);
    ok('AC2 闸门关闭时三个新工具都不注册', ['bili_transcript', 'bili_ocr', 'bili_batch'].every((n) => !off.tool(n)));
    eq('AC2 只加载 bilibili → 30 个工具', mkBiliHost().host.tools.length, 30);
  }

  // AC3：未配置 → transcript / ocr 抛可归因错误且零请求零注入
  {
    const t = mkBiliHost({ base: '', token: '' });
    const r1 = await runBiliTool(t, 'bili_transcript', { url: BV });
    ok('AC3 未配置 bili_transcript 抛「未配置」', r1.ok === false && r1.msg.indexOf('未配置') >= 0, r1.msg && r1.msg.slice(0, 40));
    eq('AC3 未配置 transcript → 零 fetch 零注入', [t.state.fetchCalls.length, t.state.injectCalls.length], [0, 0]);
    const r2 = await runBiliTool(t, 'bili_ocr', { url: BV });
    ok('AC3 未配置 bili_ocr 抛「未配置」', r2.ok === false && r2.msg.indexOf('未配置') >= 0, r2.msg && r2.msg.slice(0, 40));
    eq('AC3 未配置 ocr → 仍零 fetch 零注入', [t.state.fetchCalls.length, t.state.injectCalls.length], [0, 0]);
  }

  // AC3：未配置 → batch 只读页面（0 fetch）+ 正文写提醒 + 不编造 [mm:ss]
  {
    const b = mkBiliHost({ base: '', token: '' });
    const r = await runBiliTool(b, 'bili_batch', { url: BV });
    ok('AC3 未配置 bili_batch 仍产出（页面数据照常）', r.ok === true, r.ok ? '' : r.msg);
    eq('AC3 未配置 batch → 零 fetch', b.state.fetchCalls.length, 0);
    eq('AC3 batch 只落一个 md', b.state.notes.length, 1);
    ok('AC3 md 写「未配置抖音助手后端」', b.state.notes[0].text.indexOf('未配置抖音助手后端') >= 0);
    ok('AC3 md 不含伪造的 [mm:ss] 行', !/\n\[\d{2}:\d{2}\]/.test(b.state.notes[0].text));
  }

  // AC3 / AC1：配置了后端但 401 → 透传「后端认证失败（401）」，不重试
  {
    const env = mkBiliHost({ fetchImpl: () => jsonResp(401, { detail: 'x' }) });
    const r = await runBiliTool(env, 'bili_transcript', { url: BV });
    ok('AC3 后端 401 → bili_transcript 报「401」', r.ok === false && r.msg.indexOf('401') >= 0, r.msg && r.msg.slice(0, 60));
    eq('AC3 401 只发一次 POST（不重试）', env.state.fetchCalls.filter((c) => c.u.endsWith('/v1/transcribe')).length, 1);
  }

  // 成功形态：摘要首行 + [mm:ss] 行 / 截图小节（不落盘）
  {
    const env = mkBiliHost({
      fetchImpl: (u) => (u.endsWith('/v1/transcribe')
        ? jsonResp(202, { jobId: 'j1' })
        : jsonResp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '第一段' }] })),
    });
    const r = await runBiliTool(env, 'bili_transcript', { url: BV });
    ok('AC1 bili_transcript 首行是摘要', r.ok === true && /^逐字稿：/.test(r.out), r.out && r.out.slice(0, 30));
    ok('AC1 bili_transcript 输出 [mm:ss] 行', r.out.indexOf('[00:00] 第一段') >= 0);
    eq('AC1 bili_transcript 不落盘', env.state.notes.length, 0);
  }
  {
    const env = mkBiliHost({
      fetchImpl: (u) => (u.endsWith('/v1/ocr')
        ? jsonResp(202, { jobId: 'o1' })
        : jsonResp(200, { status: 'done', ocr_segments: [{ start: 0, end: 2, text: '幻灯片一' }], screenshots: [{ t: 1, url: '/assets/o1/0.jpg' }] })),
    });
    const r = await runBiliTool(env, 'bili_ocr', { url: BV });
    ok('AC1 bili_ocr 首行摘要 + ## 截图 小节', r.ok === true && /^画面文字：/.test(r.out) && r.out.indexOf('## 截图') >= 0, r.out && r.out.slice(0, 30));
    ok('AC1 bili_ocr 截图写后端 /assets/ 绝对地址', r.out.indexOf('(https://douyin-helper.xiaozhai.dev/assets/o1/0.jpg)') >= 0);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [15] 多 P 纯函数 + 宿主集成（AC4 / MT-06 / MT-07 / MT-08 / MT-09）
 *   std: STD-004 | RFC 2119/8174 | 未知统计 MUST NOT 写 0；未完成写清原因
 *   std: STD-038/STD-040 | 进度并集 + ISO-8601；单写者
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[15] 多 P：页范围纯函数 / BV#cid 去重 / 宿主批量流水线（AC4）');
{
  const five = Array.from({ length: 5 }, (_, k) => ({ cid: String(k + 1), page: k + 1, part: 'P' + (k + 1) }));
  const twoPages = five.slice(0, 2);
  const many = Array.from({ length: 600 }, (_, k) => ({ cid: 'c' + k, page: k + 1, part: '' }));

  // 纯函数：expandPages
  eq('AC4 expandPages 默认全页', B.expandPages(twoPages).map((p) => p.page), [1, 2]);
  eq('AC4 expandPages {pEnd:2} → 2 页', B.expandPages(five, { pEnd: 2 }).map((p) => p.page), [1, 2]);
  eq('AC4 expandPages {pStart:2} → 从 P2 起', B.expandPages(five, { pStart: 2 }).map((p) => p.page), [2, 3, 4, 5]);
  eq('AC4 expandPages {pStart:5,pEnd:3} → []', B.expandPages(five, { pStart: 5, pEnd: 3 }), []);
  eq('AC4 expandPages {pStart:0} 夹到 1', B.expandPages(five, { pStart: 0 }).map((p) => p.page), [1, 2, 3, 4, 5]);
  eq('AC4 600 页 + 缺省 → 500', B.expandPages(many).length, 500);
  eq('AC4 {limit:0} 夹到 1', B.expandPages(many, { limit: 0 }).length, 1);
  eq('AC4 {limit:999} 夹到 500', B.expandPages(many, { limit: 999 }).length, 500);
  eq('AC4 expandPages 脏输入不抛（无页号 = 脏值丢弃）', [B.expandPages(null).length, B.expandPages(['x', null, {}]).length], [0, 0]);

  // 纯函数：去重键 / 进度 key
  eq('AC4 pageItemKey 用 cid', B.pageItemKey(BV, 2, '222'), BV + '#222');
  eq('AC4 pageItemKey cid 空 → p+page', B.pageItemKey(BV, 2, ''), BV + '#p2');
  eq('AC4 pageItemKey 非 BV → 空串', B.pageItemKey('nope', 1, '1'), '');
  ok('AC4 multipageKey 形态 bili:multipage:<8hex>', /^bili:multipage:[0-9a-f]{8}$/.test(B.multipageKey(BV)), B.multipageKey(BV));
  ok('AC4 不同 BV → 不同 multipageKey', B.multipageKey(BV) !== B.multipageKey(BV2));
  eq('AC4 非 BV → 空 multipageKey', B.multipageKey('xxx'), '');

  // 纯函数：buildPageCollection
  const infoP1 = {
    bvid: BV, cid: '111', page: 1, pageTitle: 'P1', title: '标题 A',
    owner: { mid: '42', name: '某UP' }, desc: '简介', duration: 60, pubDate: '2023-11-15',
    stat: { view: 100 }, statsKnown: true, statsFound: { view: true },
  };
  const infoP2 = {
    bvid: BV, cid: '222', page: 2, pageTitle: 'P2', title: '标题 A',
    owner: { mid: '42', name: '某UP' }, desc: '简介', duration: 60, pubDate: '2023-11-15', statsKnown: false,
  };
  const doc = B.buildPageCollection({
    items: [{ info: infoP1, comments: [] }, { info: infoP2, comments: [], commentsReason: '评论区未加载' }],
    failures: [{ id: BV + '#333', error: '页面结构变更：x' }],
    untried: 1,
    skippedDuplicates: 2,
    url: 'https://www.bilibili.com/video/' + BV + '/',
    fetchedAt: '2026-12-12',
  });
  eq('AC4 同 BV 不同 cid → count 2（不再按 bvid 折叠）', doc.count, 2);
  ok('AC4 文件名 B站多P - N页 - 日期.md', /^B站多P - 2页 - 2026-12-12\.md$/.test(doc.fileName), doc.fileName);
  ok('AC4 frontmatter source / count / skipped_duplicates',
    doc.md.indexOf('source: "bilibili-multipage"') >= 0 && /^count: 2$/m.test(doc.md) && /^skipped_duplicates: 2$/m.test(doc.md));
  ok('AC4 目录 4 列表头', doc.md.indexOf('| # | 页 | 标题 | cid |') >= 0);
  eq('AC4 目录 2 行（含页号）', doc.md.split('\n').filter((l) => /^\| \d+ \| P\d+ \|/.test(l)).length, 2);
  ok('AC4 小节标题带 P1 / P2', doc.md.indexOf('## P1 P1') >= 0 && doc.md.indexOf('## P2 P2') >= 0);
  ok('AC4 未完成小节：失败逐条 + 后续未尝试',
    doc.md.indexOf('## 未完成') >= 0 && doc.md.indexOf('- ' + BV + '#333：页面结构变更：x') >= 0 && doc.md.indexOf('后续 1 页未尝试') >= 0);
  ok('AC4 stats_known:false → 数据行「未取到」不写 0', doc.md.indexOf('- 数据：未取到') >= 0);
  const dupDoc = B.buildPageCollection({ items: [{ info: infoP1 }, { info: Object.assign({}, infoP1) }], fetchedAt: '2026-12-12' });
  eq('AC4 同一 BV#cid 只入队一次', dupDoc.count, 1);

  const countInfo = (env) => env.state.injectCalls.filter((c) => c.name === 'biliInfo').length;

  // 宿主集成：两页视频默认全页 → 注入 2 次（发现页复用，不重复抓）
  {
    const env = mkBiliHost({ base: '', token: '' });
    const r = await runBiliTool(env, 'bili_batch', { url: BV });
    ok('AC4 两页视频批量成功', r.ok === true, r.ok ? '' : r.msg);
    eq('AC4 两页 → biliInfo 恰好注入 2 次', countInfo(env), 2);
    ok('AC4 相邻两页间隔 ≥1500ms', env.state.sleeps.length >= 1 && env.state.sleeps.every((ms) => ms >= 1500), JSON.stringify(env.state.sleeps));
    eq('AC4 只落一个 md', env.state.notes.length, 1);
    ok('AC4 md 含两页小节', env.state.notes[0].text.indexOf('## P1') >= 0 && env.state.notes[0].text.indexOf('## P2') >= 0);
    ok('AC4 摘要行序固定（成功 · 未完成 · 跳过已完成 · 重复 · 未尝试）',
      /成功 2 · 未完成 0 · 跳过已完成 0 · 重复 0 · 未尝试 0/.test(r.out), r.out.split('\n')[1]);
  }

  // 宿主集成：pStart:2 pEnd:2 → 只处理第 2 页
  {
    const env = mkBiliHost({ base: '', token: '' });
    const r = await runBiliTool(env, 'bili_batch', { url: BV, pStart: 2, pEnd: 2 });
    eq('AC4 pStart:2 pEnd:2 → 只注入 1 次', countInfo(env), 1);
    ok('AC4 落盘 md 只有 P2 小节', r.ok === true && env.state.notes[0].text.indexOf('## P2') >= 0 && env.state.notes[0].text.indexOf('## P1') < 0);
  }

  // 宿主集成：limit:1 → 本次 1 页，摘要「未尝试 1」
  {
    const env = mkBiliHost({ base: '', token: '' });
    const r = await runBiliTool(env, 'bili_batch', { url: BV, limit: 1 });
    eq('AC4 limit:1 → 只抓 1 页', countInfo(env), 1);
    ok('AC4 limit:1 → 摘要含「未尝试 1」', r.ok === true && /未尝试 1/.test(r.out), r.out && r.out.split('\n')[1]);
  }

  // 宿主集成：第 2 页失败 → 仍产出，进「未完成」
  {
    const env = mkBiliHost({ base: '', token: '', failPage: 2 });
    const r = await runBiliTool(env, 'bili_batch', { url: BV });
    ok('AC4 单页失败仍落盘（ok===true）', r.ok === true && env.state.notes.length === 1, r.ok ? '' : r.msg);
    ok('AC4 md 含「## 未完成」+ 失败原因', env.state.notes[0].text.indexOf('## 未完成') >= 0 && /页面结构变更/.test(env.state.notes[0].text));
    ok('AC4 第 1 页仍在正文', env.state.notes[0].text.indexOf('## P1') >= 0);
    ok('AC4 摘要写「未完成 1」+ 前 3 条错误', /未完成 1/.test(r.out) && /页面结构变更/.test(r.out), r.out && r.out.split('\n')[1]);
  }

  // 宿主集成：断点续跑（只做剩余页）+ 全部完成提示 + reset 重抓
  {
    const env = mkBiliHost({ base: '', token: '' });
    await runBiliTool(env, 'bili_batch', { url: BV, pStart: 1, pEnd: 1 }); // 先只做 P1
    const before = countInfo(env);
    const r2 = await runBiliTool(env, 'bili_batch', { url: BV });
    ok('AC4 二次运行：md 只含剩余页（已完成页不再进正文）',
      r2.ok === true && env.state.notes[env.state.notes.length - 1].text.indexOf('## P2') >= 0
      && countInfo(env) - before <= 2, 'inject=+' + (countInfo(env) - before));
    ok('AC4 二次运行摘要含「跳过已完成 1」', /跳过已完成 1/.test(r2.out), r2.out.split('\n')[1]);
    const r3 = await runBiliTool(env, 'bili_batch', { url: BV });
    ok('AC4 全部完成后提示「没有可处理的页」+ reset:true', /没有可处理的页/.test(r3.out) && /reset:true/.test(r3.out), r3.out.slice(0, 60));
    const beforeReset = countInfo(env);
    const r4 = await runBiliTool(env, 'bili_batch', { url: BV, reset: true });
    eq('AC4 reset:true 重新抓全部 2 页', [countInfo(env) - beforeReset, r4.ok], [2, true]);
  }

  // 宿主集成：?p=N 且未传 pStart/pEnd → 只该页（R5 单页语义不变）
  {
    const env = mkBiliHost({ base: '', token: '' });
    const r = await runBiliTool(env, 'bili_batch', { url: 'https://www.bilibili.com/video/' + BV + '/?p=2' });
    eq('AC4 /R5 ?p=2 → 只注入 1 次', countInfo(env), 1);
    ok('AC4 /R5 落盘 md 只含 P2', r.ok === true && env.state.notes[0].text.indexOf('## P2') >= 0 && env.state.notes[0].text.indexOf('## P1') < 0);
  }

  // 宿主集成：多链接 + 跨链接去重
  {
    const env = mkBiliHost({ base: '', token: '', pages: [{ cid: '1', page: 1, part: 'P1' }] });
    const r = await runBiliTool(env, 'bili_batch', {
      urls: ['https://www.bilibili.com/video/' + BV + '/', 'https://www.bilibili.com/video/' + BV2 + '/'],
    });
    ok('AC4 多链接：两个 BV 都在文件里', r.ok === true
      && env.state.notes[0].text.indexOf(BV) >= 0 && env.state.notes[0].text.indexOf(BV2) >= 0);
    eq('AC4 多链接：每个 BV 各抓 1 页', countInfo(env), 2);
  }
  {
    const env = mkBiliHost({ base: '', token: '', pages: [{ cid: '1', page: 1, part: 'P1' }] });
    const link = 'https://www.bilibili.com/video/' + BV + '/';
    const r = await runBiliTool(env, 'bili_batch', { urls: [link, link], pStart: 1, pEnd: 1 });
    eq('AC4 相同 BV#cid 重复给两次 → 只抓 1 次', countInfo(env), 1);
    ok('AC4 摘要「重复 1」', /重复 1/.test(r.out), r.out && r.out.split('\n')[1]);
  }

  // 宿主集成：intervalMs 下限 + 反了的页范围
  {
    const env = mkBiliHost({ base: '', token: '' });
    const r = await runBiliTool(env, 'bili_batch', { url: BV, intervalMs: 0 });
    ok('AC4 intervalMs:0 → 实际 sleep 仍 ≥1500ms', r.ok === true && env.state.sleeps.length >= 1 && env.state.sleeps.every((ms) => ms >= 1500), JSON.stringify(env.state.sleeps));
  }
  {
    const env = mkBiliHost({ base: '', token: '' });
    const r = await runBiliTool(env, 'bili_batch', { url: BV, pStart: 5, pEnd: 3 });
    ok('AC4 pStart>pEnd → 报「页范围不合法」', r.ok === false && /页范围不合法/.test(r.msg), r.msg && r.msg.slice(0, 40));
    eq('AC4 页范围反了不白跑注入', env.state.injectCalls.length, 0);
  }

  /* 回归锁（verify F1）：单页结构失败不得熔断整批
   * 背景：errorText('structure')/('empty') 的文案自带「需要登录 / 被风控」提示词，宽松熔断会把
   * 一页结构变更误判成登录墙 → 第 1 页失败就整批停。批量改用 strict 信号，这里把两种口径都锁住。 */
  eq('AC4/F1 宽松熔断（合集口径）：structure 文案仍被当登录（保留既有行为）',
    B.breakerState(1, B.errorText('structure')).kind, 'login');
  eq('AC4/F1 strict 熔断（多 P 口径）：structure 文案按连续失败计（不停）',
    B.breakerState(1, B.errorText('structure'), { strict: true }).stop, false);
  eq('AC4/F1 strict 熔断：真登录文案仍立即停',
    B.breakerState(1, B.errorText('login'), { strict: true }).kind, 'login');
  {
    const four = [1, 2, 3, 4].map((n) => ({ cid: String(n), page: n, part: 'P' + n }));
    const env = mkBiliHost({ base: '', token: '', pages: four, failPage: 2 });
    const r = await runBiliTool(env, 'bili_batch', { url: BV });
    const touched = env.state.injectCalls.filter((c) => c.name === 'biliInfo').map((c) => c.page);
    ok('AC4/F1 单页失败不影响后续页（P3/P4 仍被处理）',
      r.ok === true && touched.indexOf(3) >= 0 && touched.indexOf(4) >= 0, JSON.stringify(touched));
    ok('AC4/F1 md 含 P3/P4，未完成只 1 条', r.ok === true
      && env.state.notes[0].text.indexOf('## P3') >= 0 && env.state.notes[0].text.indexOf('## P4') >= 0
      && /未完成 1/.test(r.out), r.out && r.out.split('\n')[1]);
  }

  /* 回归锁（verify F3）：真熔断后，批次内没跑的页必须计入「未尝试」（不能静默截断） */
  {
    const four = [1, 2, 3, 4].map((n) => ({ cid: String(n), page: n, part: 'P' + n }));
    const env = mkBiliHost({ base: '', token: '', pages: four, failPage: 2, failReason: B.errorText('login') });
    const r = await runBiliTool(env, 'bili_batch', { url: BV });
    const touched = env.state.injectCalls.filter((c) => c.name === 'biliInfo').map((c) => c.page);
    ok('AC4/F3 真登录 → 停在第 2 页', r.ok === true && touched.indexOf(4) < 0, JSON.stringify(touched));
    ok('AC4/F3 摘要「未尝试 2」= 熔断后剩余页', /未尝试 2/.test(r.out), r.out && r.out.split('\n')[1]);
    ok('AC4/F3 md 写「后续 2 页未尝试」', env.state.notes[0].text.indexOf('后续 2 页未尝试') >= 0);
    // std: STD-004 | RFC 2119/8174 | 真熔断（登录）仍写对应原因，不被 limit 默认串顶替
    // std: STD-014 | 项目测试口径 | 只锁「未尝试」那一行：失败清单同样含「需要登录」，查整篇 md 锁不住
    ok('AC2/F3 真熔断未尝试行仍写原因（需要登录）',
      (() => {
        const line = (env.state.notes[0].text.split('\n').find((l) => l.indexOf('页未尝试') >= 0)) || '';
        return line.indexOf('需要登录') >= 0 && line.indexOf('本次 limit 外，留待下次') < 0;
      })());
  }

  /* 回归锁（AC2）：只因 limit 到顶而没跑的页不得写「已停止」，改写 limit 语义（留待下次） */
  {
    const six = [1, 2, 3, 4, 5, 6].map((n) => ({ cid: String(n), page: n, part: 'P' + n }));
    const env = mkBiliHost({ base: '', token: '', pages: six });
    const r = await runBiliTool(env, 'bili_batch', { url: BV, limit: 2 });
    const md = (env.state.notes[0] || {}).text || '';
    const line = md.split('\n').find((l) => l.indexOf('页未尝试') >= 0) || '';
    // std: STD-014 | 项目测试口径 | 断言可判真假：limit 语义命中且不含「已停止」
    ok('AC2/F3 limit-only：未尝试行写 limit 语义且不含「已停止」',
      r.ok === true && /limit|留待下次/.test(line) && line.indexOf('已停止') < 0, line);
  }

  /* 回归锁（verify F2）：batch 开了 ocr 就必须把画面文字 / 截图落进同一份 md（成本已付，结果不许丢） */
  {
    const env = mkBiliHost({
      fetchImpl: (u) => (u.endsWith('/v1/ocr')
        ? jsonResp(202, { jobId: 'o9' })
        : jsonResp(200, { status: 'done', ocr_segments: [{ start: 0, end: 2, text: '幻灯片文字X' }], screenshots: [{ t: 1, url: '/assets/o9/0.jpg' }] })),
    });
    const r = await runBiliTool(env, 'bili_batch', { url: BV, limit: 1, transcript: false, ocr: true });
    const md = (env.state.notes[0] || {}).text || '';
    eq('AC4/F2 ocr:true → 本次 1 页只发 1 次 /v1/ocr',
      env.state.fetchCalls.filter((c) => c.u.endsWith('/v1/ocr')).length, 1);
    ok('AC4/F2 md 含画面文字段', r.ok === true && md.indexOf('幻灯片文字X') >= 0, md.slice(0, 80));
    ok('AC4/F2 md 含截图地址与计数行',
      md.indexOf('/assets/o9/0.jpg') >= 0 && md.indexOf('画面文字：1 段 · 截图 1 张') >= 0);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [16] 文档同步（AC7）+ 静态守卫（AC1 / MT-10 / MT-11）
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[16] 文档与静态守卫：README / skill / 文案单源 / name 唯一');
{
  const readme = await readFile('README.md', 'utf8');
  ok('AC7 README 写「B 站 6（」', readme.indexOf('B 站 6（') >= 0);
  ok('AC7 README 写「基础 45 个工具」', readme.indexOf('基础 45 个工具') >= 0);
  ok('AC7 README 写「共 55 个」', readme.indexOf('共 55 个') >= 0);
  ok('AC7 README 工具表三行（bili_transcript / bili_ocr / bili_batch）',
    [/^\| `bili_transcript` \|/m, /^\| `bili_ocr` \|/m, /^\| `bili_batch` \|/m].every((re) => re.test(readme)));
  const pLine = /^.*\*\*B 站分 P\*\*.*$/m.exec(readme);
  ok('AC7 「B 站分 P」不再写「不批量」且提到 bili_batch',
    !!pLine && pLine[0].indexOf('不批量') < 0 && pLine[0].indexOf('bili_batch') >= 0, pLine && pLine[0].slice(0, 60));
  const skill = await readFile('skills/bilibili-to-markdown.md', 'utf8');
  const reqLine = /^requires:\s*\[(.+)\]$/m.exec(skill);
  ok('AC7 skill requires 单行且含三新工具',
    !!reqLine && ['bili_transcript', 'bili_ocr', 'bili_batch'].every((n) => reqLine[1].indexOf(n) >= 0), reqLine && reqLine[1]);
  ok('AC7 skill 有「## 多 P 批量（bili_batch）」小节', skill.indexOf('## 多 P 批量（bili_batch）') >= 0);
  ok('AC7 skill 既有「## 合集」小节未被破坏', skill.indexOf('## 合集（bili_collection）') >= 0);
  const idx = JSON.parse(await readFile('skills/index.json', 'utf8'));
  ok('AC7 skills/index.json 仍是合法 JSON 且含 bilibili-to-markdown.md',
    Array.isArray(idx) && idx.indexOf('bilibili-to-markdown.md') >= 0);
  const hostSrc = await readFile('lib/host-chrome.js', 'utf8');
  ok('AC7 host 未手抄 page-range / batch-empty 文案（中文单源）',
    hostSrc.indexOf('页范围不合法') < 0 && hostSrc.indexOf('这次没有可处理的页') < 0);
  ok('AC1 三个 name 字面量在 host 里各只出现 1 次',
    ['bili_transcript', 'bili_ocr', 'bili_batch'].every((n) => hostSrc.split("name: '" + n + "'").length - 1 === 1));
  ok('AC1 三个新工具都在 if (BILIBILI) 闸门内（出现在 bili_collection 注册之后）',
    hostSrc.indexOf("name: 'bili_transcript'") > hostSrc.indexOf("name: 'bili_collection'"));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
