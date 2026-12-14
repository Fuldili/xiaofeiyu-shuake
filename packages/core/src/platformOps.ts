/** 同平台同账号的浏览器操作排队，避免共享宿主页面被并发导航/关闭。 */
const chains = new Map<string, Promise<void>>();
const epochs = new Map<string, number>();

export function opKey(platform: string, account = 'default'): string {
  return platform + '::' + (account || 'default');
}

export function enqueueOp<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) || Promise.resolve();
  const run = prev.then(task, task);
  chains.set(key, run.then(() => undefined, () => undefined));
  return run;
}

export function queueIdle(key: string): Promise<void> {
  return chains.get(key) || Promise.resolve();
}

/** 让正在跑的长任务（如后台进度同步）在下一次循环检查时主动退出。 */
export function bumpEpoch(key: string): number {
  const n = (epochs.get(key) || 0) + 1;
  epochs.set(key, n);
  return n;
}

export function epochOf(key: string): number {
  return epochs.get(key) || 0;
}

