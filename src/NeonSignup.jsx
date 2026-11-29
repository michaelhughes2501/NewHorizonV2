import { useEffect, useState } from 'react';
import { createAuthClient } from '@neon/auth';
import { BetterAuthReactAdapter } from '@neon/auth/react/adapters';

const authUrl = import.meta.env.VITE_NEON_AUTH_URL;
const auth = authUrl ? createAuthClient(authUrl, { adapter: BetterAuthReactAdapter() }) : null;

export default function NeonSignup() {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [user, setUser] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  useEffect(() => { let active = true; void auth?.getSession().then(({data}) => { if (active && data?.user?.email) setUser(data.user.email); }); return () => { active = false; }; }, []);
  async function submit(event) {
    event.preventDefault(); setPending(true); setError('');
    try {
      if (!auth) throw new Error('Email signup is not configured.');
      const result = await auth.signUp.email({ name, email, password });
      if (result.error) throw new Error(result.error.message || 'Could not create account.');
      const current = await auth.getSession();
      if (current.data?.user?.email) setUser(current.data.user.email);
      else setUser(result.data?.user?.email || email);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not create account.'); }
    finally { setPending(false); }
  }
  return <main style={{minHeight:'100vh',display:'grid',placeItems:'center',background:'#f4f6f8',fontFamily:'system-ui,sans-serif',padding:24}}><section style={{width:'100%',maxWidth:420,background:'white',padding:32,borderRadius:16,boxShadow:'0 8px 30px #0001'}}><a href="/" style={{color:'#475569'}}>← Back to app</a><h1 style={{marginBottom:8}}>Create your account</h1><p style={{color:'#64748b'}}>Sign up with your email and a password.</p>{user ? <p role="status">Account created. Signed in as <strong>{user}</strong>.</p> : <form onSubmit={submit} style={{display:'grid',gap:14}}><label>Name<input required autoComplete="name" value={name} onChange={e=>setName(e.target.value)} style={input}/></label><label>Email<input required type="email" autoComplete="email" value={email} onChange={e=>setEmail(e.target.value)} style={input}/></label><label>Password<input required type="password" minLength={8} autoComplete="new-password" value={password} onChange={e=>setPassword(e.target.value)} style={input}/></label>{error&&<p role="alert" style={{color:'#b91c1c'}}>{error}</p>}<button disabled={pending} style={button}>{pending?'Creating account…':'Create account'}</button>{!auth&&<p>Set VITE_NEON_AUTH_URL to enable signup.</p>}</form>}</section></main>;
}
const input = {display:'block',boxSizing:'border-box',width:'100%',padding:12,marginTop:6,border:'1px solid #cbd5e1',borderRadius:8,font:'inherit'};
const button = {padding:13,border:0,borderRadius:8,background:'#0f172a',color:'white',font:'inherit',fontWeight:600,cursor:'pointer'};
