import fs from 'node:fs'
import path from 'node:path'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { viteStaticCopy } from 'vite-plugin-static-copy'

/**
 * 缺失的 wasm 绝不能回落到 index.html:libmedia 用 compileStreaming 加载 wasm,
 * 收到 HTML 会抛 `expected magic word 00 61 73 6d, found 3c 21 64 6f` 并卡住起播。
 * 这里仅对确实不存在的 `*.wasm` 返回 404,正常文件仍交给 Vite/静态服务。
 */
function wasmNoSpaFallback() {
  const guard = (req: { url?: string }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (s: string) => void }, next: () => void) => {
    const url = (req.url ?? '').split('?')[0]
    if (!/\/wasm\/.*\.wasm$/.test(url)) return next()
    const rel = decodeURIComponent(url.slice(url.indexOf('/wasm/') + 1))
    const file = path.resolve(process.cwd(), 'public', rel)
    if (!file.startsWith(path.resolve(process.cwd(), 'public')) || !fs.existsSync(file)) {
      res.statusCode = 404
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end('wasm not found')
      return
    }
    next()
  }
  return {
    name: 'wasm-no-spa-fallback',
    configureServer(server: { middlewares: { use: (fn: typeof guard) => void } }) {
      server.middlewares.use(guard)
    },
    configurePreviewServer(server: { middlewares: { use: (fn: typeof guard) => void } }) {
      server.middlewares.use(guard)
    },
  }
}

export default defineConfig(({ mode }) => {
  // VITE_BASE 按 mode 读取:默认 /stream/,anime 等独立部署用 .env.[mode] 覆盖(如 VITE_BASE=/)
  const env = loadEnv(mode, process.cwd(), '')
  return {
  base: env.VITE_BASE ?? '/stream/',
  plugins: [
    react(),
    wasmNoSpaFallback(),
    // libmedia avplayer 的 webpack 分块(163.avplayer.js 等)在运行时按
    // import.meta.url 相对路径加载,rollup 不会打包它们,必须原样拷进产物,
    // 且要与打包后的 avplayer js 同目录(默认 dist/assets/)。
    // dev 模式下配合 optimizeDeps.exclude 从源路径加载,无需拷贝。
    viteStaticCopy({
      targets: [
        { src: 'node_modules/@libmedia/avplayer/dist/esm/[0-9]*.avplayer.js', dest: 'assets' },
      ],
    }),
  ],
  // jassub 内部用 new Worker(new URL(...)) 的 ESM worker,rollup 打包它需要 es 格式
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@libmedia/avplayer'] },
  server: {
    port: 5173,
    // 轮询监听:Windows 下 chokidar 偶尔收不到文件变更导致 dev 内存里还是旧模块
    watch: { usePolling: true, interval: 300 },
    // 与生产 nginx 一致:COOP/COEP 解锁 SharedArrayBuffer,本地也能跑 wasm 多线程软解
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
  build: { target: 'es2022' },
  }
})
