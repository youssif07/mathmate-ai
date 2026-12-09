import { useCallback, useEffect, useRef, useState } from 'react';
import katex from 'katex';
import { Inbox as InboxIcon, Send, RefreshCw, Users, Megaphone, CheckCheck, Trash2 } from 'lucide-react';
import { supabase } from './lib/supabase';

type Thread = {
  id: string;
  other_id: string | null;
  other_email: string | null;
  other_name: string | null;
  status: string;
  updated_at: string;
  unread: boolean;
  last_body: string | null;
  last_attachment: string | null;
  i_am_professor: boolean;
  request_id: string | null;
  request_status: string | null;
  kind: string | null;
  subject: string | null;
  ticket_no: number | null;
};

type Msg = {
  msg_id: string;
  author_id: string;
  author_role: string;
  body_latex: string | null;
  attachment_path: string | null;
  attachment_name: string | null;
  attachment_bytes: number | null;
  created_at: string;
};

type Recipient = { user_id: string; email: string | null; full_name: string | null; role: string | null };

const Tex = ({ text }: { text: string }) => {
  const parts = String(text || '').split(/(\$\$[\s\S]+?\$\$|\$[^$]+?\$)/g);
  return (
    <span>
      {parts.map((p, i) => {
        const display = p.startsWith('$$') && p.endsWith('$$');
        const inline = p.startsWith('$') && p.endsWith('$') && !display;
        if (!display && !inline) return <span key={i}>{p}</span>;
        const tex = display ? p.slice(2, -2) : p.slice(1, -1);
        try {
          const html = katex.renderToString(tex, { displayMode: display, throwOnError: false });
          return <span key={i} dangerouslySetInnerHTML={{ __html: html }} />;
        } catch {
          return <code key={i}>{tex}</code>;
        }
      })}
    </span>
  );
};

