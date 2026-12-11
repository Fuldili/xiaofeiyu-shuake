import fs from 'node:fs';
import path from 'node:path';
import type { LogLine } from '@cp/shared';
import { LOGS, ensureDirs } from './paths';

type Sink = (line: LogLine) => void;

let sink: Sink | null = null;
let fileStream: fs.WriteStream | null = null;
let quiet = false;

export function setLogSink(fn: Sink | null): void {
  sink = fn;
}

export function setQuiet(v: boolean): void {
  quiet = v;
}

/** 单个日志文件上限 8MB，超了就往后错一个 .1 / .2，另加 7 天清理 */
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const KEEP_DAYS = 7;

function rotateIfNeeded(file: string): void {
  try {
    const st = fs.statSync(file);
    if (st.size < MAX_LOG_BYTES) return;
    for (let i = 2; i >= 1; i--) {
      const from = file + (i === 1 ? '' : '.' + (i - 1));
      const to = file + '.' + i;
      if (fs.existsSync(from)) fs.renameSync(from, to);
    }
  } catch { /* 文件不存在或改名失败都忽略 */ }
}

function pruneOld(): void {
  try {
    const cut = Date.now() - KEEP_DAYS * 24 * 3600 * 1000;
    for (const f of fs.readdirSync(LOGS)) {
      const p = path.join(LOGS, f);
      try { if (fs.statSync(p).mtimeMs < cut) fs.rmSync(p, { force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

let pruned = false;

function stream(): fs.WriteStream | null {
  if (fileStream) return fileStream;
  try {
    ensureDirs();
    if (!pruned) { pruned = true; pruneOld(); }
    const name = new Date().toISOString().slice(0, 10) + '.log';
    const file = path.join(LOGS, name);
    rotateIfNeeded(file);
    fileStream = fs.createWriteStream(file, { flags: 'a' });
  } catch {
    fileStream = null;
  }
  return fileStream;
}

export function log(level: LogLine['level'], scope: string, msg: string): void {
  const line: LogLine = { at: new Date().toISOString(), level, scope, msg };
  if (!quiet) {
    process.stderr.write('[' + line.at.slice(11, 19) + '] ' + level.padEnd(5) + ' ' + scope + '  ' + msg + '\n');
  }
  try {
    stream()?.write(JSON.stringify(line) + '\n');
  } catch {
    /* 日志写不进去不影响主流程 */
  }
  sink?.(line);
}

export const debug = (scope: string, msg: string) => log('debug', scope, msg);
export const info = (scope: string, msg: string) => log('info', scope, msg);
export const warn = (scope: string, msg: string) => log('warn', scope, msg);
export const error = (scope: string, msg: string) => log('error', scope, msg);
