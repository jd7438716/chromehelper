// dev/build.mjs — 把运行时文件复制到 dist/，供「加载已解压的扩展程序」使用
// 只打包扩展真正需要的文件，避免把 dev/、.research/、node_modules 之类带进去。
import { cp, mkdir, rm, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const dist = path.join(root, 'dist');

const COPY = ['manifest.json', 'background.js', 'sidepanel.html', 'sidepanel.css', 'sidepanel.js', 'lib', 'skills', 'icons', 'offscreen.html', 'offscreen.js'];

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

for (const name of COPY) {
  await cp(path.join(root, name), path.join(dist, name), { recursive: true });
}

// 校验 manifest 引用的文件都在（漏一个就是装不上的扩展）
const manifest = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dist, 'manifest.json'), 'utf8'));
const iconPaths = [
  ...Object.values(manifest.icons || {}),
  ...Object.values((manifest.action && manifest.action.default_icon) || {}),
];
const referenced = [
  manifest.background?.service_worker,
  manifest.side_panel?.default_path,
  // 标签页录音的 offscreen 文档（manifest 不声明它，但 sidepanel 用 createDocument 打开）
  'offscreen.html',
  ...iconPaths,
].filter(Boolean);

let ok = true;
for (const rel of referenced) {
  try {
    await stat(path.join(dist, rel));
  } catch {
    console.error('✗ manifest 引用的文件不存在:', rel);
    ok = false;
  }
}

const files = await readdir(dist, { recursive: true });
console.log(`✓ 构建完成 → dist/  (${files.length} 个条目)`);
for (const f of files.sort()) console.log('   ' + f);
if (!ok) process.exit(1);
