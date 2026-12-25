import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/react/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  external: ['midi-file', 'react', 'react-dom', 'react/jsx-runtime', 'konva', 'react-konva', '@tanstack/react-hotkeys'],
  // React 入口保留 RSC 客户端指令（rolldown 打包会丢弃模块级 'use client'）
  banner: ({ fileName }) =>
    /^react\/index\.(mjs|cjs)$/.test(fileName) ? { js: "'use client';" } : undefined,
});
