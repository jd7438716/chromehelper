// dev/test-douyin.mjs — 抖音纯函数层（lib/douyin.js）单测
// 用法: node dev/test-douyin.mjs
//
// 只覆盖纯函数层（AC1 / AC7）：链接与分享口令识别、SSR 宽容归一、笔记组装、文件名、失败语义。
// 页面注入与工具层由各任务完成标准里的 node -e 片段验证（不联网、不依赖真实站点）。
// std: STD-014 | 项目测试口径（测试即契约）| vm.createContext 载入 classic script + eq/ok + process.exit(失败即非 0)
// std: STD-011 | CommonMark 0.30 + GFM | [6] 断言 frontmatter 恰好两条 ---、三节、独立 --- 行被消掉
// std: STD-012 | Obsidian 笔记约定（项目事实标准 lib/video.js#buildNote）| [6]/[7] 断言 six 必填字段与 <标题> - <id>.md
// std: STD-021 | YAML 1.2（仅双引号标量子集）| [7] 断言 yamlQuote 转义引号与换行
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const code = await readFile('lib/douyin.js', 'utf8');
// 沙箱只给 console / URL —— 纯函数层不许引用任何宿主对象（AC3 硬要求）
const sandbox = { console, URL };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const D = sandbox.DOUYIN;
if (!D) throw new Error('lib/douyin.js 没挂载 g.DOUYIN');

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

const ID = '7300000000000000001'; // 19 位
const ID2 = '7300000000000000002';

console.log('\n[1] 链接 / 裸 id 识别（只认 19–20 位数字）');
{
  eq('标准视频链接', D.awemeId(`https://www.douyin.com/video/${ID}`), ID);
  eq('note 链接', D.awemeId(`https://www.douyin.com/note/${ID}`), ID);
  eq('带查询串', D.awemeId(`https://www.douyin.com/video/${ID}?previous_page=app_code_link`), ID);
  eq('modal_id 查询参数', D.awemeId(`https://www.douyin.com/discover?modal_id=${ID}`), ID);
  eq('iesdouyin 分享页', D.awemeId(`https://www.iesdouyin.com/share/video/${ID}/`), ID);
  eq('裸 id', D.awemeId(ID), ID);
  eq('前后空格', D.awemeId(`  ${ID}  `), ID);
  eq('短 id 不误认', D.awemeId('https://www.douyin.com/video/123'), null);
  eq('非抖音域名', D.awemeId(`https://example.com/video/${ID}`), null);
  eq('空输入', D.awemeId(''), null);
  eq('undefined', D.awemeId(undefined), null);
  eq('短链离线认不出 id', D.awemeId('https://v.douyin.com/iRNBho6u/'), null);
  ok('isDouyinUrl 接受 douyin / v / iesdouyin', ['https://www.douyin.com/', 'https://v.douyin.com/x', 'https://www.iesdouyin.com/share/video/1'].every(D.isDouyinUrl));
  ok('isDouyinUrl 拒绝仿冒域名', !D.isDouyinUrl('https://douyin.com.evil.example/x') && !D.isDouyinUrl('https://youtube.com/'));
  eq('parseShare 标准链接', D.parseShare(`https://www.douyin.com/video/${ID}`).kind, 'video-url');
  eq('parseShare 标准链接带出 id', D.parseShare(`https://www.douyin.com/video/${ID}`).awemeId, ID);
  eq('parseShare 非抖音 → none', D.parseShare('https://example.com/x').kind, 'none');
  eq('parseShare 空输入 → none', D.parseShare('').kind, 'none');
}

console.log('\n[2] 短链与分享口令（只离线识别，不联网）');
{
  eq('短链 shortCode', D.shortCode('https://v.douyin.com/iRNBho6u/'), 'iRNBho6u');
  eq('短链 parseShare.kind', D.parseShare('https://v.douyin.com/iRNBho6u/').kind, 'short-url');
  eq('短链 parseShare.shortCode', D.parseShare('https://v.douyin.com/iRNBho6u/').shortCode, 'iRNBho6u');
  eq('短链 parseShare.awemeId 为空', D.parseShare('https://v.douyin.com/iRNBho6u/').awemeId, null);
  eq('标准链接没有 shortCode', D.shortCode(`https://www.douyin.com/video/${ID}`), null);

  const share = '7.43 复制打开抖音，看看【某某的作品】这个真的好看 https://v.douyin.com/iRNBho6u/ 复制此链接，打开Dou音搜索，直接观看视频！';
  const p1 = D.parseShare(share);
  eq('分享口令 kind', p1.kind, 'share-text');
  eq('分享口令抠出短码', p1.shortCode, 'iRNBho6u');
  eq('分享口令抠出链接', p1.url, 'https://v.douyin.com/iRNBho6u/');

  const share2 = `看看这条 https://www.douyin.com/video/${ID} 很有意思`;
  eq('分享口令里带标准链接 → share-text', D.parseShare(share2).kind, 'share-text');
  eq('分享口令里带标准链接 → 带出 id', D.parseShare(share2).awemeId, ID);

  eq('shareUrl 取第一条抖音链接（跳过非抖音）', D.shareUrl(`见 https://example.com/a 和 https://www.douyin.com/video/${ID}`), `https://www.douyin.com/video/${ID}`);
  eq('shareUrl 只有非抖音链接 → null', D.shareUrl('https://example.com/video/1'), null);
  eq('没有协议头的短链也认', D.shareUrl('v.douyin.com/iRNBho6u/ 复制打开'), 'https://v.douyin.com/iRNBho6u/');
  eq('链接紧贴中文时只留 ASCII URL', D.parseShare('https://v.douyin.com/iRNBho6u/复制此链接').url, 'https://v.douyin.com/iRNBho6u/');
  eq('标准链接后紧贴中文时只留 URL', D.parseShare(`看看这个https://www.douyin.com/video/${ID}很有意思`).url, `https://www.douyin.com/video/${ID}`);
}

console.log('\n[3] 宽容归一：字段改名（aweme_id→awemeId / desc→caption / statistics→stats）');
{
  const raw = {
    routerData: {
      loaderData: {
        page: {
          videoInfoRes: {
            item_list: [{
              awemeId: ID,
              caption: '这是文案 #话题甲 #话题乙',
              stats: { digg_count: '1.2万', comment_count: 345, share_count: 12, collect_count: '3,456', play_count: '10万' },
              author: { nickname: '作者甲', uid: 'u-1' },
              create_time: 1700000000,
            }],
          },
        },
      },
    },
  };
  const n = D.normalizeInfo(raw);
  eq('改名后仍拿到 id', n.awemeId, ID);
  eq('改名后仍拿到文案', n.title, '这是文案 #话题甲 #话题乙');
  eq('作者昵称', n.author, '作者甲');
  eq('作者 id', n.authorId, 'u-1');
  eq('秒级时间戳 → YYYY-MM-DD（东八区，不受机器时区影响）', n.createTime, '2023-11-15');
  eq('"1.2万" → 12000', n.stats.digg, 12000);
  eq('数字字符串', n.stats.comment, 345);
  eq('"3,456" → 3456', n.stats.collect, 3456);
  eq('"10万" → 100000', n.stats.play, 100000);
  eq('从文案里抠话题', n.tags, ['话题甲', '话题乙']);
  eq('没有图片 → video', n.type, 'video');

  // 封面是视频的，不是图文作品（F-4：不许凭 cover 判 image）
  // 夹具域用白名单内真实 CDN（A5：AC2 的图片白名单与 example.com 不能共存）
  const coverOnly = D.normalizeInfo({ aweme_id: ID2, desc: '带封面的视频', cover: { url_list: ['https://p3-sign.douyinpic.com/c.jpg'] } });
  eq('只有 cover → type 仍是 video', coverOnly.type, 'video');
  eq('只有 cover → images 为空', coverOnly.images, []);

  const flat = D.normalizeInfo({ aweme_id: ID2, desc: '扁平 raw', statistics: { digg_count: 7 } });
  eq('扁平 raw 直接可用', flat.title, '扁平 raw');
  eq('扁平 raw 统计', flat.stats.digg, 7);
  eq('formatCount 万级', D.formatCount(12345), '1.2 万');
  eq('formatCount 个位', D.formatCount(7), '7');
  eq('formatCount 非法值', D.formatCount('abc'), '0');
}

console.log('\n[3b] 页面可见 DOM 富提取的话题承接：raw.tags（字符串数组）');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面可控话题文本：去 #、去尾部「展开」、去重、非字符串忽略
  const a = D.normalizeInfo({ aweme_id: ID2, tags: ['甲', '乙'], desc: 'x' });
  eq('raw.tags 直接承接', a.tags, ['甲', '乙']);
  const b = D.normalizeInfo({ aweme_id: ID2, tags: ['#甲', '甲'], desc: '' });
  eq('去 # + 去重', b.tags, ['甲']);
  const c = D.normalizeInfo({ aweme_id: ID2, tags: ['展开'], desc: '' });
  eq('纯按钮词不算话题', c.tags, []);
  const d = D.normalizeInfo({ aweme_id: ID2, tags: [1, null, '丙'], desc: '' });
  eq('非字符串元素忽略且不抛错', d.tags, ['丙']);
  const e = D.normalizeInfo({
    aweme_id: ID2,
    tags: ['页面话题'],
    text_extra: [{ hashtag_name: 'SSR话题' }],
    desc: '#文案话题',
  });
  eq('src.tags 与 SSR text_extra 并存去重', e.tags, ['页面话题', 'SSR话题']);
}

