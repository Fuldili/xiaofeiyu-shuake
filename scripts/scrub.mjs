#!/usr/bin/env node
/**
 * 提交前扫描：仓库里不能出现任何账号相关的东西。
 *
 *   node scripts/scrub.mjs          # 扫描并报告
 *   node scripts/scrub.mjs --list   # 连命中的行一起打出来
 *
 * 退出码 1 表示有命中，CI / pre-commit 可以直接用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'release', '.pnpm-store', 'scratch', 'runtime', 'out', 'logs']);

const RULES = [
  { id: 'har-capture', test: (p) => /\.(har|harlog)$/i.test(p) || /www\.yuketang\.cn\.har/i.test(p), msg: '抓包文件' },
  { id: 'profile-dir', test: (p) => /(^|[\\/])(profile|profiles)([\\/]|$)/.test(p), msg: '浏览器用户目录（含 cookie）' },
  { id: 'state-json', test: (p) => /(^|[\\/])(state|blast-state|skip|tree|courses)\.json$/i.test(p), msg: '运行状态/课表快照' },

  { id: 'cpi', re: /\bcpi[\s="':]+\d{7,}/i, msg: 'cpi（personid）' },
  { id: 'classroom-id', re: /\bclassroom_?id[\s="':]+\d{6,}/i, msg: '课堂 id' },
  { id: 'courseid', re: /\bcourseid[\s="'=&:]+\d{8,}/i, msg: 'courseid' },
  { id: 'heartbeat-cc', re: /"cc"\s*:\s*"[0-9A-F]{32}"/, msg: '雨课堂心跳校验串 cc' },
  { id: 'enc-token', re: /enc_[0-9a-f]{24,}/i, msg: '学习通 enc 签名' },
  { id: 'cookie', re: /(^|[^a-z])cookie\s*[:=]\s*['"][^'"]{20,}/i, msg: '硬编码 Cookie' },
  { id: 'sessdata', re: /SESSDATA|JSESSIONID|_uid=|fid=\d{3,}.*ktoken/i, msg: '会话凭据字段' },
  { id: 'jwt', re: /\btoken["'\s:=]+eyJ[A-Za-z0-9_-]{10,}/i, msg: 'JWT token' },
  { id: 'phone', re: /(^|[^\d])1[3-9]\d{9}([^\d]|$)/, msg: '手机号' },
  { id: 'abs-user-path', re: /[A-Z]:\\\\Users\\\\[A-Za-z0-9._-]+/i, msg: '本机绝对路径' },
];

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (st.isFile() && st.size < 2 * 1024 * 1024) out.push(full);
  }
  return out;
}

const showLines = process.argv.includes('--list');
const files = walk(ROOT);
const hits = [];

for (const file of files) {
  const rel = path.relative(ROOT, file);
  for (const rule of RULES) {
    if (rule.test) {
      if (rule.test(rel)) hits.push({ file: rel, line: 0, rule: rule.id, msg: rule.msg, text: '(文件名)' });
      continue;
    }
    let content;
    try { content = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (content.includes('\u0000')) continue;
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (rule.re.test(lines[i])) {
        hits.push({ file: rel, line: i + 1, rule: rule.id, msg: rule.msg, text: lines[i].trim().slice(0, 140) });
      }
    }
  }
}

// 脚本自己定义了这些正则，跳过自身
const filtered = hits.filter(h => h.file !== path.join('scripts', 'scrub.mjs'));

if (!filtered.length) {
  console.log('干净：扫描 ' + files.length + ' 个文件，没有命中。');
  process.exit(0);
}

console.error('发现 ' + filtered.length + ' 处疑似敏感内容：\n');
for (const h of filtered) {
  console.error('  [' + h.rule + '] ' + h.file + (h.line ? ':' + h.line : '') + '  ' + h.msg);
  if (showLines) console.error('      ' + h.text);
}
console.error('\n处理完再提交。');
process.exit(1);
