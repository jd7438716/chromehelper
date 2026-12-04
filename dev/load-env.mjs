// dev/load-env.mjs — 读仓库根目录的 .env（不打印值，避免把密钥刷到日志里）
// .env 已被 .gitignore 忽略，只用于本地跑测试脚本。
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export function loadEnv(file = '.env') {
  const p = path.isAbsolute(file) ? file : path.join(process.cwd(), file);
  if (!existsSync(p)) return { found: false, keys: [] };
  let text = '';
  try { text = readFileSync(p, 'utf8'); } catch { return { found: false, keys: [] }; }

  const keys = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    v = v.trim();
    if (!v || /^sk-\.\.\.$|^你的|^在这里/.test(v)) continue;  // 占位符不算
    if (!process.env[m[1]]) process.env[m[1]] = v;
    keys.push(m[1]);
  }
  return { found: true, keys };
}

/** 取必需的变量；缺失时打印用法并退出 */
export function requireEnv(name, hint) {
  const v = process.env[name];
  if (v) return v;
  console.error(`\n✗ 缺少 ${name}`);
  console.error('  在仓库根目录的 .env 里写一行：' + name + '=你的key');
  console.error('  或临时设置环境变量后运行。' + (hint ? '\n  ' + hint : '') + '\n');
  process.exit(1);
}