console.log('\n[4] 宽容归一：字段缺失 / 脏输入都不抛错');
{
  const empty = D.normalizeInfo(null);
  eq('null → 空 id', empty.awemeId, '');
  eq('null → 统计全 0', empty.stats, { play: 0, digg: 0, comment: 0, share: 0, collect: 0 });
  ok('字符串不抛错', (() => { try { D.normalizeInfo('not an object'); return true; } catch (_) { return false; } })());
  ok('数组不抛错', (() => { try { D.normalizeInfo([1, 2, 3]); return true; } catch (_) { return false; } })());
  ok('深嵌套无 aweme 对象不抛错', (() => { try { return D.normalizeInfo({ a: { b: { c: { d: 1 } } } }).awemeId === ''; } catch (_) { return false; } })());
  eq('只有 desc 时 title 有值、id 为空', [D.normalizeInfo({ desc: '只有文案' }).title, D.normalizeInfo({ desc: '只有文案' }).awemeId], ['只有文案', '']);

  const cyclic = { desc: '循环引用', aweme_id: ID };
  cyclic.self = cyclic;
  ok('循环引用不抛错', (() => { try { return D.findAweme(cyclic).aweme_id === ID; } catch (_) { return false; } })());

  const long = D.normalizeInfo({ aweme_id: ID, desc: 'x'.repeat(9000) });
  eq('超长文案截断到 4000', long.title.length, 4000);
  eq('缺 statistics 时全 0', D.normalizeInfo({ aweme_id: ID, desc: 'x' }).stats.digg, 0);
  // F-V3：平台没给统计 ≠ 平台是 0 —— 两者在笔记里必须能区分
  eq('缺 statistics → statsKnown=false', D.normalizeInfo({ aweme_id: ID, desc: 'x' }).statsKnown, false);
  eq('页面给了 statistics（哪怕 0）→ statsKnown=true', D.normalizeInfo({ aweme_id: ID, desc: 'x', statistics: { digg_count: 0 } }).statsKnown, true);
  eq('findAweme 在非对象上返回 null', D.findAweme(null), null);

  const comments = D.normalizeComments([
    { text: '第一条', author: '甲', likes: 3 },
    { content: '第二条', nickname: '乙', like_count: '1.1万' },
    null,
    { text: '   ' },
    { text: '第一条', author: '甲', likes: 3 },
    '纯字符串评论',
  ]);
  eq('评论归一：丢弃空条目、按 author+text 去重', comments.length, 3);
  eq('评论作者', comments[0].author, '甲');
  eq('评论点赞数换算', comments[1].likes, 11000);
  eq('字符串评论也有 text', comments[2].text, '纯字符串评论');
  eq('非数组输入 → []', D.normalizeComments('nope'), []);
}

console.log('\n[5] 图文作品：images[] → http(s) 列表 + type=image');
{
  const raw = {
    aweme_detail: {
      aweme_id: ID,
      desc: '图文作品文案',
      images: [
        { url_list: ['https://p3-sign.douyinpic.com/a.jpg', 'https://p3-sign.douyinpic.com/a.jpg'] },
        'https://p26.byteimg.com/b.jpg',
        { display_image: { url_list: ['https://v3.bytecdn.cn/c.jpg'] } },
        { url_list: ['ftp://not-http/x.jpg'] },
      ],
      statistics: { digg_count: 10 },
    },
  };
  const n = D.normalizeInfo(raw);
  eq('type 标 image', n.type, 'image');
  eq('图片去重后 3 张', n.images.length, 3);
  ok('图片全是 http(s)', n.images.every((u) => /^https?:\/\//.test(u)), n.images.join(' | '));
  eq('非 http(s) 被丢弃', n.images.includes('ftp://not-http/x.jpg'), false);

  const post = D.normalizeInfo({ aweme_id: ID2, desc: '新版图文', image_post_info: { images: [{ url_list: ['https://p9.douyinpic.com/z.jpg'] }] } });
  eq('image_post_info.images 也认', post.images, ['https://p9.douyinpic.com/z.jpg']);
  eq('image_post_info 的 type', post.type, 'image');
}

console.log('\n[5-img] 图片白名单 / 封面优先级 / 去重保序（AC1 / AC2）');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 主机名点分段后缀匹配；伪造域/非 http(s) 必须拒绝
  const GOOD = 'https://p3-sign.douyinpic.com/a.jpg';
  const GOOD2 = 'https://p26.byteimg.com/b.jpg';
  ok('isAllowedImageUrl 是导出函数', typeof D.isAllowedImageUrl === 'function');
  ok('放行 douyinpic.com 子域', D.isAllowedImageUrl(GOOD));
  ok('放行 douyinpic.com 裸域', D.isAllowedImageUrl('https://douyinpic.com/x.jpg'));
  ok('放行 byteimg.com 子域', D.isAllowedImageUrl(GOOD2));
  ok('放行 bytecdn.cn / com / net', ['https://v3.bytecdn.cn/x', 'https://v1.bytecdn.com/y', 'https://v6.bytecdn.net/z'].every(D.isAllowedImageUrl));
  ok('放行 douyin.com 及其子域', ['https://douyin.com/x.jpg', 'https://www.douyin.com/y.jpg'].every(D.isAllowedImageUrl));
  ok('拒绝 ftp:', !D.isAllowedImageUrl('ftp://p3.douyinpic.com/a.jpg'));
  ok('拒绝 javascript:', !D.isAllowedImageUrl('javascript:alert(1)'));
  ok('拒绝 data:', !D.isAllowedImageUrl('data:image/png;base64,AAAA'));
  ok('拒绝外域 example.com', !D.isAllowedImageUrl('https://example.com/a.jpg'));
  ok('拒绝 douyinpic.com.evil.example（点分段后缀，不是子串）', !D.isAllowedImageUrl('https://douyinpic.com.evil.example/a.jpg'));
  ok('拒绝 notbytecdn.com', !D.isAllowedImageUrl('https://notbytecdn.com/a.jpg'));
  ok('拒绝 bytecdn.attacker.example', !D.isAllowedImageUrl('https://bytecdn.attacker.example/a.jpg'));
  ok('空值/非法串不抛错且为 false', !D.isAllowedImageUrl('') && !D.isAllowedImageUrl(undefined) && !D.isAllowedImageUrl('nope'));

  // normalizeInfo：images 只留白名单、按 URL 去重保序
  const n = D.normalizeInfo({
    aweme_id: ID,
    desc: '图文',
    images: [
      { url_list: [GOOD] },
      'https://example.com/evil.jpg',
      { url_list: ['javascript:alert(1)'] },
      GOOD,
      { url_list: [GOOD2] },
    ],
  });
  eq('images 只留白名单并去重保序', n.images, [GOOD, GOOD2]);
  ok('images 不含外域', !n.images.some((u) => /example\.com/.test(u)));

  // 封面优先级：origin_cover > cover > video.origin_cover > video.cover > video.dynamic_cover > video_cover
  const pri = (extra) => D.normalizeInfo(Object.assign({ aweme_id: ID, desc: 'x' }, extra)).cover;
  eq('origin_cover 优先', pri({ origin_cover: { url_list: [GOOD] }, cover: { url_list: [GOOD2] } }), GOOD);
  eq('没有 origin_cover 时用 cover', pri({ cover: { url_list: [GOOD2] } }), GOOD2);
  eq('再退 video.origin_cover', pri({ video: { origin_cover: { url_list: [GOOD] }, cover: { url_list: [GOOD2] } } }), GOOD);
  eq('再退 video.cover', pri({ video: { cover: { url_list: [GOOD2] } } }), GOOD2);
  eq('再退 video.dynamic_cover', pri({ video: { dynamic_cover: { url_list: [GOOD] } } }), GOOD);
  eq('最后退 video_cover', pri({ video_cover: { url_list: [GOOD2] } }), GOOD2);
  eq('封面全是外域 → 空串（不编造）', pri({ origin_cover: { url_list: ['https://example.com/c.jpg'] } }), '');
  eq('无封面 → 空串', pri({}), '');
  const coverImg = D.normalizeInfo({ aweme_id: ID, desc: '图集', images: [{ url_list: [GOOD] }], cover: { url_list: [GOOD2] } });
  eq('图集作品：封面不回退到 images[0]', coverImg.cover, GOOD2);
  eq('只有封面不从 images 借位 → type 仍 video', D.normalizeInfo({ aweme_id: ID, desc: 'x', cover: { url_list: [GOOD] } }).type, 'video');
}

console.log('\n[4-cmt] 评论字段：likeCount / timeText / 顺序 / 去重（AC4.5 / AC5）');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 评论时间压单行、截 40 字符
  const cs = D.normalizeComments([
    { author: '甲', text: '第一条', like_count: 3, timeText: '3天前' },
    { author: '甲', text: '第一条', like_count: 3, timeText: '3天前' }, // 去重
    { author: '乙', text: '第二条', likes: 0 },
  ]);
  eq('去重后 2 条', cs.length, 2);
  eq('顺序 = 输入顺序（不按点赞重排）', cs.map((c) => c.author), ['甲', '乙']);
  eq('likeCount 数值与 likes 等值', [cs[0].likeCount, cs[0].likes], [3, 3]);
  eq('timeText 取输入别名', cs[0].timeText, '3天前');
  eq('无时间 → timeText 空串', cs[1].timeText, '');
  eq('无赞 → likeCount 0', cs[1].likeCount, 0);
  eq('每条都带 likeCount / timeText 键', cs.every((c) => 'likeCount' in c && 'timeText' in c), true);

  const fromTime = D.normalizeComments([{ author: '丙', text: 'x', time: '2 小时前' }]);
  eq('只有 time 时派生 timeText', fromTime[0].timeText, '2 小时前');
  const longT = D.normalizeComments([{ author: '丁', text: 'y', timeText: 'x'.repeat(60) }]);
  eq('timeText 截到 40 字符', longT[0].timeText.length, 40);
  const multiline = D.normalizeComments([{ author: '戊', text: 'z', timeText: '昨天\r\n 12:00' }]);
  eq('timeText 压成单行', multiline[0].timeText, '昨天 12:00');

  const md = D.buildNote(D.normalizeInfo({ aweme_id: ID, desc: '评论时间' }), cs, { fetchedAt: '2026-12-11' });
  ok('评论行把时间并入赞数括号', md.includes('- **甲**（赞 3 · 3天前）：第一条'), '评论行');
  ok('无时间的评论行与旧版一致', md.includes('- **乙**：第二条'));
}


