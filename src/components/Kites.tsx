import React, { useState, useEffect, useRef } from 'react';
import { Send, ArrowLeft, Eye, EyeOff, Ban } from 'lucide-react';
import { useAuth } from '../AuthContext';
import { AvatarBubble } from './ui/AvatarBubble';
import { usePoll } from '../hooks/usePoll';

export default function Kites() {
  const { token } = useAuth();
  const [convos, setConvos] = useState<any[]>([]);
  const [active, setActive] = useState<any>(null);
  const [messages, setMessages] = useState<any[]>([]);
  const [newMsg, setNewMsg] = useState('');
  const [isAnon, setIsAnon] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirmBlock, setConfirmBlock] = useState(false);
  const [sendError, setSendError] = useState('');
  const bottomRef = useRef<HTMLDivElement>(null);
  // The open conversation, read by requests that finish after you may have moved on.
  const activeIdRef = useRef<string | null>(null);

  // Refresh conversations every 10s, only while this tab is visible.
  usePoll(() => fetchConvos(), 10000, !!token);

  useEffect(() => {
    activeIdRef.current = active?.other_user_id ?? null;
    setConfirmBlock(false); setSendError('');
    if (active) { fetchThread(active.other_user_id); }
  }, [active]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

  const fetchConvos = () =>
    fetch('/api/kites/conversations', { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.json()).then(d => Array.isArray(d) && setConvos(d)).catch(() => {});

  // The thread as the server has it, or null when it can't be reached.
  const loadThread = (otherId: string): Promise<any[] | null> =>
    fetch(`/api/kites/thread/${encodeURIComponent(otherId)}`, { headers: { Authorization: `Bearer ${token}` } })
      .then(r => (r.ok ? r.json() : null)).then(d => (Array.isArray(d) ? d : null)).catch(() => null);

  // Shows a thread only if it's still the open conversation when it arrives.
  const fetchThread = (otherId: string) =>
    loadThread(otherId).then(d => { if (d && activeIdRef.current === otherId) setMessages(d); });

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMsg.trim() || !active) return;
    const otherId = active.other_user_id;
    const sent = newMsg;
    const mineBefore = messages.filter(m => m.is_mine).length;
    const stillOpen = () => activeIdRef.current === otherId;
    // Clear only the text that was sent; keep anything typed while it was sending.
    const clearSent = () => setNewMsg(cur => (cur === sent ? '' : cur));
    setSending(true);
    try {
      const r = await fetch('/api/kites', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ receiverId: otherId, content: sent, is_anonymous: isAnon && !active.is_anonymous_thread })
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        if (stillOpen()) setSendError(d.error || "Your kite wasn't sent. Try again.");
        return;
      }
      // The box is shared by every conversation, so always clear the sent text,
      // or it could go to someone else. Reading a thread marks its kites read,
      // so only reload one that's still open.
      clearSent();
      if (stillOpen()) { setSendError(''); fetchThread(otherId); }
      fetchConvos();
    } catch {
      // The connection dropped, but the server may already have saved the kite.
      // Check the thread before offering a retry, so a retry can't send it twice.
      // You moved to another conversation meanwhile: leave that view alone, and
      // don't read the old thread (reading marks its kites read). It reloads
      // when you open it again.
      // The text is cleared too, so it can't go to the new conversation by mistake;
      // reopening this one shows whether it arrived.
      if (!stillOpen()) { clearSent(); fetchConvos(); return; }
      const thread = await loadThread(otherId);
      fetchConvos();
      if (!stillOpen()) return;
      if (thread) setMessages(thread);
      if (thread && thread.filter(m => m.is_mine).length > mineBefore) {
        setSendError(''); clearSent();
      } else if (thread) {
        setSendError("Your kite wasn't sent. Check your connection and try again.");
      } else {
        setSendError("Couldn't reach the server, so we can't tell whether your kite was sent. Check this conversation before trying again.");
      }
    } finally { setSending(false); }
  };

  // Works for anonymous conversations too: the server resolves the hidden sender.
  const block = async () => {
    if (!active) return;
    const r = await fetch(`/api/block/${encodeURIComponent(active.other_user_id)}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
      .catch(() => null);
    if (r?.ok) { setActive(null); fetchConvos(); }
    else setSendError("Couldn't block this member. Try again.");
  };

  const formatTime = (ts: string) => {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  if (active) return (
    <div className="flex flex-col h-[calc(100vh-8rem)] bg-surface rounded-2xl border border-line overflow-hidden">
      <div className="flex items-center gap-3 px-5 py-4 border-b border-line bg-surface-2">
        <button onClick={() => setActive(null)} aria-label="Back to conversations" className="p-2 rounded-xl hover:bg-surface-3 transition-colors">
          <ArrowLeft size={16} />
        </button>
        <AvatarBubble name={active.other_user_name} color={active.avatar_color} size={36} />
        <div className="min-w-0">
          <span className="font-semibold text-ink">{active.other_user_name}</span>
          {active.is_anonymous_thread && <p className="text-xs text-ink-3">They chose to stay anonymous. Your replies show your name.</p>}
        </div>
        <button onClick={() => setConfirmBlock(p => !p)} aria-label={`Block ${active.other_user_name}`} aria-expanded={confirmBlock} title="Block"
          className="ml-auto shrink-0 p-2 rounded-xl text-ink-3 hover:bg-surface-3 hover:text-ink transition-colors">
          <Ban size={16} />
        </button>
      </div>
      {confirmBlock && (
        <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-line bg-surface-2">
          <p className="flex-1 min-w-40 text-xs text-ink-2">Block {active.is_anonymous_thread ? 'this sender' : active.other_user_name}? Neither of you can message the other.</p>
          <button onClick={block} className="px-3 py-1.5 rounded-lg bg-red-500/15 text-red-300 text-xs font-semibold hover:bg-red-500/25 transition-colors">Block</button>
          <button onClick={() => setConfirmBlock(false)} className="px-3 py-1.5 rounded-lg border border-line text-xs font-semibold hover:bg-surface-3 transition-colors">Cancel</button>
        </div>
      )}
      <div className="flex-1 overflow-y-auto p-5 space-y-3">
        {messages.map(m => {
          const mine = !!m.is_mine;
          return (
            <div key={m.id} className={`flex items-end gap-2 ${mine ? 'flex-row-reverse' : ''}`}>
              {!mine && <AvatarBubble name={m.is_anonymous ? '?' : m.sender_name} color={m.is_anonymous ? '#6B7280' : m.avatar_color} size={28} />}
              <div className={`max-w-xs px-4 py-3 rounded-2xl text-sm ${mine ? 'bg-accent text-white rounded-br-sm' : 'bg-surface-2 text-ink rounded-bl-sm'}`}>
                {!!m.is_anonymous && !mine && <p className="text-[10px] text-ink-3 mb-1">Anonymous</p>}
                <p>{m.content}</p>
                <p className={`text-[10px] mt-1 ${mine ? 'text-accent-ink' : 'text-ink-3'}`}>{formatTime(m.timestamp)}</p>
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>
      {sendError && <p role="alert" className="px-5 py-2 text-xs text-red-300 border-t border-line">{sendError}</p>}
      <form onSubmit={send} className="px-4 py-3 border-t border-line flex gap-2 items-center">
        {!active.is_anonymous_thread && <button type="button" onClick={() => setIsAnon(p => !p)} title={isAnon ? 'Anonymous mode on' : 'Anonymous mode off'}
          aria-label={isAnon ? 'Disable anonymous mode' : 'Enable anonymous mode'} aria-pressed={isAnon}
          className={`p-2 rounded-xl transition-colors ${isAnon ? 'bg-surface-3 text-white' : 'text-ink-3 hover:bg-surface-3'}`}>
          {isAnon ? <EyeOff size={15} /> : <Eye size={15} />}
        </button>}
        <input value={newMsg} onChange={e => setNewMsg(e.target.value)} placeholder={isAnon && !active.is_anonymous_thread ? 'Message anonymously…' : 'Type a message…'}
          aria-label="Message"
          className="flex-1 bg-surface-2 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent" />
        <button type="submit" disabled={sending || !newMsg.trim()} aria-label="Send message"
          className="p-2.5 rounded-xl bg-accent text-white hover:bg-accent-strong transition-colors disabled:opacity-50">
          <Send size={15} />
        </button>
      </form>
    </div>
  );

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-ink">Kites</h2>
        <p className="text-ink-3 text-sm mt-1">Private messages with other members.</p>
      </div>
      {convos.length === 0 ? (
        <div className="text-center py-16 text-ink-3">
          <Send size={40} className="mx-auto mb-3 opacity-30" />
          <p>No conversations yet. Send a kite from The Yard!</p>
        </div>
      ) : (
        <div className="bg-surface rounded-2xl border border-line divide-y divide-line">
          {convos.map(c => (
            <button key={c.other_user_id} onClick={() => setActive(c)}
              className="w-full flex items-center gap-4 px-5 py-4 hover:bg-surface-3 transition-colors text-left">
              <AvatarBubble name={c.other_user_name} color={c.avatar_color} size={44} />
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-ink">{c.other_user_name}</span>
                  <span className="text-xs text-ink-3">{new Date(c.last_message_time).toLocaleDateString()}</span>
                </div>
                <p className="text-sm text-ink-3 truncate mt-0.5">{c.last_message}</p>
              </div>
              {c.unread > 0 && <span className="w-5 h-5 bg-accent text-white text-[11px] rounded-full flex items-center justify-center font-bold shrink-0">{c.unread}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
