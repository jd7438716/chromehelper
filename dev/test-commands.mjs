// dev/test-commands.mjs — 侧栏 `/` 与 `@` 命令面板纯逻辑测试
// 用法: node dev/test-commands.mjs
// 被测代码 = sidepanel.js 里 /* #region command-pure */ … 区域（原样抽出，防「测试实现与线上实现漂移」）
// std: STD-120 | 项目既有约定 — 测试即契约 | vm 沙箱 + 手写 ok/eq + 失败 exit≠0；全部离线
// std: STD-116 | OWASP ASVS 4.0.3 V5 输入校验 | 覆盖单行折叠/截断、笔记上限 10、非数组容错
// std: STD-113 | WAI-ARIA 1.2 listbox | 键盘互斥（面板开 Enter/Tab 只选中，绝不发送）
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const src = await readFile('sidepanel.js', 'utf8');
const BEGIN = '/* #region command-pure */';
const END = '/* #endregion command-pure */';
const a = src.indexOf(BEGIN), b = src.indexOf(END);
if (a < 0 || b < a) { console.error('✗ 找不到 command-pure 区域标记（T1 未实现或被删除）'); process.exit(1); }
if (src.indexOf(BEGIN, a + 1) >= 0) { console.error('✗ command-pure 区域标记重复（只能有一处）'); process.exit(1); }

const region = src.slice(a + BEGIN.length, b);
const sandbox = { console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(region + '\n;globalThis.__CMD__ = CMD_PURE;', sandbox);
const C = sandbox.__CMD__;
if (!C) { console.error('✗ 区域里没有 CMD_PURE'); process.exit(1); }

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const okd = JSON.stringify(got) === JSON.stringify(want);
  if (okd) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)); }
};
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

// ═════════════ [1] slashQuery（AC1.1 / S1）═════════════
console.log('\n[1] slashQuery（首位 / + 光标末尾 + 无空白）');
{
  eq("('/' ,1) → query ''", C.slashQuery('/', 1), { query: '' });
  eq("('/ne',3) → query 'ne'", C.slashQuery('/ne', 3), { query: 'ne' });
  eq("('/ne',1) → null（光标不在末尾）", C.slashQuery('/ne', 1), null);
  eq("('/ne ',4) → null（含空白）", C.slashQuery('/ne ', 4), null);
  eq("('x/y',3) → null（不是首位）", C.slashQuery('x/y', 3), null);
  eq("('',0) → null", C.slashQuery('', 0), null);
}

// ═════════════ [2] filterCommands / filterSkills（AC2.1 / AC2.3）═════════════
console.log('\n[2] filterCommands / filterSkills（4 个内置命令固定序 + 三字段大小写不敏感）');
{
  eq('空查询 → 4 个内置命令，顺序固定', C.filterCommands(C.BUILTINS, '').map((x) => x.id), ['new', 'notes', 'skills', 'settings']);
  ok('内置项描述都非空', C.BUILTINS.every((x) => String(x.description || '').length > 0));
  eq("filterCommands(,'set') → 只剩 settings", C.filterCommands(C.BUILTINS, 'set').map((x) => x.id), ['settings']);

  const skills = [
    { id: 'jd-price-compare', name: '京东比价', description: '比价' },
    { id: 'news-digest', name: '新闻摘要', description: '' },
    { id: 'x', name: '其它', description: 'YouTube 字幕' },
  ];
  eq("filterSkills(,'JD') → id 命中（大小写不敏感）", C.filterSkills(skills, 'JD').map((x) => x.id), ['jd-price-compare']);
  eq("filterSkills(,'比价') → name 命中", C.filterSkills(skills, '比价').map((x) => x.id), ['jd-price-compare']);
  eq("filterSkills(,'youtube') → description 命中", C.filterSkills(skills, 'youtube').map((x) => x.id), ['x']);
  eq("filterSkills(,'zzz') → []", C.filterSkills(skills, 'zzz'), []);
  eq("filterSkills(null,'a') → []（非数组容错）", C.filterSkills(null, 'a'), []);
  const one = C.filterSkills(skills, 'jd')[0];
  ok('skill 项 kind=skill 且 id/name 原样', one && one.kind === 'skill' && one.id === 'jd-price-compare' && one.name === '京东比价', JSON.stringify(one));
}