console.log('\n[6] 笔记组装：frontmatter + 文案/话题/数据 + 可选评论（AC7）');
{
  const info = D.normalizeInfo({
    aweme_id: ID,
    desc: '正文第一段\n---\n第二段 #手作',
    author: { nickname: '作者甲', uid: 'u-1' },
    create_time: 1700000000,
    statistics: { digg_count: 12000, comment_count: 345, collect_count: 7, share_count: 12, play_count: 100000 },
    music: { title: '背景音乐' },
  });
  const md = D.buildNote(info, [], { url: `https://www.douyin.com/video/${ID}`, fetchedAt: '2026-12-11' });
  ok('frontmatter 起止（恰好两条 ---）', md.startsWith('---\n') && md.split('\n').filter((l) => l === '---').length === 2);
  ok('frontmatter title 去话题', md.includes('title: "正文第一段 — 第二段"'));
  ok('frontmatter author', md.includes('author: "作者甲"'));
  ok('frontmatter url', md.includes(`url: "https://www.douyin.com/video/${ID}"`));
  ok('frontmatter aweme_id', md.includes(`aweme_id: "${ID}"`));
  ok('frontmatter fetched', md.includes('fetched: "2026-12-11"'));
  ok('frontmatter source', md.includes('source: "douyin-page"'));
  ok('frontmatter create_time / music', md.includes('create_time: "2023-11-15"') && md.includes('music: "背景音乐"'));
  ok('frontmatter 统计', md.includes('play_count: 100000') && md.includes('like_count: 12000'));
  ok('正文标题 去话题', md.includes('# 正文第一段 — 第二段'));
  ok('三节都在', md.includes('## 文案') && md.includes('## 话题') && md.includes('## 数据'));
  ok('文案保留多行', md.includes('正文第一段') && md.includes('第二段 #手作'));
  ok('文案里的独立 --- 被消掉', !/\n---\n第二段/.test(md));
  const badAuthor = D.buildNote(D.normalizeInfo({ aweme_id: ID, desc: 'x', author: { nickname: 'a\n---\nb' } }), [], {});
  ok('作者名里的换行/--- 不会在正文造出假分隔线', badAuthor.split('\n').filter((l) => l === '---').length === 2);
  ok('话题用 #tag', md.includes('- #手作'));
  ok('数据行含播放/点赞/评论/收藏/分享', /播放：10 万 · 点赞：1\.2 万 · 评论：345 · 收藏：7 · 分享：12/.test(md));
  ok('没评论时不出现 ## 评论', !md.includes('## 评论'));

  const withComments = D.buildNote(info, [{ author: '甲', text: '写得真好\n第二行', likes: 3 }, { author: '乙', text: '同意', likes: 0 }], { fetchedAt: '2026-12-11' });
  ok('有评论时出现 ## 评论', withComments.includes('## 评论'));
  ok('评论作者加粗 + 赞数', withComments.includes('- **甲**（赞 3）：写得真好 第二行'));
  ok('无赞评论不写赞数', withComments.includes('- **乙**：同意'));
  ok('comment_count 是平台评论数', withComments.includes('comment_count: 345'));
  ok('实际收集条数单独记录', withComments.includes('comments_collected: 2'));

  const noDesc = D.buildNote(D.normalizeInfo({ aweme_id: ID2 }), [], {});
  ok('无文案写占位', noDesc.includes('（无文案）'));
  ok('无话题写占位', noDesc.includes('（无话题）'));
  ok('无标题时用 id 兜底', noDesc.includes(`抖音 ${ID2}`));

  // F-V3：没取到互动数据时不许写成 0（0 是"平台确实 0 赞"，会误导人）
  ok('统计未知写「未取到」', noDesc.includes('播放：未取到'), '数据节');
  ok('统计未知不冒充 0', !noDesc.includes('播放：0') && !noDesc.includes('play_count: 0') && !noDesc.includes('like_count: 0'));
  ok('统计未知时 frontmatter 标 stats_known: false', noDesc.includes('stats_known: false'));
  // F-V4：fetched 默认按东八区取当天（宿主不再传 UTC 日期）
  const cstToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  ok('未传 fetchedAt 时按东八区取当天', noDesc.includes(`fetched: "${cstToday}"`), cstToday);
}

console.log('\n[6-img] 笔记图片小节：frontmatter cover / image_count + ## 图片 三分支（AC3）');
{
  // std: STD-012 | Obsidian 笔记约定（项目事实标准）| 单 frontmatter、二级小节、正文纯文本
  // std: STD-011 | CommonMark 0.30 + GFM | ![图片 N](url) / ![封面](url) 为合法 inline image
  const A = 'https://p3-sign.douyinpic.com/a.jpg';
  const B = 'https://p26.byteimg.com/b.jpg';

  // ① 图集：逐行 ![图片 N](url)
  const gallery = D.normalizeInfo({
    aweme_id: ID,
    desc: '图集作品 #手作',
    images: [{ url_list: [A] }, { url_list: [B] }],
    cover: { url_list: [A] },
    statistics: { digg_count: 1 },
  });
  const g = D.buildNote(gallery, [], { fetchedAt: '2026-12-11' });
  ok('frontmatter 恒写 cover', g.includes(`cover: "${A}"`), 'cover 行');
  ok('frontmatter 恒写 image_count', /^image_count: 2$/m.test(g), 'image_count 行');
  ok('cover / image_count 紧跟 type 行之后', (() => {
    const ls = g.split('\n');
    const at = ls.findIndex((l) => l.startsWith('type: '));
    return at >= 0 && ls[at + 1].startsWith('cover: ') && ls[at + 2].startsWith('image_count: ');
  })(), 'frontmatter 行序');
  ok('## 图片 在 ## 话题 之后、## 数据 之前',
    g.indexOf('## 话题') < g.indexOf('## 图片') && g.indexOf('## 图片') < g.indexOf('## 数据'),
    `${g.indexOf('## 话题')} < ${g.indexOf('## 图片')} < ${g.indexOf('## 数据')}`);
  ok('图集逐行 ![图片 N](url)', g.includes(`![图片 1](${A})`) && g.includes(`![图片 2](${B})`));
  ok('图集分支不再写旧「图片 N：url」纯文本', !/图片 \d+：http/.test(g));

  // ② 只有封面：一行 ![封面](url)，image_count 0
  const coverOnly = D.normalizeInfo({ aweme_id: ID2, desc: '只有封面的视频', cover: { url_list: [B] }, statistics: { digg_count: 2 } });
  const c = D.buildNote(coverOnly, [], { fetchedAt: '2026-12-11' });
  ok('仅封面 → 一行 ![封面](url)', c.includes(`![封面](${B})`));
  ok('仅封面 → 不再逐张列图片', !/!\[图片 1\]/.test(c));
  ok('仅封面 → image_count: 0', /^image_count: 0$/m.test(c), 'image_count 行');
  ok('仅封面 → 图片节不含「未提供图片」', !c.includes('（页面未提供图片）'));

  // ③ 都没有：占位 + cover "" + image_count 0
  const none = D.buildNote(D.normalizeInfo({ aweme_id: ID2, desc: '无图作品' }), [], { fetchedAt: '2026-12-11' });
  ok('都没有 → （页面未提供图片）', none.includes('（页面未提供图片）'));
  ok('都没有 → cover 写空串', none.includes('cover: ""'));
  ok('都没有 → image_count: 0', /^image_count: 0$/m.test(none));
  ok('都没有 → 正文不含图片行', !none.includes('!['));

  // ④ 三分支互斥：同一份笔记里只出现一种
  ok('图集笔记里没有「未提供图片」占位', !g.includes('（页面未提供图片）'));
  ok('图集笔记里没有 ![封面]', !g.includes('![封面]'));

  // ⑤ URL 里的空格 / 尖括号被百分号编码，图片行仍是合法 inline image（F5 / AC3.3）
  const sp = D.buildNote(D.normalizeInfo({ aweme_id: ID2, desc: '空格 URL', images: [{ url_list: ['https://p3-sign.douyinpic.com/a b.jpg'] }] }), [], {});
  ok('图片 URL 里的空格被编码', sp.includes('![图片 1](https://p3-sign.douyinpic.com/a%20b.jpg)'), '空格编码');
  const lined = sp.split('\n').filter((l) => l.startsWith('!['));
  ok('图片行 URL 段不含裸空格', lined.length === 1 && !/\s/.test(lined[0].split('](')[1] || ''), lined[0]);
}

console.log('\n[7] 文件名 / 安全化');
{
  eq('文件名格式', D.fileName('标题', ID), `标题 - ${ID}.md`);
  eq('非法字符被替换', D.slugify('a/b:c*d?"e"<f>|g'), 'a b c d e f g');
  eq('保留中文', D.slugify('这和玩游戏有区别吗'), '这和玩游戏有区别吗');
  eq('空标题回退', D.slugify('   '), 'douyin');
  ok('标题截到 60 字符', D.slugify('x'.repeat(200)).length === 60);
  const longName = D.fileName('x'.repeat(200), ID);
  ok('文件名 < 90 字符', longName.length < 90, String(longName.length));
  ok('文件名以 id 结尾', longName.endsWith(` - ${ID}.md`));
  eq('文件名里没有换行', D.slugify('第一行\n第二行').includes('\n'), false);
  eq('yamlQuote 转义引号', D.yamlQuote('a "b"'), '"a \\"b\\""');
  eq('sanitizeBody 消掉独立 ---', D.sanitizeBody('a\n---\nb'), 'a\n—\nb');
}

console.log('\n[8] 失败语义文案（可归因，不许"拿不到"）');
{
  ok('login 含「需要登录」', D.errorText('login').includes('需要登录'), D.errorText('login').slice(0, 24));
  ok('risk 含「被风控拦截」', D.errorText('risk').includes('被风控拦截'), D.errorText('risk').slice(0, 24));
  ok('structure 含「页面结构变更」', D.errorText('structure').includes('页面结构变更'), D.errorText('structure').slice(0, 24));
  ok('short-link 含「短链」', D.errorText('short-link').includes('短链'));
  ok('not-douyin 含「这不是抖音链接」', D.errorText('not-douyin').includes('这不是抖音链接'));
  ok('not-video 区别于 not-douyin（抖音域名但不是作品）', D.errorText('not-video').includes('不是单个作品') && !D.errorText('not-video').includes('这不是抖音链接'));
  ok('mismatch 含「不一致」（复用页读到别的作品时必须可归因）', D.errorText('mismatch').includes('不一致'));
  ok('no-tab 含「抖音标签页」', D.errorText('no-tab').includes('抖音标签页'));
  ok('comments 说明按 0 条处理', D.errorText('comments').includes('0 条'));
  ok('未知 code 返回非空中文兜底', typeof D.errorText('whatever') === 'string' && D.errorText('whatever').length > 10);
  ok('没有 code 也有兜底', D.errorText().length > 10);
  ok('detail 会拼进 structure 文案', D.errorText('structure', 'containers=[]').includes('containers=[]'));
}

