import readline from 'node:readline';
import type { RpcRequest, RpcResponse } from '@cp/shared';
import { EV } from '@cp/shared';
import { CoreError, asCoreError } from '../errors';
import { info } from '../log';
import * as service from '../service';
import { handleHostResult } from '../hostBridge';

type Handler = (params: any) => Promise<any>;

const handlers: Record<string, Handler> = {
  'app.info': () => service.getInfo(),
  'app.states': () => service.getStates(),
  'app.shutdown': async () => {
    setTimeout(() => process.exit(0), 120);
    return true;
  },
  'catalog.list': (p) => service.listCatalog(p && p.platform, p || {}),
  'catalog.cached': async (p) => service.getCachedCatalog(p && p.platform),
  'catalog.syncProgress': (p) => service.syncProgress((p && p.platform) || 'chaoxing', p || {}),
  'catalog.chapters': (p) => service.listChapters((p && p.platform) || 'chaoxing', p || {}),
  'app.checkUpdate': () => service.checkUpdate(),
  'session.login': (p) => service.login(p && p.platform, p || {}),
  'session.cancelLogin': async (p) => service.cancelLogin(p && p.platform),
  'session.close': (p) => service.closePlatform(p && p.platform),
  'session.openVisible': (p) => service.openVisible((p && p.platform) || 'chaoxing', p && p.url),
  'session.logout': (p) => service.logout(p && p.platform, p && p.account),
  'session.switchAccount': (p) => service.switchAccount(p && p.platform, p && p.account),
  'session.clearCache': (p) => service.clearCache(p && p.platform),
  'task.start': (p) => service.startTask(p),
  'task.stop': (p) => service.stopTask((p && p.platform) || 'chaoxing'),
  'task.pause': (p) => service.pauseTask((p && p.platform) || 'chaoxing'),
  'task.resume': (p) => service.resumeTask((p && p.platform) || 'chaoxing'),
  'task.jump': (p) => service.jumpTask((p && p.platform) || 'chaoxing', p && p.courseId, p && p.key),
  'task.retrySkipped': (p) => service.retryManualSkipped((p && p.platform) || 'chaoxing'),
  'task.state': async (p) => service.getTaskState(p && p.platform),
  'task.estimate': (p) => service.estimateTask(p),
};

let seq = 0;

function write(msg: unknown): void {
  try {
    process.stdout.write(JSON.stringify(msg) + '\n');
  } catch { /* 管道断了 */ }
}

async function dispatch(req: RpcRequest): Promise<void> {
  const handler = handlers[req.method];
  if (!handler) {
    write({ id: req.id, ok: false, error: '未知方法: ' + req.method, code: 'NOT_FOUND' } as RpcResponse);
    return;
  }
  try {
    const result = await handler(req.params || {});
    const res: RpcResponse = { id: req.id, ok: true, result };
    write(res);
  } catch (e) {
    const err = asCoreError(e);
    const res: RpcResponse = { id: req.id, ok: false, error: err.message, code: err.code };
    write(res);
    if (err.code === 'INTERNAL') info('rpc', '处理 ' + req.method + ' 出错: ' + err.message);
  }
}

export function startRpc(): void {
  service.onEvent((event, data) => write({ type: 'event', event, data }));
  info('rpc', 'core 已就绪，等待指令 (pid ' + process.pid + ')');

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: 1000 });
  rl.on('line', (line: string) => {
    const text = line.trim();
    if (!text) return;
    let req: RpcRequest;
    try {
      req = JSON.parse(text);
    } catch {
      write({ id: seq++, ok: false, error: '不是合法的 JSON', code: 'INTERNAL' });
      return;
    }
    // 主进程对宿主请求的回执走同一条 stdin；它不是 RPC，直接交给 hostBridge。
    if (handleHostResult(req)) return;
    if (!req || typeof (req as any).method !== 'string') return;
    if (typeof req.id !== 'number') req.id = seq++;
    void dispatch(req);
  });
  rl.on('close', () => {
    void service.shutdown().finally(() => process.exit(0));
  });
}

export { EV };