// ═════════════ [3] atQuery（AC3.5 / S5）═════════════
console.log('\n[3] atQuery（@ 需前导空白/开头；token 无空白；光标在末尾或后接空白）');
{
  eq("('@',1)", C.atQuery('@', 1), { start: 0, query: '' });
  eq("('@抖',2)", C.atQuery('@抖', 2), { start: 0, query: '抖' });
  eq("('看下 @抖 这个',5) → start 3", C.atQuery('看下 @抖 这个', 5), { start: 3, query: '抖' });
  eq("('a@b',3) → null（@ 前非空白）", C.atQuery('a@b', 3), null);
  eq("('@a b',4) → null（query 含空白）", C.atQuery('@a b', 4), null);
  eq("('@a',1) → null（光标后是 a，非边界）", C.atQuery('@a', 1), null);
  eq("('',0) → null", C.atQuery('', 0), null);
}

// ═════════════ [4] filterNotes（AC3.2 / AC3.1 / S6）═════════════
console.log('\n[4] filterNotes（≤10、保持新→旧、title/author/id 过滤、空库）');
{
  const rows = [];
  for (let i = 0; i < 12; i++) {
    rows.push({
      id: 'n-' + i,
      title: i < 3 ? ('抖音收藏 ' + i) : ('其它笔记 ' + i),
      author: (i >= 3 && i < 5) ? '小王' : '小李',
      createdAt: 1000 - i,
    });
  }
  const empty = C.filterNotes(rows, '');
  eq('空查询 → 最多 10 条', empty.length, 10);
  eq('空查询 → 保持输入顺序（新→旧，不重排）', empty.map((x) => x.id), rows.slice(0, 10).map((x) => x.id));
  eq("filterNotes(,'抖音') → 3 条（title 命中）", C.filterNotes(rows, '抖音').length, 3);
  eq("filterNotes(,'小王') → 2 条（author 命中）", C.filterNotes(rows, '小王').length, 2);
  eq("filterNotes(,'n-7') → 1 条（id 命中）", C.filterNotes(rows, 'n-7').map((x) => x.id), ['n-7']);
  eq("filterNotes(null,'x') → []", C.filterNotes(null, 'x'), []);
}

// ═════════════ [5] 文案与清洗（AC2.4 / AC3.3 / S3 / S7 / S8）═════════════
console.log('\n[5] skillInsertText / noteInsertText / oneLine');
{
  eq('skillInsertText 精确文案', C.skillInsertText({ id: 'jd-price-compare' }), '使用 skill jd-price-compare：');
  eq('noteInsertText 精确文案', C.noteInsertText({ id: 'n1', title: '抖音合集' }), '引用笔记 n1（抖音合集）：');
  eq('空标题兜底「无标题」', C.noteInsertText({ id: 'n2' }), '引用笔记 n2（无标题）：');
  eq('去换行 + 折叠空白', C.noteInsertText({ id: 'n3', title: 'a\r\nb   c' }), '引用笔记 n3（a b c）：');

  const longNote = C.noteInsertText({ id: 'n4', title: '标'.repeat(100) });
  const inner = longNote.slice(longNote.indexOf('（') + 1, longNote.lastIndexOf('）：'));
  ok('超长标题截断 ≤81 且以 … 结尾', inner.length <= 81 && inner.endsWith('…'), 'len=' + inner.length);

  const o = C.oneLine('x'.repeat(100), 80);
  ok('oneLine 截断 → 81 字符且以 … 结尾', o.length === 81 && o.endsWith('…'), 'len=' + o.length);
  eq("oneLine(null) → ''", C.oneLine(null, 80), '');
}