console.log('\n[9] 文案/话题尾部开关词清洗（页面按钮文字不是正文）');
{
  eq('stripToggle 去尾部「展开」', D.stripToggle('文案…展开'), '文案…');
  eq('stripToggle 去尾部换行 + 「展开」', D.stripToggle('文案…\n展开'), '文案…');
  eq('stripToggle 去尾部「收起」', D.stripToggle('文案… 收起'), '文案…');
  eq('stripToggle 去尾部全角空格 + 「展开」', D.stripToggle('文案…　展开'), '文案…');
  eq('stripToggle 不误伤正文中间的「展开方式」', D.stripToggle('展开方式'), '展开方式');
  eq('话题尾部「展开」被清洗', D.normalizeInfo({ desc: '#网络工程师展开' }).tags, ['网络工程师']);
  eq('normalizeInfo 清洗「展 开」（中间带空格）', D.normalizeInfo({ desc: '正文…\n 展 开' }).title, '正文…');
}

console.log('\n[10] url 规范化：弹层/主页链接写成 /video/<id>，原链接进 source_url');
{
  const info = D.normalizeInfo({ aweme_id: ID, desc: '规范化测试' });
  const modalUrl = `https://www.douyin.com/user/self?modal_id=${ID}`;
  const md = D.buildNote(info, [], { url: modalUrl, fetchedAt: '2026-12-11' });
  ok('url 被规范成作品页', md.includes(`url: "https://www.douyin.com/video/${ID}"`));
  ok('原链接写进 source_url', md.includes(`source_url: "${modalUrl}"`));
  const plain = D.buildNote(info, [], { url: `https://www.douyin.com/video/${ID}`, fetchedAt: '2026-12-11' });
  ok('链接已是规范作品页时不出现 source_url', !plain.includes('source_url:'));
}

console.log('\n[11] 作者空值 / unverified 文案');
{
  const noAuthor = D.buildNote(D.normalizeInfo({ aweme_id: ID2, desc: '无作者作品' }), [], {});
  ok('作者为空写「未取到」', noAuthor.includes('作者：未取到'));
  ok('作者为空不写「(未知)」', !noAuthor.includes('作者：(未知)'));
  ok('unverified 含「无法确认页面显示的是请求的那个作品」', D.errorText('unverified').includes('无法确认页面显示的是请求的那个作品'));
  ok('unverified 提示「单独打开」', D.errorText('unverified').includes('单独打开'));
}

console.log('\n[12] 逐字稿三态：transcriptMode 边界表 + buildNote 未配置分支');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 严格 === true/false；字符串 "false" 不得被当成关
  const NOTICE = '逐字稿：未配置抖音助手后端（设置里填地址与 token 后可自动生成）';
  eq('NOTICE 逐字符等于 spec §3 常量', D.TRANSCRIPT_UNCONFIGURED_NOTE, NOTICE);

  const modes = [
    [undefined, false, 'auto', false, true],
    [undefined, true, 'auto', true, false],
    [null, true, 'auto', true, false],
    ['false', true, 'auto', true, false],
    [0, false, 'auto', false, true],
    ['', false, 'auto', false, true],
    [{}, false, 'auto', false, true],
    [false, true, 'off', false, false],
    [false, false, 'off', false, false],
    [true, false, 'on', true, false],
    [true, true, 'on', true, false],
  ];
  for (const [raw, configured, mode, requested, unconfigured] of modes) {
    eq('transcriptMode(' + JSON.stringify(raw) + ', ' + configured + ')',
      D.transcriptMode(raw, configured), { mode, requested, unconfigured });
  }
  eq('不看 1 / "1" 之类真值：请求判定只由 configured 决定', D.transcriptMode(1, false), { mode: 'auto', requested: false, unconfigured: true });

  // buildNote 未配置分支：frontmatter 成对 false + ""，正文一行 NOTICE（不是「逐字稿未取到」）
  const info = D.normalizeInfo({ aweme_id: ID, desc: '未配置逐字稿' });
  const md = D.buildNote(info, [], {
    url: `https://www.douyin.com/video/${ID}`,
    fetchedAt: '2026-12-11',
    transcript: { requested: true, ok: false, unconfigured: true, language: '', segments: [], reason: '' },
  });
  ok('未配置：transcript: false', /^transcript: false$/m.test(md));
  ok('未配置：transcript_language: ""', /^transcript_language: ""$/m.test(md));
  ok('未配置：正文含 NOTICE', md.includes(NOTICE));
  ok('未配置：正文不含「逐字稿未取到」', !md.includes('逐字稿未取到'));
  const fmMatch = /^---\n([\s\S]*?)\n---/m.exec(md);
  ok('未配置：提醒文案不进 frontmatter', !!fmMatch && !fmMatch[1].includes('未配置抖音助手后端'));
  ok('未配置：仍有 ## 逐字稿 小节', md.includes('## 逐字稿'));

  // 对照：强制开失败（无 unconfigured）仍写「逐字稿未取到：」
  const mdFail = D.buildNote(info, [], {
    url: `https://www.douyin.com/video/${ID}`,
    fetchedAt: '2026-12-11',
    transcript: { requested: true, ok: false, language: '', segments: [], reason: '' },
  });
  ok('失败分支仍写「逐字稿未取到：」', mdFail.includes('逐字稿未取到：'));
  ok('失败分支不写 NOTICE 一行', !mdFail.includes(NOTICE));

  // 未请求（强制关）：不出现 transcript 键与小节（与既有输出一致）
  const mdOff = D.buildNote(info, [], { url: `https://www.douyin.com/video/${ID}`, fetchedAt: '2026-12-11' });
  ok('未请求：无 transcript: 键', !mdOff.includes('transcript:'));
  ok('未请求：无 ## 逐字稿', !mdOff.includes('## 逐字稿'));
}

console.log('\n[13] 计数解析 parseDomCount + normalizeInfo self 兜底（AC1 / AC2）');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 整串数字匹配，非数字 → null；null ≠ 0
  eq('parseDomCount 834', D.parseDomCount('834'), 834);
  eq('parseDomCount 1.2万', D.parseDomCount('1.2万'), 12000);
  eq('parseDomCount 1.2 万（带空格）', D.parseDomCount('1.2 万'), 12000);
  eq('parseDomCount 1.9w', D.parseDomCount('1.9w'), 19000);
  eq('parseDomCount 1.9W', D.parseDomCount('1.9W'), 19000);
  eq('parseDomCount 1,234', D.parseDomCount('1,234'), 1234);
  eq('parseDomCount 12.5亿', D.parseDomCount('12.5亿'), 1250000000);
  eq('parseDomCount 数字输入', D.parseDomCount(857), 857);
  eq('parseDomCount 暂无 → null（不是 0）', D.parseDomCount('暂无'), null);
  eq('parseDomCount 空串 → null', D.parseDomCount(''), null);
  eq('parseDomCount undefined → null', D.parseDomCount(undefined), null);
  eq('parseDomCount 123abc → null（不把前缀数字当统计）', D.parseDomCount('123abc'), null);
  // verify F2：两个独立数字不能被空白拼成一个数（"12 34" 不得变成 1234）
  eq('parseDomCount "12 34" → null', D.parseDomCount('12 34'), null);
  eq('parseDomCount "1 234" → null', D.parseDomCount('1 234'), null);
  // AC1：站点导航「我的」不是作者，author_id 归一为空串
  eq('normalizeInfo authorId=self → 空串', D.normalizeInfo({ author: { nickname: '我的', uid: 'self' } }).authorId, '');
  eq('normalizeInfo authorId=SELF（大小写）→ 空串', D.normalizeInfo({ author: { nickname: 'x', uid: 'SELF' } }).authorId, '');
  eq('normalizeInfo 正常 uid 不受影响', D.normalizeInfo({ author: { nickname: 'x', uid: 'MS4abc' } }).authorId, 'MS4abc');

  // verify F1：部分解析时逐项三态（缺失项写「未取到」，不写 0）
  // std: STD-004 | RFC 2119/8174 | 未知统计 MUST NOT 写 0
  const partial = D.normalizeInfo({
    aweme_id: ID2, desc: '部分统计',
    statistics: { digg_count: 834, comment_count: 26, collect_count: 761, share_count: 120 },
  });
  eq('部分统计：statsFound.play=false', partial.statsFound.play, false);
  eq('部分统计：statsFound.digg=true', partial.statsFound.digg, true);
  const pmd = D.buildNote(partial, [], {});
  ok('部分统计：已知项照写数值', pmd.includes('like_count: 834') && pmd.includes('comment_count: 26'), 'frontmatter');
  ok('部分统计：缺失项 frontmatter 不写 0', !/^play_count: 0$/m.test(pmd));
  ok('部分统计：缺失项正文写「未取到」', /播放：未取到 · 点赞：834/.test(pmd), '数据行');
  // verify F1（合集路径）：合集 statLine 同样逐项判定，不能把缺失的 play 写成「播放 0」
  const collPart = D.buildCollection({ items: [{ info: partial }] });
  ok('合集：部分统计缺失项写「未取到」', collPart.md.includes('- 数据：播放 未取到 · 点赞 834 · 评论 26 · 收藏 761 · 分享 120'), collPart.md.split('\n').find((l) => l.startsWith('- 数据：')));
  ok('合集：不写「播放 0」冒充', !collPart.md.includes('播放 0'), '数据行');
  const collUnknown = D.buildCollection({ items: [{ info: D.normalizeInfo({ aweme_id: ID2, desc: 'x' }) }] });
  ok('合集：一项都没取到仍写单值「未取到」', collUnknown.md.includes('- 数据：未取到'), '数据行');
  ok('部分统计：正文不写 0 冒充', !pmd.includes('播放：0'));
  const zero = D.buildNote(D.normalizeInfo({ aweme_id: ID2, desc: '真的 0', statistics: { digg_count: 0 } }), [], {});
  ok('平台确实 0 时仍写 0', zero.includes('like_count: 0') && /播放：未取到 · 点赞：0/.test(zero), 'zero 与未知可区分');
}

