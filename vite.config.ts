import { defineConfig, searchForWorkspaceRoot, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { readFileSync, existsSync } from 'fs'
import { resolve } from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
// eslint-disable-next-line @typescript-eslint/no-require-imports
const monacoEditorPlugin = require('vite-plugin-monaco-editor').default as (opts: object) => Plugin

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'))

const pkgRoot = resolve('node_modules/@nojaja/sqlite-vec1-embeddinggemma2-wasm')
const wasmPath = existsSync(resolve(pkgRoot, 'dist/sqlite3.wasm'))
  ? 'node_modules/@nojaja/sqlite-vec1-embeddinggemma2-wasm/dist/sqlite3.wasm'
  : 'node_modules/@nojaja/sqlite-vec1-embeddinggemma2-wasm/dist/sqlite3.wasm'

/**
 * Dev サーバーで SQLite WASM および推論 Worker / マニフェストファイルを提供する
 */
const serveEmbeddingWasmAssets = (): Plugin => ({
  name: 'serve-embedding-wasm-assets',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const setSecurityHeaders = () => {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
        res.setHeader('Access-Control-Allow-Origin', '*')
      }

      const cleanUrl = req.url ? req.url.split('?')[0] : ''
      if (cleanUrl === '/sqlite3.wasm' || cleanUrl?.endsWith('/sqlite3.wasm')) {
        const fullWasmPath = resolve(wasmPath)
        setSecurityHeaders()
        res.setHeader('Content-Type', 'application/wasm')
        res.end(readFileSync(fullWasmPath))
        return
      }

      // /dist/ (workers, vendor, ort, image 等), /manifests/ へのアクセスを配信
      let normalizedUrl = cleanUrl
      if (normalizedUrl.startsWith('/dist/dist/')) {
        normalizedUrl = normalizedUrl.replace('/dist/dist/', '/dist/')
      }
      if (normalizedUrl.startsWith('/dist/') || normalizedUrl.startsWith('/manifests/')) {
        const relativePath = normalizedUrl.replace(/^\//, '')
        const localCandidate = resolve(relativePath)
        const pkgCandidate = resolve(pkgRoot, relativePath)
        const candidatePath = existsSync(localCandidate) ? localCandidate : pkgCandidate
        if (existsSync(candidatePath)) {
          setSecurityHeaders()
          if (cleanUrl.endsWith('.mjs') || cleanUrl.endsWith('.js')) {
            res.setHeader('Content-Type', 'application/javascript')
          } else if (cleanUrl.endsWith('.json')) {
            res.setHeader('Content-Type', 'application/json')
          } else if (cleanUrl.endsWith('.wasm')) {
            res.setHeader('Content-Type', 'application/wasm')
          }
          res.end(readFileSync(candidatePath))
          return
        }
      }
      next()
    })
  }
})

/**
 * ブラウザ環境では使用されない Node.js fs モジュールを空モックに置換する
 */
const fsMock = (): Plugin => ({
  name: 'fs-mock',
  enforce: 'pre',
  resolveId(id) {
    if (id === 'fs') return '\0fs-mock'
    return null
  },
  load(id) {
    if (id === '\0fs-mock') {
      return 'export default {}; export const readFileSync = () => null; export const existsSync = () => false;'
    }
    return null
  }
})

export default defineConfig(async ({ command }) => {
  const { viteStaticCopy } = await import('vite-plugin-static-copy')

  return {
    base: command === 'serve' ? '/' : '/SQLite-WebClient/',
    plugins: [
      vue(),
      nodePolyfills({
        include: ['buffer', 'path'],
        globals: { Buffer: true }
      }),
      fsMock(),
      monacoEditorPlugin({
        languageWorkers: ['editorWorkerService']
      }),
      serveEmbeddingWasmAssets(),
      viteStaticCopy({
        targets: [
          {
            src: wasmPath,
            dest: './'
          },
          {
            src: 'node_modules/@nojaja/sqlite-vec1-embeddinggemma2-wasm/dist/workers/*',
            dest: './dist/workers'
          },
          {
            src: 'node_modules/@nojaja/sqlite-vec1-embeddinggemma2-wasm/dist/vendor/*',
            dest: './dist/vendor'
          },
          {
            src: 'node_modules/@nojaja/sqlite-vec1-embeddinggemma2-wasm/dist/image/*',
            dest: './dist/image'
          },
          {
            src: 'node_modules/@nojaja/sqlite-vec1-embeddinggemma2-wasm/dist/ort/*',
            dest: './dist/ort'
          },
          {
            src: 'node_modules/@nojaja/sqlite-vec1-embeddinggemma2-wasm/manifests/*',
            dest: './manifests'
          },
          {
            src: 'manifests/*',
            dest: './manifests'
          },
          { src: 'src/pwa/manifest.webmanifest', dest: './' },
          { src: 'src/pwa/service-worker.js', dest: './' },
          { src: 'src/assets/pwa/icon-192.png', dest: './' },
          { src: 'src/assets/pwa/icon-512.png', dest: './' },
          { src: 'src/assets/pwa/apple-touch-icon.png', dest: './' },
          { src: 'src/assets/pwa/favicon.ico', dest: './' }
        ]
      })
    ],
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version)
    },
    resolve: {
      alias: {
        'vue$': 'vue/dist/vue.esm-bundler.js',
        'source-map-support': resolve('src/js/shims/sourceMapSupport.ts'),
        'vite-plugin-node-polyfills/shims': resolve('node_modules/vite-plugin-node-polyfills/shims')
      }
    },
    server: {
      port: 9000,
      open: false,
      fs: {
        allow: [
          searchForWorkspaceRoot(process.cwd())
        ]
      },
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp'
      }
    },
    preview: {
      port: 9000,
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp'
      }
    },
    build: {
      outDir: 'dist',
      sourcemap: true,
      target: 'es2020',
      chunkSizeWarningLimit: 2000,
      rollupOptions: {
        output: {
          manualChunks: {
            'monaco-editor': ['monaco-editor']
          }
        }
      }
    },
    optimizeDeps: {
      exclude: ['@nojaja/sqlite-vec1-embeddinggemma2-wasm']
    }
  }
})