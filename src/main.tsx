import NeonSignup from './NeonSignup.jsx';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { injectSpeedInsights } from '@vercel/speed-insights';
import App from './App.tsx';
import './index.css';

// In dev the package loads a debug script from va.vercel-scripts.com, which the
// server's CSP (script-src 'self') blocks. Production loads it same-origin.
if (import.meta.env.PROD) injectSpeedInsights();
// In dev the SDK loads a debug script from va.vercel-scripts.com, which the
// server's CSP blocks; production builds load it same-origin from /_vercel,
// which only exists when the build was made and served by Vercel.
if (import.meta.env.PROD && __VERCEL_DEPLOY__) injectSpeedInsights();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {location.pathname === "/neon-signup" ? <NeonSignup /> : <><App /><a href="/neon-signup" style={{position:"fixed",right:16,bottom:16,zIndex:9999,padding:"10px 14px",borderRadius:999,background:"#0f172a",color:"white",fontSize:14,textDecoration:"none",boxShadow:"0 2px 10px #0003"}}>Email signup</a></>}
  </StrictMode>,
);