console.log('\n[14] 短标题 shortTitle + buildNote（AC4 去话题 / ≤60 / 全文保留）');
{
  // std: STD-012 | 项目既有约定（Obsidian 笔记）| frontmatter title 与 # 标题去话题，## 文案 保留全文
  const desc = '如何制作2D水面 第二期 #2D水面制作后期干货分享 #游戏制作 #2d游戏 #独立游戏';
  eq('shortTitle 去话题', D.shortTitle(desc, []), '如何制作2D水面 第二期');
  const info = D.normalizeInfo({
    aweme_id: ID,
    desc,
    tags: ['2D水面制作后期干货分享', '游戏制作', '2d游戏', '独立游戏'],
  });
  const md = D.buildNote(info, [], { fetchedAt: '2026-12-11' });
  ok('frontmatter title 无 #', md.includes('title: "如何制作2D水面 第二期"'), 'title 行');
  ok('frontmatter title ≤60', (() => { const m = /^title: "(.*)"$/m.exec(md); return !!m && m[1].length <= 60; })());
  ok('## 文案 保留完整话题', md.includes('#2D水面制作后期干货分享') && md.includes('#独立游戏'), '文案节');
  ok('tags 仍是 4 项', md.includes('tags: "#2D水面制作后期干货分享 #游戏制作 #2d游戏 #独立游戏"'), 'tags 行');
  ok('# 标题与 frontmatter 一致', md.includes('# 如何制作2D水面 第二期'), '正文标题');
  const longT = D.shortTitle('甲'.repeat(80), []);
  ok('超长 → 总长 60', longT.length === 60, String(longT.length));
  ok('超长 → 以 … 结尾', longT.endsWith('…'));
  eq('去话题后为空 → 回落原文前 60 字', D.shortTitle('#话题甲 #话题乙', []), '#话题甲 #话题乙');
  eq('空 desc → 空串', D.shortTitle('', []), '');
  ok('只有话题时 buildNote 仍有非空标题', D.buildNote(D.normalizeInfo({ aweme_id: ID2, desc: '#只有话题' }), [], {}).includes('# #只有话题'));

  // verify F3：按码点截断，不劈开 emoji 代理对（否则孤立高代理进 YAML/文件名）
  // std: STD-071 | OWASP ASVS 4.0.3 V5（输入校验 / 文本截断）| Unicode 15.0 / RFC 3629：截断 MUST NOT 切开代理对
  const hasLoneSurrogate = (s) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = s.charCodeAt(i + 1);
        if (!(d >= 0xdc00 && d <= 0xdfff)) return true;
        i++;
      } else if (c >= 0xdc00 && c <= 0xdfff) return true;
    }
    return false;
  };
  const emojiT = D.shortTitle('😀'.repeat(80), []);
  eq('emoji 标题按码点总长 60', Array.from(emojiT).length, 60);
  ok('emoji 截断不产生孤立代理', !hasLoneSurrogate(emojiT), JSON.stringify(emojiT.slice(-3)));
  const emojiMid = D.shortTitle('甲'.repeat(58) + '😀' + '乙'.repeat(5), []);
  ok('代理对落在边界也不被劈开', !hasLoneSurrogate(emojiMid) && emojiMid.endsWith('…'), JSON.stringify(emojiMid.slice(-4)));

  // verify 第 5 轮 F4：文件名（slugify）同样按码点截断，且 emoji 标题下与 frontmatter 标题前缀逐字一致
  // std: STD-071 | OWASP ASVS 4.0.3 V5（输入校验 / 文本截断）| 文件名截断 MUST NOT 切开代理对
  // std: STD-093 | Chrome 下载契约 | 文件名与标题同源（同一 noteTitle/slugify 链路）
  const emojiSlug = D.slugify('😀'.repeat(40));
  eq('emoji 文件名按码点保留 40', Array.from(emojiSlug).length, 40);
  ok('emoji 文件名不产生孤立代理', !hasLoneSurrogate(emojiSlug), JSON.stringify(emojiSlug.slice(-2)));
  const emojiFile = D.fileName(emojiT, ID2);
  ok('emoji 文件名前缀 == 标题', emojiFile.startsWith(emojiT + ' - '), JSON.stringify(emojiFile.slice(0, 8)));
  const emojiFile2 = D.fileName(D.shortTitle('甲'.repeat(11) + '😀'.repeat(30), []), ID2);
  ok('中文+emoji 文件名不劈代理对', !hasLoneSurrogate(emojiFile2), JSON.stringify(emojiFile2.slice(0, 12)));
}

console.log('\n[15] 评论清洗 cleanCommentText + normalizeComments（AC5 只留正文）');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面评论是不可信文本：剥作者前缀与时间/赞数/UI 尾缀
  const cs = D.normalizeComments([{ author: 'Relive♪Blue', text: 'Relive♪Blue...3d的水面…15小时前·四川1分享回复' }]);
  eq('证据行 → 只留正文', cs[0].text, '3d的水面…');
  eq('timeText 分离', cs[0].timeText, '15小时前·四川');
  eq('likeCount 分离', cs[0].likeCount, 1);
  eq('author 原样保留', cs[0].author, 'Relive♪Blue');
  eq('时间/地区/赞数不残留进正文', !/15小时前|四川|分享|回复/.test(cs[0].text), true);

  const keep = D.normalizeComments([{ author: '甲', text: '谢谢回复' }]);
  eq('「谢谢回复」不误伤', keep[0].text, '谢谢回复');
  const emoji = D.normalizeComments([{ author: '甲', text: '😀😀' }]);
  eq('纯表情保留', emoji.length === 1 && emoji[0].text, '😀😀');
  eq('空正文丢弃', D.normalizeComments([{ author: '甲', text: '' }, { author: '乙', text: '   ' }]).length, 0);
  eq('只剩作者名 → 丢弃', D.normalizeComments([{ author: '甲', text: '甲' }]).length, 0);

  const reply = D.normalizeComments([{ author: '乙', text: '回复内容', isReply: true }]);
  ok('isReply 保留正文', reply.length === 1 && reply[0].isReply === true && reply[0].text === '回复内容');
  eq('普通评论默认 isReply=false', cs[0].isReply, false);
  const at = D.normalizeComments([{ author: '丙', text: '回复 @甲：同意' }]);
  eq('嵌套「回复 @甲：」前缀去掉', at[0].text, '同意');
  // verify F8：裸 `@提及` 只在回复语境才是页面前缀；普通评论里的 @ 是用户正文，不得删
  eq('普通评论 @提及 保留', D.normalizeComments([{ author: '丁', text: '@张三 今天几点' }])[0].text, '@张三 今天几点');
  eq('回复 @提及 去前缀', D.normalizeComments([{ author: '丁', text: '@张三 同意', isReply: true }])[0].text, '同意');
  // verify 第 5 轮 F3：回复 `@甲：内容` 形状必须连冒号一起剥，正文不得残留前导「：」
  eq('回复 @提及:（带冒号）→ 不残留冒号', D.normalizeComments([{ author: '丁', text: '@甲：谢谢分享', isReply: true }])[0].text, '谢谢分享');

  const md = D.buildNote(D.normalizeInfo({ aweme_id: ID, desc: 'x' }), [{ author: '乙', text: '回复内容', likes: 0, isReply: true }], {});
  ok('buildNote 回复行含「回复」标记且正文在', md.includes('- **乙**（回复）：回复内容'), '回复行');

  // verify F4：正文中间的「3天前」不当发布时间；单个「分享」不当按钮尾缀
  eq('正文里的「3天前」不被当尾缀', D.normalizeComments([{ author: '某甲', text: '你好3天前我们见过' }])[0].text, '你好3天前我们见过');
  eq('正文里的「3天前」不进 timeText', D.normalizeComments([{ author: '某甲', text: '你好3天前我们见过' }])[0].timeText, '');
  eq('结尾单个「1万分享」不被截断', D.normalizeComments([{ author: '某甲', text: '确实1万分享' }])[0].text, '确实1万分享');
  eq('尾部「赞数 + 分享回复」仍被剥离', D.normalizeComments([{ author: '某乙', text: '不错12分享回复' }])[0].text, '不错');

  // verify F3：自然中文里的 UI 词（不紧邻时间/赞数）不是按钮尾缀，不得剥掉
  eq('「请分享回复」保持原样', D.normalizeComments([{ author: '甲', text: '请分享回复' }])[0].text, '请分享回复');
  eq('「欢迎大家分享回复」保持原样', D.normalizeComments([{ author: '甲', text: '欢迎大家分享回复' }])[0].text, '欢迎大家分享回复');
  eq('作者名同形开头（无省略号）不误剥', D.normalizeComments([{ author: '好', text: '好的谢谢' }])[0].text, '好的谢谢');
  eq('作者名 + 省略号仍剥离', D.normalizeComments([{ author: '甲', text: '甲…正文内容' }])[0].text, '正文内容');
  eq('时间紧邻单个 UI 词仍剥离', D.normalizeComments([{ author: '甲', text: '正文3天前·江苏分享' }])[0].text, '正文');
  eq('时间紧邻单个 UI 词 → timeText', D.normalizeComments([{ author: '甲', text: '正文3天前·江苏分享' }])[0].timeText, '3天前·江苏');
}

