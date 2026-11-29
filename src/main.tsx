import NeonSignup from './NeonSignup.jsx';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { injectSpeedInsights } from '@vercel/speed-insights';
import App from './App.tsx';
import './index.css';

injectSpeedInsights();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {location.pathname === "/neon-signup" ? <NeonSignup /> : <><App /><a href="/neon-signup" style={{position:"fixed",right:16,bottom:16,zIndex:9999,padding:"10px 14px",borderRadius:999,background:"#0f172a",color:"white",fontSize:14,textDecoration:"none",boxShadow:"0 2px 10px #0003"}}>Email signup</a></>}
  </StrictMode>,
);
