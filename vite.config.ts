import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  // A prefixed Vercel-Neon integration injects V2_VITE_NEON_AUTH_URL instead of
  // the plain name the client reads; bridge it at build time.
  const neonAuthUrl = env.VITE_NEON_AUTH_URL || env.V2_VITE_NEON_AUTH_URL || '';
  return {
    plugins: [react(), tailwindcss()],
    define: {
      // Vercel sets VERCEL=1 during its builds. Speed Insights loads its script
      // from /_vercel/..., which only exists on Vercel, so other hosts (e.g.
      // `npm start` serving dist/) skip it instead of logging a script error.
      __VERCEL_DEPLOY__: JSON.stringify(env.VERCEL === '1'),
      ...(neonAuthUrl ? { 'import.meta.env.VITE_NEON_AUTH_URL': JSON.stringify(neonAuthUrl) } : {}),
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