console.log('\n[16] 图片内嵌纯函数：MIME 白名单 / base64 / data URI / 注记 / buildNote 渲染矩阵（AC3 / AC4）');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | content-type 严格白名单（jpeg/png/webp/gif），去参数后小写匹配
  eq('imageMime image/jpeg', D.imageMime('image/jpeg'), 'image/jpeg');
  eq('imageMime 带参数', D.imageMime('image/jpeg; charset=binary'), 'image/jpeg');
  eq('imageMime 大写+空白', D.imageMime('  IMAGE/PNG  '), 'image/png');
  eq('imageMime image/webp', D.imageMime('image/webp'), 'image/webp');
  eq('imageMime image/gif', D.imageMime('image/gif'), 'image/gif');
  eq('imageMime 拒绝 image/svg+xml', D.imageMime('image/svg+xml'), '');
  eq('imageMime 拒绝 image/bmp', D.imageMime('image/bmp'), '');
  eq('imageMime 拒绝 application/octet-stream', D.imageMime('application/octet-stream'), '');
  eq('imageMime 拒绝 text/html', D.imageMime('text/html'), '');
  eq('imageMime 空值 → 空串', D.imageMime(''), '');
  eq('imageMime null → 空串', D.imageMime(null), '');
  eq('EMBED_MAX_BYTES = 4MB', D.EMBED_MAX_BYTES, 4 * 1024 * 1024);

  // std: STD-006 | OWASP Top 10 2021 A03/A08 | 手写 base64：不依赖 btoa/Buffer/TextEncoder，输出只在字母表 + '='
  eq('base64 空串 → 空', D.base64Encode(''), '');
  eq('base64 a', D.base64Encode('a'), 'YQ==');
  eq('base64 ab', D.base64Encode('ab'), 'YWI=');
  eq('base64 abc', D.base64Encode('abc'), 'YWJj');
  eq('base64 已知向量 Man → TWFu', D.base64Encode('Man'), 'TWFu');
  eq('base64 字节数组 [0,255]', D.base64Encode([0, 255]), 'AP8=');
  eq('base64 Uint8Array', D.base64Encode(new Uint8Array([0x4d, 0x61, 0x6e])), 'TWFu');
  eq('base64 ArrayBuffer', D.base64Encode(new Uint8Array([1, 2, 3]).buffer), 'AQID');
  eq('base64 null → 空', D.base64Encode(null), '');
  ok('base64 输出只含字母表与 = / 长度 4 的倍数',
    (() => { const s = D.base64Encode(new Uint8Array(1000).fill(200)); return /^[A-Za-z0-9+/]*={0,2}$/.test(s) && s.length % 4 === 0; })());

  // std: STD-011 | CommonMark 0.30 + GFM | data URI 只由白名单 MIME + base64 组成
  eq('toDataUri jpeg', D.toDataUri('image/jpeg', 'Man'), 'data:image/jpeg;base64,TWFu');
  eq('toDataUri 带参数（取主类型）', D.toDataUri('image/png; charset=x', 'abc'), 'data:image/png;base64,YWJj');
  eq('toDataUri 非白名单 → 空', D.toDataUri('image/svg+xml', 'M'), '');
  eq('toDataUri 空内容 → 空', D.toDataUri('image/gif', ''), '');

  // std: STD-046 | 项目既有约定（中文单源）| 注记文案逐字符锁定
  const ANN_URL = 'https://p3-sign.douyinpic.com/a.jpg';
  eq('注记 oversize 逐字符', D.embedAnnotation('oversize', ANN_URL), '（图片过大未内嵌：https://p3-sign.douyinpic.com/a.jpg）');
  eq('注记 fail 逐字符', D.embedAnnotation('fail', ANN_URL, 'HTTP 500'), '（内嵌失败：HTTP 500）');
  eq('注记未知 kind → 空串', D.embedAnnotation('nope', ANN_URL), '');

  const IMG1 = 'https://p3-sign.douyinpic.com/a.jpg';
  const IMG2 = 'https://p3-sign.douyinpic.com/b.jpg';
  const COVER = 'https://p3-sign.douyinpic.com/c.jpg';
  const D1 = 'data:image/jpeg;base64,AAA';
  const D2 = 'data:image/jpeg;base64,BBB';
  const infoImg = D.normalizeInfo({ aweme_id: ID, desc: '图集', images: [{ url_list: [IMG1, IMG2] }], cover: { url_list: [COVER] } });
  const infoCover = D.normalizeInfo({ aweme_id: ID2, desc: '视频', cover: { url_list: [COVER] } });
  const opts = (embed) => ({ url: `https://www.douyin.com/video/${ID}`, fetchedAt: '2026-12-11', embed });

  // 矩阵 1：图集内嵌成功 → data URI 行，原 URL 不再作为 image 目标
  const mEmbed = D.buildNote(infoImg, [], opts({ data: { [IMG1]: D1, [IMG2]: D2 }, skip: {}, fail: {} }));
  ok('图集内嵌：图片 1 用 data URI', mEmbed.includes(`![图片 1](<${D1}>)`), '图片 1');
  ok('图集内嵌：图片 2 用 data URI', mEmbed.includes(`![图片 2](<${D2}>)`));
  ok('图集内嵌：原 URL 不再以 image 行出现', !mEmbed.includes(`![图片 1](${IMG1})`) && !mEmbed.includes(`![图片 2](${IMG2})`));
  ok('图集内嵌：仍有 ## 图片 小节', mEmbed.includes('## 图片'));

  // 矩阵 2：仅封面内嵌成功
  const mCover = D.buildNote(infoCover, [], opts({ data: { [COVER]: D1 }, skip: {}, fail: {} }));
  ok('仅封面内嵌：![封面](<data URI>)', mCover.includes(`![封面](<${D1}>)`), '封面');
  ok('仅封面内嵌：原封面 URL 不再作为 image 目标', !mCover.includes(`![封面](${COVER})`));

  // 矩阵 3：超 4MB → 只写注记，不写 image 行
  const mSkip = D.buildNote(infoImg, [], opts({ data: { [IMG1]: D1 }, skip: { [IMG2]: '超出 4MB 总上限' }, fail: {} }));
  ok('超限：注记逐字符', mSkip.includes(`（图片过大未内嵌：${IMG2}）`), '注记');
  ok('超限：无该图 image 行', !mSkip.includes(`![图片 2](${IMG2})`) && !mSkip.includes(`![图片 2](<`));
  ok('超限：另一张仍内嵌', mSkip.includes(`![图片 1](<${D1}>)`));
  const mSkipCover = D.buildNote(infoCover, [], opts({ data: {}, skip: { [COVER]: '超出 4MB 总上限' }, fail: {} }));
  ok('超限（仅封面）：注记 + 无 image 行',
    mSkipCover.includes(`（图片过大未内嵌：${COVER}）`) && !mSkipCover.includes(`![封面](${COVER})`));

  // 矩阵 4：取回失败 → 保留 URL 行 + 下一行注记
  const mFail = D.buildNote(infoImg, [], opts({ data: { [IMG1]: D1 }, skip: {}, fail: { [IMG2]: 'HTTP 500' } }));
  ok('失败：原 URL 保留', mFail.includes(`![图片 2](${IMG2})`));
  ok('失败：下一行写注记', mFail.includes(`![图片 2](${IMG2})\n（内嵌失败：HTTP 500）`), '注记行');
  const mFailCover = D.buildNote(infoCover, [], opts({ data: {}, skip: {}, fail: { [COVER]: 'fetch timeout' } }));
  ok('失败（仅封面）：URL + 注记',
    mFailCover.includes(`![封面](${COVER})\n（内嵌失败：fetch timeout）`));

  // 矩阵 5：非图片类型未进任何表 → 与未内嵌完全一致
  const mPlain = D.buildNote(infoImg, [], opts({ data: {}, skip: {}, fail: {} }));
  ok('非图片未进表：URL 行原样', mPlain.includes(`![图片 1](${IMG1})`) && !mPlain.includes('data:'));
  ok('非图片未进表：不写任何注记', !mPlain.includes('内嵌失败') && !mPlain.includes('图片过大未内嵌'));

  // 矩阵 6：不传 embed 与空 embed 逐字节一致（默认关不回归）
  const mOld = D.buildNote(infoImg, [], { url: `https://www.douyin.com/video/${ID}`, fetchedAt: '2026-12-11' });
  ok('不传 embed 与空 embed 输出逐字节一致', mOld === mPlain);
  ok('不传 embed：无 data URI / 无注记', !mOld.includes('data:') && !mOld.includes('内嵌失败'));

  // 矩阵 7：无图无封面仍写「（页面未提供图片）」（传了 embed 也不变）
  const mNone = D.buildNote(D.normalizeInfo({ aweme_id: ID, desc: 'x' }), [], opts({ data: {}, skip: {}, fail: {} }));
  ok('无图无封面：文案不变', mNone.includes('（页面未提供图片）'));
}

