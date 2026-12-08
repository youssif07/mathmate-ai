import { useCallback, useEffect, useRef, useState } from 'react';
import katex from 'katex';
import { FileText, Paperclip, RefreshCw, Send, Inbox, Download } from 'lucide-react';
import { supabase } from './lib/supabase';

type Thread = {
  id: string;
  student_email: string | null;
  professor_email: string | null;
  course_id: string | null;
  status: string;
  updated_at: string;
  unread: boolean;
  last_body: string | null;
  last_attachment: string | null;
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

type Prof = { user_id: string; email: string };

const MAX_BYTES = 10 * 1024 * 1024;

// Database and storage errors are written for a developer. Turn the ones a student or professor
// can actually hit into a sentence in their own language, and leave anything unknown untouched.
const friendly = (raw: string, ar: boolean): string => {
  const r = (raw || '').toLowerCase();
  if (r.includes('only a pdf')) return ar ? 'يمكن إرفاق ملف PDF فقط.' : 'Only a PDF can be attached.';
  if (r.includes('over 10 mb')) return ar ? 'حجم الملف أكبر من 10 ميجابايت.' : 'That PDF is over 10 MB.';
  if (r.includes('not allowed')) return ar ? 'ليس لديك صلاحية لفتح هذه المحادثة.' : 'You do not have access to this thread.';
  if (r.includes('no such thread')) return ar ? 'هذه المحادثة لم تعد موجودة.' : 'That thread no longer exists.';
  if (r.includes('not a professor')) return ar ? 'هذا الحساب ليس حساب دكتور.' : 'That account is not a professor.';
  if (r.includes('write a question')) return ar ? 'اكتب سؤالك أو أرفق ملف PDF.' : 'Write a question or attach a PDF.';
  if (r.includes('attach the answer')) return ar ? 'أرفق الرد كملف PDF.' : 'Attach the answer as a PDF.';
  if (r.includes('too long')) return ar ? 'السؤال طويل جداً، اختصره قليلاً.' : 'That question is too long; shorten it a little.';
  if (r.includes('not signed in') || r.includes('sign in first')) return ar ? 'سجّل الدخول أولاً.' : 'Sign in first.';
  if (r.includes('permission denied') || r.includes('row-level security'))
    return ar ? 'تعذر تنفيذ العملية. أعد المحاولة.' : 'That action was refused. Try again.';
  return raw;
};

const Tex = ({ text }: { text: string }) => {
  const parts = text.split(/(\$\$[\s\S]+?\$\$|\$[^$]+?\$)/g);
  return (
    <span>
      {parts.map((p, i) => {
        if (p.startsWith('$$') && p.endsWith('$$')) {
          return (
            <span
              key={i}
              className="block my-1"
              dangerouslySetInnerHTML={{ __html: katex.renderToString(p.slice(2, -2), { displayMode: true, throwOnError: false }) }}
            />
          );
        }
        if (p.startsWith('$') && p.endsWith('$')) {
          return (
            <span
              key={i}
              dangerouslySetInnerHTML={{ __html: katex.renderToString(p.slice(1, -1), { displayMode: false, throwOnError: false }) }}
            />
          );
        }
        return <span key={i} className="whitespace-pre-wrap">{p}</span>;
      })}
    </span>
  );
};

const fmt = (iso: string, ar: boolean) =>
  new Date(iso).toLocaleString(ar ? 'ar-EG' : undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export default function AskProfessor({ role, lang = 'en', courseOptions = [] }: { role: string; lang?: 'en' | 'ar'; courseOptions?: { id: string; code: string; name: string }[] }) {
  const ar = lang === 'ar';
  const rank = ({ owner: 4, admin: 3, professor: 2, student: 1 } as Record<string, number>)[String(role || '').toLowerCase()] ?? 1;
  const [professors, setProfessors] = useState<Prof[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [body, setBody] = useState('');
  const [course, setCourse] = useState('');
  const [target, setTarget] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [reply, setReply] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const replyInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    const p = await supabase.rpc('ask_professors');
    if (!p.error) {
      const list = (p.data || []) as Prof[];
      setProfessors(list);
      setTarget((t) => t || list[0]?.user_id || '');
    }
    const t = await supabase.rpc('ask_threads');
    if (t.error) setErr(friendly(t.error.message, ar));
    else setThreads((t.data || []) as Thread[]);
  }, [ar]);

  useEffect(() => {
    void load();
  }, [load]);

  const openThread = async (id: string) => {
    if (!supabase) return;
    setOpenId(id);
    setErr(null);
    const r = await supabase.rpc('ask_thread', { p_thread_id: id });
    if (r.error) setErr(friendly(r.error.message, ar));
    else setMsgs((r.data || []) as Msg[]);
    void load();
  };

  const uploadPdf = async (f: File): Promise<{ path: string; name: string; bytes: number }> => {
    if (!supabase) throw new Error('Backend is not configured.');
    if (f.type !== 'application/pdf' && !f.name.toLowerCase().endsWith('.pdf'))
      throw new Error(ar ? 'يمكن إرفاق ملف PDF فقط.' : 'Only a PDF can be attached.');
    if (f.size > MAX_BYTES) throw new Error(ar ? 'حجم الملف أكبر من 10 ميجابايت.' : 'That PDF is over 10 MB.');
    const { data: who } = await supabase.auth.getUser();
    const uid = who.user?.id;
    if (!uid) throw new Error(ar ? 'سجّل الدخول أولاً.' : 'Sign in first.');
    const path = `${uid}/${crypto.randomUUID()}.pdf`;
    const up = await supabase.storage.from('ask-professor').upload(path, f, { contentType: 'application/pdf', upsert: false });
    if (up.error) throw new Error(friendly(up.error.message, ar));
    return { path, name: f.name, bytes: f.size };
  };

  const send = async () => {
    if (!supabase) return;
    setErr(null);
    setNote(null);
    setBusy(true);
    try {
      if (!target) throw new Error(ar ? 'اختر الدكتور أولاً.' : 'Pick a professor first.');
      if (!body.trim() && !file) throw new Error(ar ? 'اكتب سؤالك أو أرفق ملف PDF.' : 'Write a question or attach a PDF.');
      const att = file ? await uploadPdf(file) : null;
      const { error } = await supabase.rpc('ask_send_question', {
        p_professor_id: target,
        p_course: course || null,
        p_body: body.trim() || null,
        p_path: att?.path ?? null,
        p_name: att?.name ?? null,
        p_bytes: att?.bytes ?? null,
      });
      if (error) throw new Error(friendly(error.message, ar));
      setBody('');
      setFile(null);
      setCourse('');
      if (fileInput.current) fileInput.current.value = '';
      setNote(ar ? 'تم الإرسال. سيجيب الدكتور عندما يصل إليه، وستراه هنا.' : 'Sent. The professor answers when they get to it; you will see the reply here.');
      await load();
    } catch (e) {
      setErr(friendly(String((e as Error).message || e), ar));
    }
    setBusy(false);
  };

  const answer = async () => {
    if (!supabase || !openId) return;
    setErr(null);
    setNote(null);
    setBusy(true);
    try {
      if (!reply) throw new Error(ar ? 'أرفق الرد كملف PDF.' : 'Attach your answer as a PDF.');
      const att = await uploadPdf(reply);
      const { error } = await supabase.rpc('ask_send_answer', {
        p_thread_id: openId,
        p_path: att.path,
        p_name: att.name,
        p_bytes: att.bytes,
      });
      if (error) throw new Error(friendly(error.message, ar));
      setReply(null);
      if (replyInput.current) replyInput.current.value = '';
      setNote(ar ? 'تم إرسال الرد. سيرى الطالب الملف على هذه المحادثة.' : 'Answer sent. The student sees the PDF on this thread.');
      await openThread(openId);
    } catch (e) {
      setErr(friendly(String((e as Error).message || e), ar));
    }
    setBusy(false);
  };

  const download = async (path: string) => {
    if (!supabase) return;
    const { data, error } = await supabase.storage.from('ask-professor').createSignedUrl(path, 600);
    if (error || !data?.signedUrl) {
      setErr(friendly(error?.message || '', ar) || (ar ? 'تعذر فتح الملف.' : 'Could not open that file.'));
      return;
    }
    window.open(data.signedUrl, '_blank');
  };

  const open = threads.find((t) => t.id === openId) || null;

  return (
    <div className="space-y-4" dir={ar ? 'rtl' : 'ltr'}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Inbox className="w-4 h-4 text-indigo-600" />
          <h3 className="font-bold text-base">{ar ? 'اسأل دكتور' : 'Ask a professor'}</h3>
        </div>
        <button onClick={() => void load()} className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs">
          <RefreshCw className="w-3.5 h-3.5" /> {ar ? 'تحديث' : 'Refresh'}
        </button>
      </div>
      <p className="text-[11px] text-slate-500">
        {ar
          ? 'اكتب سؤالك أو أرفقه كملف PDF، واختر الدكتور الذي تريد سؤاله. هذا ليس محادثة فورية: الدكتور يقرأ الأسئلة على الموقع ويجيب عليها واحداً تلو الآخر، ويصلك الرد هنا كملف PDF. لا يُرسل أي بريد إلكتروني، فارجع إلى هذه الصفحة لرؤية الرد.'
          : 'Write your question or attach it as a PDF, and pick the professor you want to ask. This is not a live chat: the professor reads the questions on the site and answers them one at a time, and the answer comes back here as a PDF. Nothing is emailed to you, so come back to this page to see the reply.'}
      </p>

      {err && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
          {err}
        </div>
      )}
      {note && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {note}
        </div>
      )}

      {rank === 1 && (
        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
          <div className="grid gap-2 md:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-slate-500">{ar ? 'الدكتور' : 'Professor'}</span>
              <select
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                className="px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                {professors.map((p, i) => (
                  <option key={p.user_id} value={p.user_id}>
                    {professors.length > 1 ? `${ar ? 'دكتور' : 'Professor'} ${i + 1}` : ar ? 'دكتور' : 'Professor'}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-slate-500">{ar ? 'المقرر (اختياري)' : 'Course (optional)'}</span>
              <select
                value={course}
                onChange={(e) => setCourse(e.target.value)}
                className="px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="">{ar ? 'بدون مقرر' : 'No course'}</option>
                {courseOptions.map((c) => (
                  <option key={c.id} value={c.code}>{c.code} - {c.name}</option>
                ))}
              </select>
            </label>
          </div>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-slate-500">
              {ar ? 'سؤالك (اكتب الرياضيات بين علامتي $ ليتم تنسيقها)' : 'Your question (LaTeX between $ signs is rendered)'}
            </span>
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  if (!busy) void send();
                }
              }}
              rows={4}
              placeholder={
                ar
                  ? 'من أين يأتي $+ C$ في $\\int x^2 dx = \\frac{x^3}{3} + C$؟'
                  : 'Where does the + C come from in $\\int x^2 dx = \\frac{x^3}{3} + C$?'
              }
              className="px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-xs"
            />
          </label>
          {body.trim() && (
            <div className="p-2 rounded bg-slate-50 dark:bg-slate-950 text-xs border border-slate-200 dark:border-slate-800">
              <Tex text={body} />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInput}
              type="file"
              accept="application/pdf,.pdf"
              onChange={(e) => setFile(e.target.files?.[0] || null)}
              className="text-xs"
            />
            <span className="text-[11px] text-slate-500">{ar ? 'PDF فقط، بحد أقصى 10 ميجابايت.' : 'PDF only, up to 10 MB.'}</span>
            <button
              onClick={() => void send()}
              disabled={busy}
              className="ms-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" /> {busy ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'إرسال السؤال' : 'Send question'}
            </button>
          </div>
        </div>
      )}

      <div className="grid gap-3 md:grid-cols-[280px_1fr]">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 max-h-[420px] overflow-y-auto">
          {threads.map((t) => (
            <button
              key={t.id}
              onClick={() => void openThread(t.id)}
              className={`w-full text-start px-3 py-2 text-xs ${openId === t.id ? 'bg-indigo-50 dark:bg-indigo-950/40' : ''}`}
            >
              <div className="flex items-center gap-1.5">
                <span className="font-semibold truncate">
                  {rank >= 2 ? (ar ? 'طالب' : 'Student') : (ar ? 'دكتور' : 'Professor')}
                </span>
                {t.unread && <span className="w-1.5 h-1.5 rounded-full bg-indigo-600 shrink-0" />}
                <span
                  className={`ms-auto text-[10px] font-bold uppercase ${t.status === 'answered' ? 'text-emerald-600' : 'text-amber-600'}`}
                >
                  {t.status === 'answered' ? (ar ? 'تمت الإجابة' : 'answered') : ar ? 'تم الإرسال' : 'sent'}
                </span>
              </div>
              <div className="text-slate-500 truncate">
                {t.course_id ? t.course_id + ' · ' : ''}
                {fmt(t.updated_at, ar)}
              </div>
              <div className="text-slate-400 truncate">{t.last_body || t.last_attachment || ''}</div>
            </button>
          ))}
          {!threads.length && (
            <div className="px-3 py-6 text-center text-xs text-slate-500">
              {ar ? 'لا توجد أسئلة بعد.' : 'No questions yet.'}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3 space-y-3 min-h-[200px]">
          {!open && <div className="text-xs text-slate-500">{ar ? 'اختر محادثة لقراءتها.' : 'Pick a thread to read it.'}</div>}
          {open && (
            <>
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold">
                  {rank >= 2 ? (ar ? 'طالب' : 'Student') : (ar ? 'دكتور' : 'Professor')}
                  {open.course_id ? ` · ${open.course_id}` : ''}
                </span>
                <span className={`font-bold uppercase ${open.status === 'answered' ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {open.status === 'answered' ? (ar ? 'تمت الإجابة' : 'answered') : ar ? 'تم الإرسال' : 'sent'}
                </span>
              </div>
              <div className="space-y-2 max-h-[300px] overflow-y-auto">
                {msgs.map((m) => (
                  <div
                    key={m.msg_id}
                    className={`p-2 rounded-lg text-xs border ${
                      m.author_role === 'professor'
                        ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900'
                        : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <div className="text-[10px] uppercase text-slate-500 mb-1">
                      {m.author_role === 'professor' ? (ar ? 'الدكتور' : 'professor') : ar ? 'الطالب' : 'student'} · {fmt(m.created_at, ar)}
                    </div>
                    {m.body_latex && <Tex text={m.body_latex} />}
                    {m.attachment_path && (
                      <button
                        onClick={() => void download(m.attachment_path!)}
                        className="mt-1.5 flex items-center gap-1.5 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-[11px] font-semibold"
                      >
                        <Download className="w-3 h-3" /> {m.attachment_name || 'PDF'}
                        {m.attachment_bytes ? ` (${Math.round(m.attachment_bytes / 1024)} KB)` : ''}
                      </button>
                    )}
                  </div>
                ))}
              </div>
              {rank >= 2 && (
                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <input
                    ref={replyInput}
                    type="file"
                    accept="application/pdf,.pdf"
                    onChange={(e) => setReply(e.target.files?.[0] || null)}
                    className="text-xs"
                  />
                  <button
                    onClick={() => void answer()}
                    disabled={busy}
                    className="ms-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold disabled:opacity-50"
                  >
                    <Paperclip className="w-3.5 h-3.5" /> {busy ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'إرسال الرد كملف PDF' : 'Send PDF answer'}
                  </button>
                </div>
              )}
              {rank < 2 && open.status === 'sent' && (
                <div className="flex items-center gap-1.5 text-[11px] text-amber-600">
                  <FileText className="w-3.5 h-3.5" /> {ar ? 'تم الإرسال. في انتظار رد الدكتور.' : "Sent. Waiting for the professor's answer."}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
