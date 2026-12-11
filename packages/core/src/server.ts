/**
 * core 进程入口。
 * Electron 主进程用 ELECTRON_RUN_AS_NODE=1 拉起它；也可以直接 node dist/server.js 跑。
 * 通信协议：stdin/stdout 上的 NDJSON（一行一条 JSON）。
 */
import { ensureDirs } from './paths';
import { startRpc } from './rpc/server';
import { info } from './log';

process.on('unhandledRejection', (e) => {
  info('core', 'unhandledRejection: ' + (e instanceof Error ? e.message : String(e)));
});
process.on('uncaughtException', (e) => {
  info('core', 'uncaughtException: ' + (e instanceof Error ? e.message : String(e)));
});

ensureDirs();
startRpc();
