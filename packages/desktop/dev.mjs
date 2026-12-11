import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'vite';
import electronPath from 'electron';

const server = await createServer({ configFile: path.resolve('vite.config.ts') });
await server.listen();
const url = (server.resolvedUrls && server.resolvedUrls.local && server.resolvedUrls.local[0]) || 'http://127.0.0.1:5199/';
server.printUrls();

// 有些环境（比如从 Electron 应用里起的终端）会带 ELECTRON_RUN_AS_NODE=1，
// 那样 electron 会退化成 node 跑主进程，这里必须清掉
const env = { ...process.env, CP_DEV_URL: url };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronPath, ['.'], { stdio: 'inherit', env });
child.on('exit', async (code) => {
  await server.close();
  process.exit(code == null ? 0 : code);
});