// ═════════════ [6] keyAction / isComposingEvent / moveCursor（S9 / S10 / S11）═════════════
console.log('\n[6] keyAction（select/send 互斥）+ isComposingEvent + moveCursor 回环');
{
  eq("面板开 + Enter → select", C.keyAction({ panelOpen: true, count: 3, key: 'Enter', shift: false, isComposing: false }), { action: 'select' });
  eq("面板开 + Tab → select", C.keyAction({ panelOpen: true, count: 3, key: 'Tab', shift: false, isComposing: false }), { action: 'select' });
  eq("面板开 + Shift+Enter → none（不拦截换行）", C.keyAction({ panelOpen: true, count: 3, key: 'Enter', shift: true, isComposing: false }), { action: 'none' });
  eq("面板开 + Escape → close", C.keyAction({ panelOpen: true, count: 3, key: 'Escape', shift: false, isComposing: false }), { action: 'close' });
  eq("面板开 + ArrowDown → move +1", C.keyAction({ panelOpen: true, count: 3, key: 'ArrowDown', shift: false, isComposing: false }), { action: 'move', delta: 1 });
  eq("面板开 + ArrowUp → move -1", C.keyAction({ panelOpen: true, count: 3, key: 'ArrowUp', shift: false, isComposing: false }), { action: 'move', delta: -1 });
  eq("面板关 + Enter → send", C.keyAction({ panelOpen: false, count: 0, key: 'Enter', shift: false, isComposing: false }), { action: 'send' });
  eq("面板关 + Shift+Enter → none", C.keyAction({ panelOpen: false, count: 0, key: 'Enter', shift: true, isComposing: false }), { action: 'none' });
  eq("面板关 + a → none", C.keyAction({ panelOpen: false, count: 0, key: 'a', shift: false, isComposing: false }), { action: 'none' });
  eq("组字优先：面板开 + Enter → none", C.keyAction({ panelOpen: true, count: 3, key: 'Enter', shift: false, isComposing: true }), { action: 'none' });
  eq("组字不发送：面板关 + Enter → none", C.keyAction({ panelOpen: false, count: 0, key: 'Enter', shift: false, isComposing: true }), { action: 'none' });
  eq('count=0 时 Enter 仍是 select（由调用方忽略）', C.keyAction({ panelOpen: true, count: 0, key: 'Enter', shift: false, isComposing: false }), { action: 'select' });

  ok("isComposingEvent({isComposing:true})", C.isComposingEvent({ isComposing: true }) === true);
  ok('isComposingEvent({keyCode:229})', C.isComposingEvent({ keyCode: 229 }) === true);
  ok("isComposingEvent({key:'Process'})", C.isComposingEvent({ key: 'Process' }) === true);
  ok('isComposingEvent({}) → false', C.isComposingEvent({}) === false);

  eq('moveCursor(0,-1,3) → 2', C.moveCursor(0, -1, 3), 2);
  eq('moveCursor(2,1,3) → 0', C.moveCursor(2, 1, 3), 0);
  eq('moveCursor(0,1,3) → 1', C.moveCursor(0, 1, 3), 1);
  eq('moveCursor(0,1,0) → -1', C.moveCursor(0, 1, 0), -1);
}

// ═════════════ [7] 防漂移守卫（静态）═════════════
console.log('\n[7] 防漂移守卫（区域纯净 / 发送顺序 / 三处契约一致）');
{
  const pure = region;
  const dirty = ['document.', 'window.', 'NOTES_STORE', 'activeSkills', 'chrome.'].filter((w) => pure.indexOf(w) >= 0);
  ok('区域无 DOM / 业务全局引用', dirty.length === 0, dirty.join(','));
  ok('sidepanel.js 无 cmdPanel.innerHTML', src.indexOf('cmdPanel.innerHTML') < 0);

  const kd = src.slice(src.indexOf("inputEl.addEventListener('keydown'"));
  const pPanel = kd.indexOf('onComposerKeydown(e)');
  const pSend = kd.indexOf('send()');
  ok('onComposerKeydown 在 send() 之前', pPanel >= 0 && pSend > pPanel, 'panel=' + pPanel + ' send=' + pSend);
  ok('既有发送分支保留', kd.indexOf("e.key === 'Enter' && !e.shiftKey && !e.isComposing") >= 0);

  const html = await readFile('sidepanel.html', 'utf8');
  const css = await readFile('sidepanel.css', 'utf8');
  ok('html 有 #cmdPanel', html.indexOf('id="cmdPanel"') >= 0);
  ok('html 容器 role=listbox', html.indexOf('role="listbox"') >= 0);
  ok('css 有 .cmd-panel', css.indexOf('.cmd-panel') >= 0);
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
