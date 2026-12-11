import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { injectSpeedInsights } from '@vercel/speed-insights';
import App from './App.tsx';
import './index.css';

// In dev the SDK loads a debug script from va.vercel-scripts.com, which the
// server's CSP blocks; production builds load it same-origin from /_vercel,
// which only exists when the build was made and served by Vercel.
if (import.meta.env.PROD && __VERCEL_DEPLOY__) injectSpeedInsights();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* One sign-up path: /register. src/NeonSignup.jsx (Neon Auth) is kept but not
        mounted until Neon Auth replaces the Express login, so its accounts can sign in. */}
    <App />
  </StrictMode>,
);