const when = (iso: string, ar: boolean) => {
  const d = new Date(iso);
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return ar ? 'الآن' : 'now';
  if (mins < 60) return ar ? `قبل ${mins} د` : `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return ar ? `قبل ${hours} س` : `${hours}h ago`;
  return d.toLocaleDateString(ar ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short' });
};
type MailRow = { id: string; status: string; error: string | null; sent_at: string | null; to_email: string | null; created_at: string };

// NULL means not blocked and "infinity" means until it is lifted, matching what the database stores.
const activeBlock = (v: string | null | undefined) =>
  v && (v === 'infinity' || new Date(v).getTime() > Date.now()) ? v : null;
const untilText = (v: string, ar: boolean) =>
  v === 'infinity'
    ? ar ? 'لحد ما ترفعه' : 'until you lift it'
    : new Date(v).toLocaleString(ar ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

const friendly = (raw: string, ar: boolean) => {
  const r = (raw || '').toLowerCase();
  if (r.includes('write a message')) return ar ? 'اكتب رسالة أولاً.' : 'Write a message first.';
  if (r.includes('too long')) return ar ? 'الرسالة طويلة جداً.' : 'That message is too long.';
  if (r.includes('not allowed')) return ar ? 'ليس لديك صلاحية لهذا.' : 'You do not have access to that.';
  if (r.includes('no such thread')) return ar ? 'هذه المحادثة لم تعد موجودة.' : 'That thread no longer exists.';
  if (r.includes('no such user')) return ar ? 'هذا المستخدم غير موجود.' : 'That user does not exist.';
  if (r.includes('not signed in')) return ar ? 'سجّل الدخول أولاً.' : 'Sign in first.';
  if (r.includes('not authorized')) return ar ? 'مش مسموح لك بالإجراء ده.' : 'You are not allowed to do that.';
  if (r.includes('no such ticket')) return ar ? 'التذكرة دي مش موجودة.' : 'That ticket does not exist.';
  if (r.includes('at or above your own role')) return ar ? 'مش ممكن تحظر حساب بصلاحية زيك أو أعلى.' : 'You cannot block an account at or above your own role.';
  if (r.includes('support_blocked'))
    return ar ? 'مش هينفع ترد والدعم متوقف.' : 'You cannot reply while support is unavailable.';
  return raw;
};

export default function Inbox({ role, lang, initialThread }: { role: string; lang: 'en' | 'ar'; initialThread?: string }) {
  const ar = lang === 'ar';
  const db = supabase as NonNullable<typeof supabase>;
  const staff = ['owner', 'admin'].includes(role);
  // A professor answers in their threads; asking a professor is the student side only.
  const isProf = role === 'professor';
  const [threads, setThreads] = useState<Thread[]>([]);
  const [openId, setOpenId] = useState<string>('');
  const [tq, setTq] = useState('');
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [mail, setMail] = useState<MailRow[]>([]);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  // Realtime handlers are registered once, so they read the open thread from a ref, not a closure.
  const openIdRef = useRef('');
  const openThreadRef = useRef<(id: string) => void>(() => {});
  const [live, setLive] = useState(false);
  const [err, setErr] = useState('');
  // Block state for the student on each ticket, so a blocked account is visible in the list and the
  // control inside the ticket opens on the current state instead of guessing.
  const [blocks, setBlocks] = useState<Record<string, { support: string | null; solve: string | null }>>({});
  const [myBlock, setMyBlock] = useState<string | null>(null);
  const [blockTarget, setBlockTarget] = useState<'support' | 'solve' | 'both'>('support');
  // A number plus a unit, because a fixed list of presets cannot express what he actually types.
  const [blockValue, setBlockValue] = useState('24');
  const [blockUnit, setBlockUnit] = useState<'minutes' | 'hours' | 'days' | 'months'>('hours');

  const [profs, setProfs] = useState<{ user_id: string; full_name: string | null; email: string | null }[]>([]);
  const [askTo, setAskTo] = useState('');
  const [askBody, setAskBody] = useState('');
  const [askFile, setAskFile] = useState<File | null>(null);
  const [audience, setAudience] = useState<'user' | 'all' | 'professor'>('user');
  const [people, setPeople] = useState<Recipient[]>([]);
  const [to, setTo] = useState('');
  const [compose, setCompose] = useState('');

  // Show the exact moment the block ends, in his own clock, before he applies it.
  const previewEnd = (() => {
    const v = Number(blockValue);
    if (!Number.isFinite(v) || v < 1) return ar ? 'اكتب رقم 1 على الأقل' : 'type at least 1';
    const d = new Date();
    if (blockUnit === 'minutes') d.setMinutes(d.getMinutes() + v);
    else if (blockUnit === 'hours') d.setHours(d.getHours() + v);
    else if (blockUnit === 'days') d.setDate(d.getDate() + v);
    else d.setMonth(d.getMonth() + v);
    return d.toLocaleString(ar ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  })();

  const loadBlocks = useCallback(async () => {
    if (!staff) {
      const { data } = await db.rpc('my_blocks');
      const row = (Array.isArray(data) ? data[0] : data) as { support_block_until: string | null } | null;
      setMyBlock(row?.support_block_until || null);
      return;
    }
    const { data } = await db.rpc('admin_block_states');
    const map: Record<string, { support: string | null; solve: string | null }> = {};
    ((data || []) as { user_id: string; support_block_until: string | null; solve_block_until: string | null }[]).forEach((r) => {
      map[r.user_id] = { support: r.support_block_until, solve: r.solve_block_until };
    });
    setBlocks(map);
  }, [staff]);

  const loadThreads = useCallback(async () => {
    const { data, error } = await db.rpc('inbox_threads');
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    setThreads((data || []) as Thread[]);
    void loadBlocks();
  }, [ar, loadBlocks]);

  const applyBlock = async (mode: 'timed' | 'forever' | 'lift') => {
    const row = threads.find((t) => t.id === openId);
    if (!row?.other_id) return;
    setBusy(true);
    setErr('');
    const unit = mode === 'timed' ? blockUnit : mode;
    const value = mode === 'timed' ? Number(blockValue) : 0;
    if (mode === 'timed' && (!Number.isFinite(value) || value < 1)) {
      setBusy(false);
      setErr(ar ? 'اكتب رقم أكبر من صفر.' : 'Type a number of at least 1.');
      return;
    }
    const { error } = await db.rpc('admin_set_block', { p_user: row.other_id, p_target: blockTarget, p_value: value, p_unit: unit });
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    setNote(ar ? 'تم تحديث الحظر.' : 'Block updated.');
    await loadBlocks();
  };

  const deleteOwnTicket = async () => {
    if (!openId) return;
    if (!window.confirm(ar ? 'تحذف التذكرة نهائياً؟' : 'Delete this ticket permanently?')) return;
    setBusy(true);
    setErr('');
    const { error } = await db.rpc('support_delete_ticket', { p_thread: openId });
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    openIdRef.current = '';
    setOpenId('');
    setMsgs([]);
    await loadThreads();
  };

  const deleteTicket = async () => {
    if (!openId) return;
    setBusy(true);
    setErr('');
    const { error } = await db.rpc('admin_delete_thread', { p_thread: openId });
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    openIdRef.current = '';
    setOpenId('');
    setMsgs([]);
    setNote(ar ? 'تم حذف التذكرة.' : 'Ticket deleted.');
    await loadThreads();
  };

  const markAllRead = async () => {
    setBusy(true);
    setErr('');
    const { error } = await db.rpc('inbox_mark_all_read');
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    setNote(ar ? 'اتعلم عليهم كلهم كمقروء.' : 'All marked as read.');
    window.dispatchEvent(new Event('mathmate:inbox-read'));
    await loadThreads();
    if (openIdRef.current) await openThread(openIdRef.current);
  };

  const deleteThread = async (t: Thread) => {
    const q = ar
      ? 'تحذف المحادثة دي من الـInbox بتاعك؟ النسخة اللي عند الطرف التاني بتفضل زي ما هي.'
      : 'Delete this conversation from your Inbox? The other person keeps their copy.';
    if (!window.confirm(q)) return;
    setBusy(true);
    setErr('');
    const { error } = await db.rpc('inbox_delete_thread', { p_thread: t.id });
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    if (openIdRef.current === t.id) {
      openIdRef.current = '';
      setOpenId('');
      setMsgs([]);
      setMail([]);
    }
    setNote(ar ? 'اتحذفت من الـInbox بتاعك.' : 'Deleted from your Inbox.');
    window.dispatchEvent(new Event('mathmate:inbox-read'));
    await loadThreads();
  };

  const deleteAll = async () => {
    const n = threads.length;
    if (!n) return;
    const q = ar
      ? `هتحذف ${n} محادثة من الـInbox بتاعك. النسخ اللي عند الطرف التاني بتفضل زي ما هي.`
      : `Delete all ${n} conversation${n === 1 ? '' : 's'} from your Inbox? The other person keeps their copy.`;
    if (!window.confirm(q)) return;
    setBusy(true);
    setErr('');
    const { error } = await db.rpc('inbox_delete_all_threads');
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    openIdRef.current = '';
    setOpenId('');
    setMsgs([]);
    setMail([]);
    setNote(ar ? 'اتحذفوا من الـInbox بتاعك.' : 'Cleared from your Inbox.');
    window.dispatchEvent(new Event('mathmate:inbox-read'));
    await loadThreads();
  };

  const openThread = useCallback(async (id: string) => {
    openIdRef.current = id;
    setOpenId(id);
    setErr('');
    const { data, error } = await db.rpc('ask_thread', { p_thread_id: id });
    if (error) {
      setErr(friendly(error.message, ar));
      setMsgs([]);
      return;
    }
    setMsgs((data || []) as Msg[]);
    const { data: mails } = await db
      .from('outbox_email')
      .select('id,status,error,sent_at,to_email,created_at')
      .eq('thread_id', id)
      .order('created_at', { ascending: false })
      .limit(5);
    setMail((mails || []) as MailRow[]);
    await loadThreads();
  }, [ar, loadThreads]);

  useEffect(() => {
    void loadThreads();
  }, [loadThreads]);

  // An email link opens this page with the thread id, so land straight on that conversation.
  useEffect(() => {
    if (!initialThread) return;
    const t = window.setTimeout(() => {
      if (openIdRef.current !== initialThread) void openThread(initialThread);
    }, 250);
    return () => window.clearTimeout(t);
  }, [initialThread, openThread]);

  useEffect(() => {
    openThreadRef.current = (id: string) => void openThread(id);
  }, [openThread]);

  // Live updates: a new message from the other side shows up without a reload, in the list and
  // in the open thread. Cleaned up when the page unmounts.
  useEffect(() => {
    if (!supabase) return;
    const channel = db
      .channel('inbox-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'professor_messages' }, () => {
        void loadThreads();
        if (openIdRef.current) openThreadRef.current(openIdRef.current);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'professor_threads' }, () => {
        void loadThreads();
      })
      .subscribe((status) => setLive(status === 'SUBSCRIBED'));
    return () => {
      void db.removeChannel(channel);
    };
  }, [loadThreads]);

  useEffect(() => {
    if (staff || isProf) return;
    void (async () => {
      const { data } = await db.rpc('ask_professors');
      const list = (data || []) as { user_id: string; full_name: string | null; email: string | null }[];
      setProfs(list);
      setAskTo((t) => t || list[0]?.user_id || '');
    })();
  }, [staff, isProf]);

  useEffect(() => {
    if (!staff) return;
    void (async () => {
      const { data } = await db.rpc('inbox_recipients');
      setPeople((data || []) as Recipient[]);
    })();
  }, [staff]);

  const sendReply = async () => {
    if (!reply.trim() || !openId) return;
    setBusy(true);
    setErr('');
    const { error } = await db.rpc('inbox_reply', { p_thread: openId, p_body: reply.trim() });
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    setReply('');
    setNote(ar ? 'تم الإرسال. الإيميل للطالب في الطريق.' : 'Sent in the app. The email to the student is on its way.');
    await openThread(openId);
  };

  const sendAsk = async () => {
    if (!askTo) {
      setErr(ar ? 'اختر الدكتور أولاً.' : 'Pick a professor first.');
      return;
    }
    if (!askBody.trim() && !askFile) {
      setErr(ar ? 'اكتب سؤالك أو أرفق ملف PDF.' : 'Write a question or attach a PDF.');
      return;
    }
    setBusy(true);
    setErr('');
    setNote('');
    try {
      let att: { path: string; name: string; bytes: number } | null = null;
      if (askFile) {
        const { data: who } = await db.auth.getUser();
        const uid = who.user?.id;
        if (!uid) throw new Error(ar ? 'سجّل الدخول أولاً.' : 'Sign in first.');
        const path = `${uid}/${crypto.randomUUID()}.pdf`;
        const up = await db.storage.from('ask-professor').upload(path, askFile, { contentType: 'application/pdf', upsert: false });
        if (up.error) throw new Error(up.error.message);
        att = { path, name: askFile.name, bytes: askFile.size };
      }
      const { error } = await db.rpc('ask_send_question', {
        p_professor_id: askTo,
        p_course: null,
        p_body: askBody.trim() || null,
        p_path: att?.path ?? null,
        p_name: att?.name ?? null,
        p_bytes: att?.bytes ?? null,
      });
      if (error) throw new Error(error.message);
      setAskBody('');
      setAskFile(null);
      setNote(ar ? 'تم الإرسال. الرد سيظهر في نفس المحادثة هنا.' : 'Sent. The reply lands in the same conversation here.');
      await loadThreads();
    } catch (e) {
      setErr(friendly(String((e as Error).message || e), ar));
    }
    setBusy(false);
  };

  const decide = async (approve: boolean) => {
    const current = threads.find((t) => t.id === openId);
    if (!current?.request_id) return;
    setBusy(true);
    setErr('');
    setNote('');
    const { error } = await db.rpc('decide_university_access', { p_request: current.request_id, p_approve: approve });
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    setNote(approve ? (ar ? 'تمت الموافقة وفتح المحتوى للحساب.' : 'Approved. The content is unlocked for that account.') : ar ? 'تم الرفض، والمحتوى فضل مقفول.' : 'Rejected. The content stays locked.');
    await openThread(openId);
  };

  const openAttachment = async (path: string) => {
    const { data, error } = await db.storage.from('ask-professor').createSignedUrl(path, 600);
    if (error || !data?.signedUrl) {
      setErr(ar ? 'تعذر فتح الملف.' : 'Could not open that file.');
      return;
    }
    window.open(data.signedUrl, '_blank', 'noopener');
  };

  const sendCompose = async () => {
    if (!compose.trim()) {
      setErr(ar ? 'اكتب رسالة أولاً.' : 'Write a message first.');
      return;
    }
    setBusy(true);
    setErr('');
    setNote('');
    if (audience === 'all') {
      const { data, error } = await db.rpc('inbox_broadcast', { p_body: compose.trim(), p_audience: 'all' });
      setBusy(false);
      if (error) {
        setErr(friendly(error.message, ar));
        return;
      }
      setCompose('');
      setNote(ar ? `تم الإرسال إلى ${data} حساب.` : `Sent to ${data} account${data === 1 ? '' : 's'}.`);
      await loadThreads();
      return;
    }
    const target = audience === 'professor'
      ? people.find((p) => p.role === 'professor')?.user_id || to
      : to;
    if (!target) {
      setBusy(false);
      setErr(ar ? 'اختر المستلم أولاً.' : 'Pick a recipient first.');
      return;
    }
    const { error } = await db.rpc('inbox_send_to', { p_user: target, p_body: compose.trim() });
    setBusy(false);
    if (error) {
      setErr(friendly(error.message, ar));
      return;
    }
    setCompose('');
    setNote(ar ? 'تم الإرسال. الإيميل للطالب في الطريق.' : 'Sent in the app. The email to the student is on its way.');
    await loadThreads();
  };

  const mask = (mail?: string | null) =>
    mail && mail.includes('@') ? `${mail[0].toLowerCase()}***@${mail.split('@')[1]}` : ar ? 'طالب' : 'Student';
  // Never print an address: a name, a masked handle, or the role.
  const label = (t: Thread) =>
    t.other_name || (t.i_am_professor ? (ar ? 'طالب' : 'Student') : ar ? 'فريق MathMate' : 'MathMate Team');
  const roleTag = (r: string) =>
    r === 'owner' || r === 'admin'
      ? ar ? 'إدارة' : 'Admin'
      : r === 'professor'
        ? ar ? 'دكتور' : 'Professor'
        : ar ? 'طالب' : 'Student';
  const professors = people.filter((p) => p.role === 'professor');
  // The open conversation, so the panel can show a support ticket's subject above the messages.
  const openRow = threads.find((t) => t.id === openId) || null;
  const tneedle = tq.trim().toLowerCase();
  const shownThreads = !tneedle
    ? threads
    : threads.filter(
        (t) =>
          (t.ticket_no != null && String(t.ticket_no).includes(tneedle)) ||
          (t.subject || '').toLowerCase().includes(tneedle),
      );
  const isSupport = openRow?.kind === 'support';
  // A blocked student can read the thread but cannot add to it; the same rule is enforced in the
  // database, so this line is the explanation rather than the only guard.
  const supportBlockedForMe = !staff && !!isSupport && !!activeBlock(myBlock);
  const others = people.filter((p) => p.role !== 'professor');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold flex items-center gap-2">
            <InboxIcon className="w-5 h-5 text-indigo-600" />
            {ar ? 'الرسائل' : 'Inbox'}
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            {ar
              ? 'كل الرسائل بينك وبين الدكاترة أو الإدارة، على الموقع بدل الإيميل.'
              : 'Every message between you and your professors or the admin team, on the site instead of email.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`text-[10px] font-semibold ${live ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'}`}>
            {live ? (ar ? 'مباشر' : 'Live') : ar ? 'جارٍ الاتصال' : 'Connecting'}
          </span>
          <button
            onClick={() => void deleteAll()}
            disabled={busy || !threads.length || !!tneedle}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-300 text-rose-600 text-xs font-semibold disabled:opacity-60 dark:border-rose-900 dark:text-rose-400"
          >
            <Trash2 className="w-3.5 h-3.5" />
            {ar ? 'حذف الكل' : 'Delete all'}
          </button>
          <button
            onClick={() => void markAllRead()}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold disabled:opacity-60"
          >
            <CheckCheck className="w-3.5 h-3.5" />
            {ar ? 'تعليم الكل كمقروء' : 'Mark all as read'}
          </button>
          <button
            onClick={() => void loadThreads()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {ar ? 'تحديث' : 'Refresh'}
          </button>
        </div>
      </div>

      {!staff && !isProf && (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
          <div className="flex items-center gap-2 text-sm font-bold">
            <Send className="w-4 h-4 text-indigo-600" />
            {ar ? 'اسأل دكتور' : 'Ask a professor'}
          </div>
          <select
            value={askTo}
            onChange={(e) => setAskTo(e.target.value)}
            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm"
          >
            <option value="">{ar ? 'اختر الدكتور' : 'Choose a professor'}</option>
            {profs.map((p) => (
              <option key={p.user_id} value={p.user_id}>
                {p.full_name || mask(p.email)}
              </option>
            ))}
          </select>
          <textarea
            value={askBody}
            onChange={(e) => setAskBody(e.target.value)}
            rows={3}
            placeholder={ar ? 'اكتب سؤالك...' : 'Write your question...'}
            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm"
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <input
              type="file"
              accept="application/pdf"
              onChange={(e) => setAskFile(e.target.files?.[0] || null)}
              className="text-xs"
            />
            <button
              onClick={() => void sendAsk()}
              disabled={busy}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-bold disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              {ar ? 'إرسال' : 'Send'}
            </button>
          </div>
        </div>
      )}

      {staff && (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
          <div className="flex items-center gap-2 text-sm font-bold">
            <Megaphone className="w-4 h-4 text-indigo-600" />
            {ar ? 'رسالة جديدة' : 'New message'}
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            {(['user', 'all', 'professor'] as const).map((a) => (
              <button
                key={a}
                onClick={() => setAudience(a)}
                className={`px-3 py-1.5 rounded-lg font-semibold border ${
                  audience === a
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                {a === 'user' ? (ar ? 'مستخدم واحد' : 'One user') : a === 'all' ? (ar ? 'كل المستخدمين' : 'All users') : ar ? 'دكتور' : 'A professor'}
              </button>
            ))}
          </div>
          {audience !== 'all' && (
            <select
              value={audience === 'professor' ? (professors[0]?.user_id || '') : to}
              onChange={(e) => setTo(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm"
            >
              <option value="">{ar ? 'اختر المستلم' : 'Choose a recipient'}</option>
              {(audience === 'professor' ? professors : others).map((p) => (
                <option key={p.user_id} value={p.user_id}>
                  {p.full_name || mask(p.email)}
                </option>
              ))}
            </select>
          )}
          <textarea
            value={compose}
            onChange={(e) => setCompose(e.target.value)}
            rows={3}
            placeholder={ar ? 'اكتب الرسالة هنا...' : 'Write the message here...'}
            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm"
          />
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-emerald-600 dark:text-emerald-400">{note}</span>
            <button
              onClick={() => void sendCompose()}
              disabled={busy}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-bold disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              {ar ? 'إرسال' : 'Send'}
            </button>
          </div>
        </div>
      )}

      {err && (
        <div className="text-xs text-red-600 dark:text-red-400 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2">
          {err}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
        <div className="lg:col-span-2 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          <input
            value={tq}
            onChange={(e) => setTq(e.target.value)}
            placeholder={ar ? 'ابحث برقم التذكرة' : 'Search a ticket number'}
            className="w-full px-3 py-2 border-b border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs"
          />
          {!shownThreads.length && (
            <div className="p-5 text-sm text-slate-500">
              {ar ? 'لا توجد رسائل بعد.' : 'No messages yet.'}
            </div>
          )}
          {shownThreads.map((t) => (
            <div
              key={t.id}
              onClick={() => void openThread(t.id)}
              className={`w-full text-start px-4 py-3 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/60 ${
                openId === t.id ? 'bg-indigo-50/70 dark:bg-indigo-950/40' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold truncate flex items-center gap-1.5">
                  {t.unread && <span className="w-1.5 h-1.5 rounded-full bg-indigo-600" />}
                  {t.kind === 'support' && (
                    <span className="shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                      {ar ? 'دعم' : 'SUPPORT'}
                    </span>
                  )}
                  {t.kind === 'support' && t.ticket_no != null && (
                    <span className="shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                      #{t.ticket_no}
                    </span>
                  )}
                  <span className="truncate">{t.kind === 'support' && t.subject ? t.subject : label(t)}</span>
                </span>
                <span className="flex items-center gap-1.5 shrink-0">
                  {staff && (activeBlock(blocks[t.other_id || '']?.support) || activeBlock(blocks[t.other_id || '']?.solve)) && (
                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-300">
                      {activeBlock(blocks[t.other_id || '']?.support) && activeBlock(blocks[t.other_id || '']?.solve)
                        ? ar ? 'محظور: دعم وحل' : 'BLOCKED: SUPPORT+SOLVE'
                        : activeBlock(blocks[t.other_id || '']?.support)
                          ? ar ? 'محظور: دعم' : 'BLOCKED: SUPPORT'
                          : ar ? 'محظور: حل' : 'BLOCKED: SOLVE'}
                    </span>
                  )}
                  <span className="text-[10px] text-slate-400">{when(t.updated_at, ar)}</span>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      void deleteThread(t);
                    }}
                    disabled={busy}
                    title={ar ? 'حذف من الـInbox' : 'Delete from your Inbox'}
                    className="p-1 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </span>
              </div>
              <div className="text-[11px] text-slate-500 truncate mt-0.5">
                {t.kind === 'support' && staff ? `${label(t)} · ` : ''}
                {t.last_body || t.last_attachment || (ar ? 'مرفق' : 'attachment')}
              </div>
            </div>
          ))}
        </div>

        <div className="lg:col-span-3 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 min-h-[260px] flex flex-col">
          {!openId && (
            <div className="m-auto text-sm text-slate-500 flex items-center gap-2">
              <Users className="w-4 h-4" />
              {ar ? 'اختر محادثة من القائمة' : 'Pick a conversation on the left'}
            </div>
          )}
          {openId && (
            <>
              {isSupport && (
                <div className="mb-3 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-3 py-2">
                  <div className="text-[10px] font-bold text-amber-800 dark:text-amber-300">
                    {ar ? 'تذكرة دعم' : 'SUPPORT TICKET'}
                  </div>
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {openRow?.ticket_no != null && (
                      <span className="me-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                        #{openRow.ticket_no}
                      </span>
                    )}
                    {openRow?.subject || (ar ? 'بدون عنوان' : 'No subject')}
                  </div>
                  <div className="text-[11px] text-amber-900 dark:text-amber-200">
                    {staff ? label(openRow as Thread) : ar ? 'فريق MathMate' : 'MathMate Team'}
                  </div>
                  {!staff && (
                    <button
                      onClick={() => void deleteOwnTicket()}
                      disabled={busy}
                      className="mt-2 text-[10px] font-semibold text-rose-600 dark:text-rose-400 disabled:opacity-50"
                    >
                      {ar ? 'احذف التذكرة نهائياً' : 'Delete this ticket permanently'}
                    </button>
                  )}
                  {staff && (
                    <div className="mt-2 pt-2 border-t border-amber-200 dark:border-amber-900 space-y-2">
                      <div className="text-[10px] font-bold text-amber-800 dark:text-amber-300">
                        {ar ? 'حظر هذا الطالب' : 'BLOCK THIS STUDENT'}
                      </div>
                      {(() => {
                        const st = blocks[(openRow as Thread)?.other_id || ''] || { support: null, solve: null };
                        const sup = activeBlock(st.support);
                        const sol = activeBlock(st.solve);
                        return (
                          <div className="space-y-1">
                            {sup && (
                              <div className="text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                                {ar ? `الدعم متوقف ${untilText(sup, ar)}` : `Support blocked ${untilText(sup, ar)}`}
                              </div>
                            )}
                            {sol && (
                              <div className="text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                                {ar ? `الحل متوقف ${untilText(sol, ar)}` : `Solving blocked ${untilText(sol, ar)}`}
                              </div>
                            )}
                            {!sup && !sol && (
                              <div className="text-[10px] text-slate-500">{ar ? 'مش محظور.' : 'Not blocked.'}</div>
                            )}
                          </div>
                        );
                      })()}
                      <div className="text-[10px] text-slate-600 dark:text-slate-300">
                        {ar ? `ينتهي: ${previewEnd} (بتوقيتك)` : `Ends: ${previewEnd} (your time)`}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <select
                          value={blockTarget}
                          onChange={(e) => setBlockTarget(e.target.value as 'support' | 'solve' | 'both')}
                          className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-[11px]"
                        >
                          <option value="support">{ar ? 'الدعم' : 'Support'}</option>
                          <option value="solve">{ar ? 'الحل' : 'Solving'}</option>
                          <option value="both">{ar ? 'الاتنين' : 'Both'}</option>
                        </select>
                        <input
                          type="number"
                          min={1}
                          value={blockValue}
                          onChange={(e) => setBlockValue(e.target.value)}
                          className="w-16 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-[11px]"
                        />
                        <select
                          value={blockUnit}
                          onChange={(e) => setBlockUnit(e.target.value as 'minutes' | 'hours' | 'days' | 'months')}
                          className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-[11px]"
                        >
                          <option value="minutes">{ar ? 'دقائق' : 'minutes'}</option>
                          <option value="hours">{ar ? 'ساعات' : 'hours'}</option>
                          <option value="days">{ar ? 'أيام' : 'days'}</option>
                          <option value="months">{ar ? 'شهور' : 'months'}</option>
                        </select>
                        <button
                          onClick={() => void applyBlock('timed')}
                          disabled={busy}
                          className="px-2.5 py-1 rounded-lg bg-rose-600 text-white text-[11px] font-bold disabled:opacity-50"
                        >
                          {ar ? 'احظر' : 'Block'}
                        </button>
                        <button
                          onClick={() => void applyBlock('forever')}
                          disabled={busy}
                          className="px-2.5 py-1 rounded-lg border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-[11px] font-bold disabled:opacity-50"
                        >
                          {ar ? 'لحد ما أرفعه' : 'Until I lift it'}
                        </button>
                        <button
                          onClick={() => void applyBlock('lift')}
                          disabled={busy}
                          className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 text-[11px] font-bold disabled:opacity-50"
                        >
                          {ar ? 'ارفع الحظر' : 'Lift'}
                        </button>
                        <button
                          onClick={() => void deleteTicket()}
                          disabled={busy}
                          className="px-2.5 py-1 rounded-lg border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-[11px] font-bold disabled:opacity-50"
                        >
                          {ar ? 'احذف التذكرة' : 'Delete ticket'}
                        </button>
                      </div>
                      {note && <div className="text-[10px] text-emerald-700 dark:text-emerald-300">{note}</div>}
                    </div>
                  )}
                </div>
              )}
              {staff && threads.find((t) => t.id === openId)?.request_status === 'pending' && (
                <div className="mb-3 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 space-y-2">
                  <div className="text-xs font-bold text-amber-800 dark:text-amber-300">
                    {ar ? 'طلب فتح محتوى جامعة' : 'University access request'}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => void decide(true)}
                      disabled={busy}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold disabled:opacity-50"
                    >
                      {ar ? 'موافقة وفتح' : 'Approve and unlock'}
                    </button>
                    <button
                      onClick={() => void decide(false)}
                      disabled={busy}
                      className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-bold disabled:opacity-50"
                    >
                      {ar ? 'رفض' : 'Reject'}
                    </button>
                    <span className="text-[11px] text-amber-900 dark:text-amber-200">{note}</span>
                  </div>
                </div>
              )}
              <div className="space-y-3 flex-1 max-h-[420px] overflow-y-auto pe-1">
                {mail.length > 0 && (
                  <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-3 py-2 text-[11px] space-y-1">
                    {mail.map((x) => (
                      <div key={x.id} className="flex items-start gap-1.5">
                        <span
                          className={
                            x.status === 'sent'
                              ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                              : x.status === 'failed'
                                ? 'text-red-600 dark:text-red-400 font-semibold'
                                : 'text-amber-600 dark:text-amber-400 font-semibold'
                          }
                        >
                          {x.status === 'sent'
                            ? ar
                              ? 'الإيميل اتبعت'
                              : 'Email sent'
                            : x.status === 'failed'
                              ? ar
                                ? 'الإيميل مابعتش'
                                : 'Email not sent'
                              : ar
                                ? 'الإيميل في الانتظار'
                                : 'Email queued'}
                        </span>
                        <span className="text-slate-500 dark:text-slate-400">
                          {x.status === 'sent' && x.sent_at ? when(x.sent_at, ar) : ''}
                          {x.status === 'failed' && x.error ? x.error : ''}
                          {x.status === 'pending' ? (ar ? 'هيتبعت في خلال دقايق.' : 'It goes out within a few minutes.') : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                {msgs.map((m) => (
                  <div key={m.msg_id} className="text-sm">
                    <div className="flex items-center gap-2 text-[10px] text-slate-400 mb-1">
                      <span className="font-semibold text-slate-500 dark:text-slate-400">{roleTag(m.author_role)}</span>
                      <span>{when(m.created_at, ar)}</span>
                    </div>
                    <div className="rounded-xl px-3 py-2 bg-slate-50 dark:bg-slate-950/60 border border-slate-100 dark:border-slate-800">
                      {m.body_latex && <Tex text={m.body_latex} />}
                      {m.attachment_name && m.attachment_path && (
                        <button
                          onClick={() => void openAttachment(m.attachment_path as string)}
                          className="text-[11px] text-indigo-600 dark:text-indigo-400 mt-1 underline"
                        >
                          {m.attachment_name}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              {supportBlockedForMe && (
                <div className="pt-3 mt-3 border-t border-slate-100 dark:border-slate-800">
                  <div className="text-xs rounded-lg border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-rose-700 dark:text-rose-300">
                    {ar
                      ? 'مش هينفع ترد والدعم متوقف. تقدر تقرا الردود اللي هنا.'
                      : 'You cannot reply while support is unavailable. You can still read this thread.'}
                  </div>
                </div>
              )}
              {!supportBlockedForMe && (
              <div className="pt-3 mt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                <textarea
                  value={reply}
                  onChange={(e) => setReply(e.target.value)}
                  rows={2}
                  placeholder={ar ? 'اكتب ردك...' : 'Write a reply...'}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm"
                />
                <div className="flex justify-end">
                  <button
                    onClick={() => void sendReply()}
                    disabled={busy || !reply.trim()}
                    className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-bold disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5" />
                    {ar ? 'رد' : 'Reply'}
                  </button>
                </div>
              </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
