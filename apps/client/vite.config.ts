import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const clientHost = process.env.DELA_CLIENT_HOST ?? '127.0.0.1';
const apiProxyTarget = process.env.DELA_API_PROXY_TARGET ?? 'http://127.0.0.1:4000';
const wsProxyTarget = apiProxyTarget.replace(/^http/i, 'ws');

const apiAndWsProxy = {
  '/api': {
    target: apiProxyTarget,
    changeOrigin: true,
  },
  '/ws': {
    target: wsProxyTarget,
    ws: true,
    changeOrigin: true,
  },
};

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: clientHost,
    port: 5173,
    strictPort: true,
    proxy: apiAndWsProxy,
  },
  preview: {
    host: clientHost,
    port: 4173,
    strictPort: true,
    proxy: apiAndWsProxy,
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
