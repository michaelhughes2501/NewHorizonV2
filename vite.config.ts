import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [react(), tailwindcss()],
    define: {
      // Vercel sets VERCEL=1 during its builds. Speed Insights loads its script
      // from /_vercel/..., which only exists on Vercel, so other hosts (e.g.
      // `npm start` serving dist/) skip it instead of logging a script error.
      __VERCEL_DEPLOY__: JSON.stringify(env.VERCEL === '1'),
    },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      port: 5173,
    },
    build: {
      rolldownOptions: {
        output: {
          // Long-lived vendor chunks: they change far less often than app code,
          // so returning visitors keep them cached.
          codeSplitting: {
            groups: [
              { name: 'react', test: /node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/ },
              { name: 'motion', test: /node_modules[\\/](motion|framer-motion|motion-dom|motion-utils)[\\/]/ },
            ],
          },
        },
      },
    },
  };
});
