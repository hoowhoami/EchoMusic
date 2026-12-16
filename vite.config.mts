import { defineConfig, normalizePath } from 'vite';
import vue from '@vitejs/plugin-vue';
import electron from 'vite-plugin-electron';
import renderer from 'vite-plugin-electron-renderer';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'path';
import { mkdirSync, writeFileSync } from 'fs';

const analyzeBundle = process.env.ANALYZE_BUNDLE === '1';
const projectRoot = normalizePath(__dirname);

// dev 模式默认会递归监听整个仓库根目录：native 下的 Rust target/vendor、plugins、
// release 等大目录会注册数千个文件监听句柄，把每次冷启动的依赖扫描阻塞几十秒。
// 这里只保留渲染层源码与根目录入口/配置文件的监听，其余目录全部忽略。
const shouldIgnoreWatchPath = (filePath: string) => {
  const normalized = normalizePath(filePath);
  if (normalized.toLowerCase() === projectRoot.toLowerCase()) return false;
  const relative = normalized.toLowerCase().startsWith(`${projectRoot.toLowerCase()}/`)
    ? normalized.slice(projectRoot.length + 1)
    : normalized;
  // 规划资料目录保持忽略（与原有 **/.planning/** 规则一致）
  if (relative.toLowerCase().split('/').includes('.planning')) return true;
  // 根目录文件（入口 html、.env、vite 配置等）继续监听
  if (!relative.includes('/')) return false;
  const topLevelDir = relative.slice(0, relative.indexOf('/'));
  return topLevelDir !== 'src' && topLevelDir !== 'public';
};
const bundleAnalysisPlugin = () => ({
  name: 'echo-bundle-analysis',
  generateBundle(
    _options: unknown,
    bundle: Record<string, { type: string; code?: string; source?: unknown }>,
  ) {
    if (!analyzeBundle) return;

    const assets = Object.entries(bundle)
      .map(([fileName, item]) => {
        const size =
          item.type === 'chunk'
            ? Buffer.byteLength(item.code ?? '', 'utf8')
            : typeof item.source === 'string'
              ? Buffer.byteLength(item.source, 'utf8')
              : item.source instanceof Uint8Array
                ? item.source.byteLength
                : 0;
        return { fileName, type: item.type, size };
      })
      .sort((a, b) => b.size - a.size);

    mkdirSync('release', { recursive: true });
    writeFileSync(
      'release/bundle-report.json',
      JSON.stringify({ generatedAt: new Date().toISOString(), assets }, null, 2),
    );
  },
});

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        taskbarPlayer: resolve(__dirname, 'taskbar-player.html'),
        desktopLyric: resolve(__dirname, 'desktop-lyric.html'),
        pluginWindow: resolve(__dirname, 'plugin-window.html'),
      },
    },
  },
  plugins: [
    vue(),
    tailwindcss(),
    bundleAnalysisPlugin(),
    electron([
      {
        entry: 'src/main/index.ts',
        onstart(options) {
          options.startup(['.', '--no-sandbox', '--no-stdio-init']);
        },
        vite: {
          build: {
            outDir: 'dist-electron/main',
            emptyOutDir: true,
            rollupOptions: {
              output: {
                // Rolldown 代码分割会把 CJS 互操作 helper 提升到入口 chunk，
                // 导致子 chunk 反向引用未导出的 helper（如 __toESM）而启动崩溃。
                // 主进程体积不大，直接禁用分包规避该问题。
                codeSplitting: false,
              },
              external: [
                'electron',
                'font-list',
                'music-metadata',
                'bufferutil',
                'utf-8-validate',
                '../../native/echo-audio-capture',
                '../../native/echo-media-controls',
                '../../native/echo-platform-adaptor',
                '../../native/echo-audio-player',
                '../../native/echo-sqlite-store',
              ],
            },
          },
        },
      },
      {
        entry: 'src/preload/index.ts',
        onstart(options) {
          options.reload();
        },
        vite: {
          build: {
            outDir: 'dist-electron/preload', // 明确预加载脚本输出目录
            emptyOutDir: true,
          },
        },
      },
    ]),
    renderer(),
  ].filter(Boolean),
  server: {
    // dev 模式下 API 请求通过 IPC 直连 main 进程，不再需要 HTTP proxy
    watch: {
      ignored: shouldIgnoreWatchPath,
    },
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src/renderer'),
    },
    extensions: ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.json', '.vue'],
  },
});
