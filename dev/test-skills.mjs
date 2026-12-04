// dev/test-skills.mjs — Skill 解析与索引的冒烟测试
// 用法: node dev/test-skills.mjs
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// lib/skills.js 是 classic script（挂到 globalThis），用 vm 加载
const vm = await import('node:vm');
const code = await readFile('lib/skills.js', 'utf8');
const sandbox = { console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const SKILLS = sandbox.SKILLS;

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)); }
};
const ok = (name, cond) => (cond ? (pass++, console.log('  ✓ ' + name)) : (fail++, console.log('  ✗ ' + name)));

console.log('\n[1] frontmatter 解析');
{
  const raw = '---\nname: 测试技能\ndescription: 一句话\nwhen: 什么时候用\nrequires: [browser_snapshot, web_search]\n---\n# 步骤\n1. 做事\n';
  const s = SKILLS.parseSkill(raw, { source: 'custom' });
  eq('name', s.name, '测试技能');
  eq('description', s.description, '一句话');
  eq('when', s.when, '什么时候用');
  eq('requires', s.requires, ['browser_snapshot', 'web_search']);
  ok('body 不含 frontmatter', !s.body.includes('---') && s.body.startsWith('# 步骤'));
  eq('source', s.source, 'custom');
  ok('有稳定 id', typeof s.id === 'string' && s.id.length > 0);
}

console.log('\n[2] 容错');
{
  ok('没有 frontmatter 但有一级标题', (SKILLS.parseSkill('# 纯标题技能\n正文', {}) || {}).name === '纯标题技能');
  ok('完全没名字 → 返回 null', SKILLS.parseSkill('随便一段文字，没有标题', {}) === null);
  ok('空输入 → null', SKILLS.parseSkill('', {}) === null);
  const s = SKILLS.parseSkill('---\nname: 无描述\n---\n第一行正文\n', {});
  ok('缺 description 时回退到首个非空正文行', s.description === '第一行正文');
  ok('requires 缺省为空数组', Array.isArray(s.requires) && s.requires.length === 0);
}

console.log('\n[3] 合并语义（自定义覆盖内置 / 停用过滤）');
{
  const builtin = [{ id: 'a', name: '内置A', description: '', when: '', requires: [], body: '' }, { id: 'b', name: '内置B', description: '', when: '', requires: [], body: '' }];
  const custom = [{ id: 'b', name: '我的B', description: '', when: '', requires: [], body: '' }, { id: 'c', name: '自定义C', description: '', when: '', requires: [], body: '' }];
  const merged = SKILLS.merge(builtin, custom, ['a']);
  eq('合并后 id 集合', merged.map((s) => s.id).sort(), ['b', 'c']);
  eq('同名时自定义优先', merged.find((s) => s.id === 'b').name, '我的B');
  eq('全部停用', SKILLS.merge(builtin, custom, ['a', 'b', 'c']), []);
}

console.log('\n[4] 索引提示词');
{
  const list = [{ id: 'x', name: 'X技能', description: '做X', when: '用户要X', requires: [], body: 'BODY-SHOULD-NOT-APPEAR' }];
  const p = SKILLS.indexPrompt(list);
  ok('包含 id 与名字', p.includes('x') && p.includes('X技能'));
  ok('包含适用条件', p.includes('用户要X'));
  ok('正文不进入提示词（渐进式披露）', !p.includes('BODY-SHOULD-NOT-APPEAR'));
  ok('空列表返回空串', SKILLS.indexPrompt([]) === '');
  ok('大量 skill 会被截断', SKILLS.indexPrompt(new Array(100).fill(list[0]), 40).split('\n- ').length <= 41);
}

console.log('\n[5] 内置 skill 文件是否都能解析');
{
  const idx = JSON.parse(await readFile('skills/index.json', 'utf8'));
  ok('index.json 是数组且非空', Array.isArray(idx) && idx.length > 0);
  for (const f of idx) {
    const raw = await readFile(path.join('skills', f), 'utf8');
    const s = SKILLS.parseSkill(raw, { source: 'builtin' });
    ok(`${f} 解析成功且有 name/description/body`,
      !!s && !!s.name && !!s.description && s.body.length > 40);
    if (s) console.log(`      → ${s.id} / ${s.name} / requires=[${s.requires.join(',')}]`);
  }
  const files = (await readdir('skills')).filter((f) => f.endsWith('.md'));
  eq('index.json 覆盖了所有 .md 文件', files.sort(), [...idx].sort());
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
