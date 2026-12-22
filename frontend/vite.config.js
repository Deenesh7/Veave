import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// In development Vite serves its pre-bundled dependencies (node_modules/.vite/deps) with "cache forever" headers, keyed by a version
// tag that stays the same whenever the same packages are bundled. After the cache is rebuilt the browser can then keep old copies
// that import chunks which no longer exist, and the app stays a blank screen. This makes the browser check those files with the
// server on each load instead (an unchanged file is a quick 304), so a stale copy is never used.
const revalidateOptimizedDeps = () => ({
  name: 'revalidate-optimized-deps',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url && req.url.includes('/node_modules/.vite/')) {
        const setHeader = res.setHeader.bind(res);
        res.setHeader = (name, value) =>
          setHeader(name, String(name).toLowerCase() === 'cache-control' ? 'no-cache' : value);
      }
      next();
    });
  }
});

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  return {
  plugins: [react(), revalidateOptimizedDeps()],
  // Rebuild the pre-bundled dependencies on every dev server start, so a half-written cache on disk is never reused.
  optimizeDeps: {
    force: true
  },
  build: {
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        // Stable vendor chunks: cached across deploys and loaded in parallel instead of one 1.7 MB bundle.
        manualChunks: {
          react: ['react', 'react-dom', 'react-router-dom'],
          motion: ['framer-motion', 'gsap']
        }
      }
    }
  },
  server: {
    port: 5173,
    cors: true,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'X-Requested-With, content-type, Authorization',
    },
    proxy: {
      '/api': {
        target: env.VITE_DEV_PROXY_TARGET,
        changeOrigin: true,
        secure: false,
      },
    },
  },
  };
});
