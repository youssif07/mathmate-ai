import { useCallback, useEffect, useState } from 'react';
import { LifeBuoy, Send, MessageSquare, ArrowRight, RefreshCw } from 'lucide-react';
import { supabase } from './lib/supabase';

type Ticket = {
  id: string;
  subject: string | null;
  status: string;
  updated_at: string;
  unread: boolean;
  last_body: string | null;
};

const friendly = (raw: string, ar: boolean) => {
  const r = (raw || '').toLowerCase();
  if (r.includes('already have an open')) return ar ? 'عندك تذكرة مفتوحة بالفعل. الرد عليها هيجيلك في الرسائل.' : 'You already have an open ticket. The answer will show up in your Inbox.';
  if (r.includes('wait a few minutes')) return ar ? 'استنى شوية قبل ما تبعت تذكرة تانية.' : 'Please wait a few minutes before sending another ticket.';
  if (r.includes('write a subject')) return ar ? 'اكتب عنوان للمشكلة.' : 'Write a subject.';
  if (r.includes('write a message')) return ar ? 'اكتب المشكلة بالتفصيل.' : 'Write what the problem is.';
  if (r.includes('too long')) return ar ? 'الكلام طويل جداً.' : 'That is too long.';
  if (r.includes('not signed in')) return ar ? 'سجّل الدخول أولاً.' : 'Sign in first.';
  if (r.includes('support_blocked')) return ar ? 'الدعم متوقف مؤقتاً لحسابك.' : 'Support is unavailable for your account right now.';
  return raw;
};