console.log('\n[17] 复用旧笔记纯函数：逐字稿段数 / 完整度 / 合集分节切片（B1）');
{
  // 一份「完整」的单条笔记：frontmatter + 逐字稿 3 段 + 画面文字 2 段
  const fullNote = [
    '---',
    'title: "完整笔记"',
    'type: "video"',
    'aweme_id: "' + ID + '"',
    '---',
    '',
    '# 完整笔记',
    '',
    '## 文案',
    '',
    '正文',
    '',
    '## 逐字稿',
    '',
    '[00:00] 第一句',
    '[00:12] 第二句',
    '[01:05] 第三句',
    '',
    '## 画面文字',
    '',
    '[00:03] 画面一',
    '[00:09] 画面二',
    '',
    '## 截图',
    '',
    '（没有截图）',
    '',
  ].join('\n');
  eq('transcriptSegments 只数 ## 逐字稿 小节', D.transcriptSegments(fullNote), 3);
  const cFull = D.noteCompleteness(fullNote);
  eq('noteCompleteness 完整 → ok', cFull.ok, true);
  eq('noteCompleteness 完整 → segments / ocr / type',
    [cFull.segments, cFull.ocr, cFull.type], [3, 2, 'video']);
  eq('noteCompleteness 完整 → reason 空', cFull.reason, '');

  // 有画面文字、无逐字稿 → 不完整（reason=no-transcript），且 OCR 的 [mm:ss] 不计进逐字稿
  const ocrOnly = [
    '---', 'title: "只有画面"', 'type: "video"', '---', '',
    '# 只有画面', '', '## 文案', '', '正文', '',
    '## 画面文字', '', '[00:01] 画面一', '[00:02] 画面二', '[00:03] 画面三', '',
  ].join('\n');
  eq('transcriptSegments 跳过 ## 画面文字 小节', D.transcriptSegments(ocrOnly), 0);
  const cOcr = D.noteCompleteness(ocrOnly);
  eq('有画面无逐字稿 → ok:false', cOcr.ok, false);
  eq('有画面无逐字稿 → reason=no-transcript', cOcr.reason, 'no-transcript');
  eq('有画面无逐字稿 → ocr 仍计数', cOcr.ocr, 3);

  // 空 md → empty；纯文案（两者都 0）→ no-video-text
  eq('空 md → reason=empty', D.noteCompleteness('').reason, 'empty');
  eq('只有空白 → reason=empty', D.noteCompleteness('   \n\n').reason, 'empty');
  const noText = ['---', 'title: "只有文案"', 'type: "video"', '---', '', '# 只有文案', '', '## 文案', '', '正文', ''].join('\n');
  eq('逐字稿与画面都 0 → reason=no-video-text', D.noteCompleteness(noText).reason, 'no-video-text');
  eq('逐字稿与画面都 0 → segments 0', D.noteCompleteness(noText).segments, 0);

  // 图文作品：没有逐字稿概念 → 直接完整
  const imageNote = ['---', 'title: "图文"', 'type: "image"', '---', '', '# 图文', '', '## 文案', '', '正文', ''].join('\n');
  const cImg = D.noteCompleteness(imageNote);
  eq('type=image → ok:true（无逐字稿概念）', cImg.ok, true);
  eq('type=image → segments 0 但 type=image', [cImg.segments, cImg.type], [0, 'image']);

  // 没有 ## 逐字稿 小节时退化为全文计数（旧格式 / 手工笔记）
  const noSection = ['# 手工笔记', '', '[00:05] 一句话', '[00:30] 另一句', ''].join('\n');
  eq('无逐字稿小节 → 全文计数', D.transcriptSegments(noSection), 2);
  ok('无逐字稿小节的全文计数同样判完整', D.noteCompleteness(noSection).ok === true);

  // 合集里的单条小节：标题被降一级成 ### 逐字稿，仍要继续数得到
  const demoted = ['### 逐字稿', '', '[00:01] 甲', '[00:02] 乙', '', '### 画面文字', '', '[00:03] 画面'].join('\n');
  eq('### 逐字稿（降级）仍能数出 2 段', D.transcriptSegments(demoted), 2);

  // ── sliceBatchSection：合集分节命中 / 未命中 ──────────────────────────────
  const batch = [
    '# 抖音系列笔记',
    '',
    '## 目录',
    '',
    '1. 甲（#甲）',
    '',
    '## 1. 甲',
    '',
    `来源：https://www.douyin.com/video/${ID}`,
    '作者：作者甲',
    '',
    '### 逐字稿',
    '',
    '[00:01] 甲的逐字稿',
    '',
    '## 2. 乙',
    '',
    `来源：https://www.douyin.com/video/${ID2}`,
    '作者：作者乙',
    '',
    '### 文案',
    '',
    '乙的文案',
    '',
  ].join('\n');
  const sec1 = D.sliceBatchSection(batch, ID);
  ok('sliceBatchSection：按 来源 里的作品 id 命中第 1 节', sec1.indexOf('## 1. 甲') === 0, JSON.stringify(sec1.slice(0, 12)));
  ok('sliceBatchSection：第 1 节含该条逐字稿', sec1.indexOf('[00:01] 甲的逐字稿') >= 0);
  ok('sliceBatchSection：切到下一个 ## 为止（不含第 2 节）', sec1.indexOf('## 2. 乙') < 0 && sec1.indexOf('乙的文案') < 0);
  const sec2 = D.sliceBatchSection(batch, ID2);
  ok('sliceBatchSection：命中第 2 节', sec2.indexOf('## 2. 乙') === 0 && sec2.indexOf('乙的文案') >= 0);
  eq('sliceBatchSection：作品不在合集里 → 空串', D.sliceBatchSection(batch, '7300000000000000009'), '');
  eq('sliceBatchSection：空 id / 空 md → 空串', [D.sliceBatchSection(batch, ''), D.sliceBatchSection('', ID)], ['', '']);

  // aweme_id 行也能命中（有些合集小节只留 frontmatter 字段）
  const byIdField = ['## 1. 丙', '', `aweme_id: "${ID}"`, '', '### 逐字稿', '', '[00:07] 丙'].join('\n');
  ok('sliceBatchSection：aweme_id: "<id>" 也命中', D.sliceBatchSection(byIdField, ID).indexOf('## 1. 丙') === 0);
  ok('分节直接判完整（有逐字稿）', D.noteCompleteness(D.sliceBatchSection(batch, ID)).ok === true);
  ok('分节判不完整（只有文案）', D.noteCompleteness(D.sliceBatchSection(batch, ID2)).ok === false);
}

console.log('\n[18] 完成度写进产物本身：buildNote transcript_segments / buildBatchNote 三计数 + 正文完成度行（A4）');
{
  // 为什么要它：完成度此前只在工具返回文本里，模型嘴上仍可能说错；文件本身必须自证。
  // std: STD-053 | 项目测试口径（测试即契约，只追加断言）| 整组新增，既有断言一条未改
  // std: STD-004 | RFC 2119/8174 | 没有逐字稿写 0（不省略键）；缺逐字稿 ≠ 视频没有内容
  const info = D.normalizeInfo({ aweme_id: ID, desc: '完成度写进文件' });
  const baseOpts = { url: `https://www.douyin.com/video/${ID}`, fetchedAt: '2026-12-11' };

  // ── buildNote：transcript_segments 0 与 N 两种 ──────────────────────────────
  const segs = [{ start: 1, text: '甲' }, { start: 3, text: '乙' }, { start: 5, text: '丙' }];
  const mdOk = D.buildNote(info, [], Object.assign({}, baseOpts, {
    transcript: { requested: true, ok: true, unconfigured: false, language: 'zh', segments: segs, reason: '' },
  }));
  ok('成功：frontmatter 有 transcript_segments: 3', /^transcript_segments: 3$/m.test(mdOk));
  const okLines = mdOk.split('\n');
  eq('成功：transcript_segments 紧跟在 transcript_language 之后',
    [okLines[okLines.indexOf('transcript_language: "zh"') + 1]], ['transcript_segments: 3']);

  const mdZero = D.buildNote(info, [], Object.assign({}, baseOpts, {
    transcript: { requested: true, ok: false, unconfigured: false, language: '', segments: [], reason: '超时' },
  }));
  ok('0 段：写 transcript_segments: 0（不省略键）', /^transcript_segments: 0$/m.test(mdZero));
  const zLines = mdZero.split('\n');
  eq('0 段：仍在 transcript_language 之后',
    [zLines[zLines.indexOf('transcript_language: ""') + 1]], ['transcript_segments: 0']);

  // 宿主显式喂数优先（douyin_note 传 tr.segments.length）
  const mdHost = D.buildNote(info, [], Object.assign({}, baseOpts, {
    transcript: { requested: true, ok: true, unconfigured: false, language: 'zh', segments: segs, reason: '' },
    transcriptSegments: 7,
  }));
  ok('宿主显式传入优先：transcript_segments: 7', /^transcript_segments: 7$/m.test(mdHost));

  // 未请求逐字稿：既有输出逐字节不变（没有 transcript_language，也就没有 transcript_segments）
  const mdOff = D.buildNote(info, [], baseOpts);
  ok('未请求逐字稿：不出现 transcript_segments 键', !mdOff.includes('transcript_segments'));

  // 既有 frontmatter 行序未被破坏（type → cover → image_count 一段原样保留）
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(mdOk)[1].split('\n');
  const idx = (k) => fm.findIndex((l) => l.startsWith(k + ':'));
  ok('既有行序：title 在 author 之前', idx('title') >= 0 && idx('title') < idx('author'));
  ok('既有行序：cover 紧跟 type / image_count 紧跟 cover',
    idx('type') < idx('cover') && idx('cover') + 1 === idx('image_count'));
  ok('既有行序：transcript < transcript_language < transcript_segments',
    idx('transcript') < idx('transcript_language') && idx('transcript_language') + 1 === idx('transcript_segments'));

  // ── buildBatchNote：三字段 + 正文完成度行 ──────────────────────────────────
  const part = (id, title) => ['---', `title: "${title}"`, '---', '', `# ${title}`, '', '## 文案', '', `正文 ${id}`, ''].join('\n');
  const parts = [
    { id: ID, url: `https://www.douyin.com/video/${ID}`, title: '完整条', author: '甲', md: part(ID, '完整条') },
    { id: ID2, url: `https://www.douyin.com/video/${ID2}`, title: '缺条', author: '乙', md: part(ID2, '缺条') },
  ];
  const bmd = D.buildBatchNote(parts, {
    generatedAt: '2026-12-12T00:00:00.000Z',
    failed: [], ocr: true, transcript: true, skipped: 0,
    completeCount: 1, missingTranscriptCount: 1, imageItemCount: 2,
  });
  ok('合集：complete_count: 1', /^complete_count: 1$/m.test(bmd));
  ok('合集：missing_transcript_count: 1', /^missing_transcript_count: 1$/m.test(bmd));
  ok('合集：image_item_count: 2', /^image_item_count: 2$/m.test(bmd));
  const bfm = /^---\n([\s\S]*?)\n---\n/.exec(bmd)[1].split('\n');
  eq('合集：三字段插在 transcript 之后、--- 之前（其它行序不变）',
    bfm.slice(bfm.indexOf('transcript: true') + 1),
    ['complete_count: 1', 'missing_transcript_count: 1', 'image_item_count: 2']);
  ok('合集：source: douyin-batch 仍在 transcript 之前', bfm.indexOf('source: douyin-batch') < bfm.indexOf('transcript: true'));

  // 正文完成度行：H1 之下、## 目录 之上（且带「≠ 视频没有内容」的口径说明）
  const blines = bmd.split('\n');
  const h1 = blines.findIndex((l) => l.startsWith('# '));
  const toc = blines.findIndex((l) => l === '## 目录');
  const done = blines.findIndex((l) => l.startsWith('> 完成度：'));
  ok('合集：完成度行在 H1 之下、目录之上', h1 >= 0 && toc > h1 && done > h1 && done < toc, `h1=${h1} done=${done} toc=${toc}`);
  ok('合集：完成度行写三计数且说明缺逐字稿口径',
    blines[done] === '> 完成度：完整 1 / 缺逐字稿 1 / 图文 2（缺逐字稿 = 本机没取到，≠ 视频没有内容）', blines[done]);

  // meta 未提供：三计数都写 0（不 throw），正文同为 0 / 0 / 0
  const plain = D.buildBatchNote(parts, null);
  eq('合集：meta 缺省 → 三计数全 0',
    ['complete_count', 'missing_transcript_count', 'image_item_count'].map((k) => (new RegExp('^' + k + ': (\\d+)$', 'm').exec(plain) || [])[1]),
    ['0', '0', '0']);
  ok('合集：meta 缺省 → 正文完成度行也是 0/0/0', plain.includes('> 完成度：完整 0 / 缺逐字稿 0 / 图文 0（缺逐字稿 = 本机没取到，≠ 视频没有内容）'));

  // 脏计数：负数 / 小数 / 非数字 → 兜成非负整数（不 throw）
  const dirtyCounts = D.buildBatchNote(parts, { completeCount: -3, missingTranscriptCount: 'x', imageItemCount: 2.9 });
  eq('合集：脏计数兜底为 0 / 0 / 2',
    ['complete_count', 'missing_transcript_count', 'image_item_count'].map((k) => (new RegExp('^' + k + ': (\\d+)$', 'm').exec(dirtyCounts) || [])[1]),
    ['0', '0', '2']);
}

