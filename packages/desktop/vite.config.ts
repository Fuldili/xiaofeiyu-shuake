import { defineConfig } from 'vite';

export default defineConfig({
  root: 'renderer',
  base: './',
  // 不用 @vitejs/plugin-react：vite 自带的 esbuild 就能编译 JSX，少一个版本地狱
  esbuild: { jsx: 'automatic' },
  server: { port: 5199, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true, target: 'chrome120' },
});