const when = (iso: string, ar: boolean) => {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return ar ? 'الآن' : 'now';
  if (mins < 60) return ar ? `قبل ${mins} د` : `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return ar ? `قبل ${hours} س` : `${hours}h ago`;
  return new Date(iso).toLocaleDateString(ar ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short' });
};

export default function Support({ lang, onOpenInbox }: { lang: 'en' | 'ar'; onOpenInbox: () => void }) {
  const ar = lang === 'ar';
  const db = supabase as NonNullable<typeof supabase>;
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Support and solving are blocked independently; this page only cares about the support block.
  const [supportUntil, setSupportUntil] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) {
      setLoaded(true);
      return;
    }
    const { data } = await db.rpc('inbox_threads');
    const list = ((data || []) as (Ticket & { kind?: string; deleted_at?: string | null })[]).filter(
      (t) => t.kind === 'support',
    );
    setTickets(list);
    const { data: blk } = await db.rpc('my_blocks');
    const row = (Array.isArray(blk) ? blk[0] : blk) as { support_block_until: string | null } | null;
    setSupportUntil(row?.support_block_until || null);
    setLoaded(true);
  }, [db]);

  useEffect(() => {
    void load();
  }, [load]);

  const send = async () => {
    if (!subject.trim()) {
      setErr(ar ? 'اكتب عنوان للمشكلة أولاً.' : 'Write a subject first.');
      return;
    }
    if (!body.trim()) {
      setErr(ar ? 'اكتب المشكلة بالتفصيل.' : 'Write what the problem is.');
      return;
    }
    if (!supabase) {
      setErr(ar ? 'الخادم غير متاح الآن.' : 'The server is not available right now.');
      return;
    }
    setBusy(true);
    setErr('');
    setNote('');
    const { error } = await db.rpc('support_open_ticket', { p_subject: subject.trim(), p_body: body.trim() });
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    setSubject('');
    setBody('');
    setNote(
      ar
        ? 'وصلت التذكرة لفريق MathMate. الرد هيظهر هنا وفي الرسائل.'
        : 'Your ticket reached the MathMate team. The reply shows up here and in your Inbox.',
    );
    await load();
  };

  // Deleting is permanent and frees the one-open-ticket rule, so it asks first.
  const deleteTicket = async (id: string) => {
    if (!supabase) return;
    const ok = window.confirm(
      ar ? 'تحذف التذكرة نهائياً؟ مش هينفع ترجعها.' : 'Delete this ticket permanently? It cannot be undone.',
    );
    if (!ok) return;
    setBusy(true);
    setErr('');
    const { error } = await db.rpc('support_delete_ticket', { p_thread: id });
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    await load();
  };

  const openTickets = tickets.filter((t) => t.status === 'sent');
  const blocked = !!supportUntil && (supportUntil === 'infinity' || new Date(supportUntil).getTime() > Date.now());
  const blockedUntilText =
    supportUntil && supportUntil !== 'infinity'
      ? new Date(supportUntil).toLocaleString(ar ? 'ar-EG' : 'en-GB', {
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        })
      : '';

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-bold flex items-center gap-2">
          <LifeBuoy className="w-5 h-5 text-indigo-600" />
          {ar ? 'المساعدة والدعم' : 'Help & Support'}
        </h2>
        <p className="text-xs text-slate-500 mt-1">
          {ar
            ? 'لو حاجة مش شغالة أو عندك سؤال، ابعت تذكرة لفريق MathMate وهنرد عليك هنا.'
            : 'If something is not working or you have a question, send a ticket to the MathMate team and the answer comes back here.'}
        </p>
      </div>

      {blocked && (
        <div className="rounded-2xl border border-rose-300 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/30 p-4 space-y-1">
          <div className="flex items-center gap-2 text-sm font-bold text-rose-800 dark:text-rose-300">
            <LifeBuoy className="w-4 h-4" />
            {ar ? 'الدعم متوقف مؤقتاً' : 'Support is unavailable'}
          </div>
          <div className="text-xs text-rose-900 dark:text-rose-200">
            {supportUntil === 'infinity'
              ? ar
                ? 'الدعم متوقف لحد ما الإدارة ترفعه. تقدر تقرأ ردودك القديمة تحت.'
                : 'Support is unavailable until it is lifted. You can still read your earlier replies below.'
              : ar
                ? `الدعم متوقف لحد ${blockedUntilText}. تقدر تقرأ ردودك القديمة تحت.`
                : `Support is unavailable until ${blockedUntilText}. You can still read your earlier replies below.`}
          </div>
        </div>
      )}

      {!blocked && (
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
        <div className="flex items-center gap-2 text-sm font-bold">
          <MessageSquare className="w-4 h-4 text-indigo-600" />
          {ar ? 'تذكرة جديدة' : 'New ticket'}
        </div>
        <label className="block text-[11px] font-semibold text-slate-500">
          {ar ? 'الموضوع' : 'Subject'}
          <input
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            maxLength={160}
            placeholder={ar ? 'مثال: المسألة مش بتتحل' : 'For example: the solver is not answering'}
            className="mt-1 w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm font-normal text-slate-900 dark:text-slate-100"
          />
        </label>
        <label className="block text-[11px] font-semibold text-slate-500">
          {ar ? 'ايه المشكلة؟' : 'What is the problem?'}
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={5}
            placeholder={ar ? 'اكتب المشكلة بالتفصيل...' : 'Describe what happened...'}
            className="mt-1 w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm font-normal text-slate-900 dark:text-slate-100"
          />
        </label>
        {err && (
          <div className="text-xs text-red-600 dark:text-red-400 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2">
            {err}
          </div>
        )}
        {note && (
          <div className="text-xs text-emerald-700 dark:text-emerald-300 rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2">
            {note}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-slate-500">
            {ar
              ? 'تذكرة واحدة مفتوحة في المرة، وممكن تتابع الرد في الرسائل.'
              : 'One open ticket at a time. You can follow the answer in your Inbox.'}
          </span>
          <button
            onClick={() => void send()}
            disabled={busy}
            className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-bold disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5" />
            {ar ? 'ابعت التذكرة' : 'Send ticket'}
          </button>
        </div>
      </div>
      )}

      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-bold">{ar ? 'تذاكرك' : 'Your tickets'}</div>
          <button
            onClick={() => void load()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {ar ? 'تحديث' : 'Refresh'}
          </button>
        </div>
        {loaded && !tickets.length && (
          <div className="text-xs text-slate-500">{ar ? 'مفيش تذاكر لسه.' : 'No tickets yet.'}</div>
        )}
        {tickets.map((t) => (
          <div key={t.id} className="rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold truncate flex items-center gap-1.5">
                {t.unread && <span className="w-1.5 h-1.5 rounded-full bg-indigo-600" />}
                {t.subject || (ar ? 'تذكرة' : 'Ticket')}
              </span>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                  t.status === 'sent'
                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                    : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                }`}
              >
                {t.status === 'sent' ? (ar ? 'مفتوحة' : 'Open') : ar ? 'اترد عليها' : 'Answered'}
              </span>
            </div>
            <div className="text-[11px] text-slate-500 truncate">{t.last_body || ''}</div>
            <div className="flex items-center justify-between gap-2">
              <div className="text-[10px] text-slate-400">{when(t.updated_at, ar)}</div>
              <button
                onClick={() => void deleteTicket(t.id)}
                className="text-[10px] font-semibold text-rose-600 dark:text-rose-400"
              >
                {ar ? 'احذف' : 'Delete'}
              </button>
            </div>
          </div>
        ))}
        {openTickets.length > 0 && (
          <button
            onClick={onOpenInbox}
            className="flex items-center gap-1.5 text-xs font-semibold text-indigo-600 dark:text-indigo-400"
          >
            {ar ? 'افتح الردود في الرسائل' : 'Open the conversation in your Inbox'}
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}
