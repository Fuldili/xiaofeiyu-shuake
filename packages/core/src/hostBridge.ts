/** core → 桌面主进程的宿主请求（清理某个 partition 的 Cookie / 缓存等）。 */
import { info } from './log';

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<number, Pending>();
let seq = 0;

export function handleHostResult(msg: any): boolean {
  if (!msg || msg.type !== 'hostResult') return false;
  const p = pending.get(Number(msg.requestId));
  if (!p) return true;
  pending.delete(Number(msg.requestId));
  clearTimeout(p.timer);
  if (msg.ok) p.resolve(msg.result);
  else p.reject(new Error(String(msg.error || '宿主操作失败')));
  return true;
}

export function callHost(action: string, payload: Record<string, unknown> = {}, timeoutMs = 10000): Promise<any> {
  const requestId = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('主进程未响应宿主操作: ' + action));
    }, timeoutMs);
    pending.set(requestId, { resolve, reject, timer });
    try {
      process.stdout.write(JSON.stringify({ type: 'host', requestId, action, ...payload }) + '\n');
    } catch (e) {
      clearTimeout(timer);
      pending.delete(requestId);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

export function logHostFailure(action: string, e: unknown): void {
  info('host', action + ' 失败: ' + (e instanceof Error ? e.message : String(e)));
}