console.log('\n[19] 逐字稿可自证质量：水印判定 / 覆盖范围 / 覆盖文案（AC5/AC6 纯函数层）');
{
  // douyin-1：单段画面水印（RED：改前没有 watermarkOnly）
  ok('[douyin-1] 单段「字幕by索兰娅」→ 判为疑似水印',
    D.watermarkOnly([{ start: 0, end: 2, text: '字幕by索兰娅' }]) === true);
  ok('[douyin-1b] 「字幕：by 某某」→ true', D.watermarkOnly([{ start: 0, end: 2, text: '字幕：by 某某' }]) === true);
  ok('[douyin-1b] 「@小王 制作」→ true', D.watermarkOnly([{ start: 0, end: 2, text: '@小王 制作' }]) === true);

  // douyin-2：负例（宁漏判，不误杀）
  const normal22 = [];
  for (let i = 0; i < 22; i++) normal22.push({ start: i * 10, end: i * 10 + 10, text: '第' + (i + 1) + '段：2D游戏里一条会流的河怎么做出来' });
  ok('[douyin-2] 22 段正常稿 → false', D.watermarkOnly(normal22) === false);
  ok('[douyin-2] 单段普通短句「录音转写」→ false', D.watermarkOnly([{ start: 0, end: 3, text: '录音转写' }]) === false);
  ok('[douyin-2] 单段 30 字长句（含「字幕」但不匹配样式）→ false',
    D.watermarkOnly([{ start: 0, end: 3, text: '这段字幕由热心网友人工听写整理可能有错漏请以原视频为准' }]) === false);
  ok('[douyin-2] 单段短句含「字幕」但不是「字幕by」样式 → false（窄正则）',
    D.watermarkOnly([{ start: 0, end: 3, text: '字幕组翻译可能有误' }]) === false);
  ok('[douyin-2] 非数组 / 空数组 → false', D.watermarkOnly(null) === false && D.watermarkOnly([]) === false);
  ok('[douyin-2] 两段里有一段像水印 → 段数不是 1，不判水印',
    D.watermarkOnly([{ text: '字幕by索兰娅' }, { text: '正常内容' }]) === false);

  // douyin-3：覆盖范围字段形状
  eq('[douyin-3] T1 形状（缺 text 也算）：三键齐全',
    Object.keys(D.transcriptCoverage([{ start: 0, end: 159 }], 169)), ['fromSec', 'toSec', 'durationSec']);
  eq('[douyin-3] 无分段 → null', D.transcriptCoverage([], 169), null);
  eq('[douyin-3] 非数组 → null', D.transcriptCoverage(null, 169), null);
  ok('[douyin-3] 无时长 → 键里没有 durationSec',
    !('durationSec' in D.transcriptCoverage([{ start: 0, end: 159, text: 'x' }])));
  eq('[douyin-3] toSec 夹到 durationSec',
    D.transcriptCoverage([{ start: 0, end: 200, text: 'x' }], 169), { fromSec: 0, toSec: 169, durationSec: 169 });
  eq('[douyin-3] 乱序分段也不 throw（取真实最晚结束）',
    D.transcriptCoverage([{ start: 10, end: 20, text: 'b' }, { start: 0, end: 5, text: 'a' }], 60),
    { fromSec: 0, toSec: 20, durationSec: 60 });
  ok('[douyin-3] 22 段正常稿能算出覆盖（fromSec 0，不进 null 分支）',
    D.transcriptCoverage(normal22, 220).fromSec === 0);

  // douyin-4：覆盖文案（en dash，逐字符）
  eq('[douyin-4] 有全长 → 覆盖 + 全长',
    D.coverageText({ fromSec: 0, toSec: 159, durationSec: 169 }), '覆盖 00:00–02:39 / 全长 02:49');
  eq('[douyin-4] 缺全长 → 只给覆盖段',
    D.coverageText({ fromSec: 0, toSec: 159 }), '覆盖 00:00–02:39');
  eq('[douyin-4] 空 → 空串', D.coverageText(null), '');
  eq('[douyin-4] 非法数值 → 空串（不编造时间）', D.coverageText({ fromSec: NaN, toSec: 5 }), '');

  // douyin-6（verify V3）：单段水印 → 笔记三处同口径（frontmatter / 正文 / 段数 / 完成度）
  const wmInfo = D.normalizeInfo({ aweme_id: '7300000000000000002', desc: '水印样片' });
  const wmTr = { requested: true, ok: true, language: 'zh', segments: [{ start: 0, end: 2, text: '字幕by索兰娅' }] };
  const wmMd = D.buildNote(wmInfo, [], { fetchedAt: '2026-12-13', transcript: wmTr, transcriptSegments: 0 });
  ok('[douyin-6] 水印笔记不得写 transcript: true',
    wmMd.indexOf('transcript: true') < 0 && wmMd.indexOf('transcript: false') >= 0);
  ok('[douyin-6] 水印笔记正文显式写「疑似仅识别到画面水印」', wmMd.indexOf('疑似仅识别到画面水印') >= 0);
  ok('[douyin-6] 水印笔记正文不写 [00:00] 水印分段行', wmMd.indexOf('[00:00] 字幕by索兰娅') < 0);
  eq('[douyin-6] 水印笔记 transcript_segments 为 0', /^transcript_segments: (\d+)$/m.exec(wmMd)[1], '0');
  eq('[douyin-6] 水印笔记 transcriptSegments === 0', D.transcriptSegments(wmMd), 0);
  ok('[douyin-6] 水印笔记 noteCompleteness 判不完整（不得被复用为完整稿）', D.noteCompleteness(wmMd).ok === false);
  eq('[douyin-6] 旧版水印笔记（正文仍有 [00:00] 水印行）也数 0 段',
    D.transcriptSegments('---\ntype: "video"\n---\n\n## 逐字稿\n\n[00:00] 字幕by索兰娅\n'), 0);
  // 反向：非水印单段仍按 1 段处理（不误杀）
  const oneSegMd = D.buildNote(wmInfo, [], {
    fetchedAt: '2026-12-13',
    transcript: { requested: true, ok: true, language: 'zh', segments: [{ start: 0, end: 3, text: '录音转写' }] },
  });
  ok('[douyin-6] 非水印单段仍写 transcript: true', oneSegMd.indexOf('transcript: true') >= 0);
  eq('[douyin-6] 非水印单段段数仍 1', D.transcriptSegments(oneSegMd), 1);
}

console.log('\n[20] 录音时长与完整度：maxSeconds 夹取 / 轮询预算按音频伸缩 / 缺尾判定（长音频）');
{
  // 常量：默认 900（既有行为不变）、显式上限 7200（2 小时）、轮询上限 1800
  eq('[douyin-20] 默认上限放宽到 5 小时', D.RECORD_DEFAULT_MAX_SECONDS, 18000);
  eq('[douyin-20] 显式上限也是 5 小时', D.RECORD_HARD_MAX_SECONDS, 18000);
  eq('[douyin-20] 轮询预算上限 18000（5 小时）', D.RECORD_POLL_BUDGET_MAX_SECONDS, 18000);
  eq('[douyin-20] 缺尾容忍带 10s', D.RECORD_COMPLETE_TOLERANCE_SECONDS, 10);

  // 夹取：显式 → [1, 7200]；省略 → min(时长+5, 900)；无时长 → 60
  eq('[douyin-20] 显式 4500 原样保留（74 分钟播客）', D.clampRecordSeconds(4500, 4439), 4500);
  eq('[douyin-20] 显式超上限夹到 5 小时', D.clampRecordSeconds(999999, 4439), 18000);
  eq('[douyin-20] 显式小数四舍五入', D.clampRecordSeconds(232.6, null), 233);
  eq('[douyin-20] 显式 0 视为未传 → 走时长分支', D.clampRecordSeconds(0, 232), 237);
  eq('[douyin-20] 省略 + 232s 视频 → 237', D.clampRecordSeconds(undefined, 232), 237);
  eq('[douyin-20] 省略 + 4439s 视频 → 按视频时长（不再被 15 分钟截）', D.clampRecordSeconds(undefined, 4439), 4444);
  eq('[douyin-20] 都没有 → 60', D.clampRecordSeconds(null, 0), 60);
  eq('[douyin-20] 负时长不参与判定 → 60', D.clampRecordSeconds(-5, -1), 60);

  // 轮询预算：长音频按 4× 实时给，下限 180，上限 1800；显式 maxWaitSec 只增不减（仍夹 600）
  eq('[douyin-20] 232s 音频 → 292（1× 实时）', D.recordPollBudget(232), 292);
  eq('[douyin-20] 4439s 音频 → 4499（1× 实时）', D.recordPollBudget(4439), 4499);
  eq('[douyin-20] 超长音频夹到 18000', D.recordPollBudget(20000), 18000);
  eq('[douyin-20] 显式 maxWaitSec 更小也不缩（300 > 180）', D.recordPollBudget(100, 300), 300);
  eq('[douyin-20] 显式 maxWaitSec 超 600 夹到 600', D.recordPollBudget(100, 5000), 600);
  eq('[douyin-20] 无音频时长 + 无 waitSec → 180', D.recordPollBudget(null, null), 180);

  // 缺尾判定：只有拿到全长才有结论；差 > 10s 才算缺
  const cov59 = { fromSec: 0, toSec: 92, durationSec: 232 };
  const covFull = { fromSec: 0, toSec: 228, durationSec: 232 };
  eq('[douyin-20] 92s/232s → 缺尾', D.coverageIncomplete(cov59), true);
  eq('[douyin-20] 228s/232s（差 4s）→ 不算缺尾', D.coverageIncomplete(covFull), false);
  eq('[douyin-20] 差正好 10s → 不算缺尾（容忍带边界）',
    D.coverageIncomplete({ fromSec: 0, toSec: 222, durationSec: 232 }), false);
  eq('[douyin-20] 没有全长 → 不猜（false）', D.coverageIncomplete({ fromSec: 0, toSec: 92 }), false);
  eq('[douyin-20] null → false', D.coverageIncomplete(null), false);
  eq('[douyin-20] 缺尾措辞（含覆盖范围与下一步）', D.incompletenessText(cov59),
    '完整性：缺尾 02:20（覆盖 00:00–01:32 / 全长 03:52） · 建议重转写');
  eq('[douyin-20] 完整稿 → 空串（不加噪音行）', D.incompletenessText(covFull), '');
  eq('[douyin-20] 无全长 → 空串', D.incompletenessText({ fromSec: 0, toSec: 92 }), '');
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
