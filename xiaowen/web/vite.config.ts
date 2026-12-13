import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

export default defineConfig(({ mode }) => {
  const fileEnv = loadEnv(mode, REPO_ROOT, '')
  const env = { ...fileEnv, ...process.env }

  const webPort = Number(env.XIAOWEN_WEB_PORT || 5173) || 5173
  const apiHost = env.XIAOWEN_HOST || '127.0.0.1'
  const apiPort = env.XIAOWEN_PORT || '8768'
  const apiProxyTarget = env.XIAOWEN_API_PROXY_TARGET || `http://${apiHost}:${apiPort}`

  return {
    plugins: [react()],
    base: './',
    build: {
      outDir: 'dist',
      sourcemap: false,
      emptyOutDir: true,
    },
    server: {
      port: webPort,
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true,
        },
      },
    },
  }
})
