'use strict';
// 每个内置浏览器宿主窗口都会带着自己的 key 启动；core 用它把多个宿主页区分开。
const { contextBridge } = require('electron');
const arg = process.argv.find(a => a.startsWith('--cp-host-key='));
const key = arg ? arg.slice('--cp-host-key='.length) : '';
try {
  contextBridge.exposeInMainWorld('__cpHostKey', key);
} catch { /* ignore */ }
