import { useCallback, useEffect, useRef, useState } from 'react';
import { Building2, Check, Pencil, Plus, RefreshCw, X, AlertTriangle } from 'lucide-react';
import { supabase } from './lib/supabase';

type Uni = {
  id: string;
  name: string;
  name_ar: string | null;
  type: 'private' | 'national' | 'governmental';
  domains: string[] | null;
  domains_verified: boolean;
  courses: number;
};

type Filter = 'all' | 'governmental' | 'national' | 'private';

const TYPE_LABEL: Record<string, { en: string; ar: string }> = {
  governmental: { en: 'Governmental', ar: 'حكومية' },
  national: { en: 'National', ar: 'أهلية' },
  private: { en: 'Private', ar: 'خاصة' },
};

const emptyForm = { id: '', name: '', nameAr: '', type: 'private' as Uni['type'], domains: '', verified: false };

export default function Universities({ lang = 'en' }: { lang?: 'en' | 'ar' }) {
  const ar = lang === 'ar';
  const [rows, setRows] = useState<Uni[]>([]);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [form, setForm] = useState({ ...emptyForm });
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // The edit form renders above the table, so on a phone the row that was tapped can be far below
  // it. Bring the form into view when it opens, otherwise the tap looks like it did nothing.
  const formRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    const r = await supabase.rpc('universities_list');
    if (r.error) setErr(r.error.message);
    else setRows((r.data || []) as Uni[]);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!showForm) return;
    const el = formRef.current;
    if (!el) return;
    el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    const first = el.querySelector('input') as HTMLInputElement | null;
    first?.focus({ preventScroll: true });
  }, [showForm, form.id]);

  const startNew = () => {
    setForm({ ...emptyForm });
    setShowForm(true);
    setErr(null);
    setNote(null);
  };

  const startEdit = (u: Uni) => {
    setForm({
      id: u.id,
      name: u.name,
      nameAr: u.name_ar || '',
      type: u.type,
      domains: (u.domains || []).join(', '),
      verified: u.domains_verified,
    });
    setShowForm(true);
    setErr(null);
    setNote(null);
  };

  const save = async () => {
    if (!supabase) return;
    setBusy(true);
    setErr(null);
    setNote(null);
    const domains = form.domains
      .split(/[,\s]+/)
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    const { error } = await supabase.rpc('staff_upsert_university', {
      p_id: form.id || null,
      p_name: form.name,
      p_name_ar: form.nameAr,
      p_type: form.type,
      p_domains: domains,
      p_verified: form.verified,
    });
    if (error) setErr(error.message);
    else {
      setNote(
        ar
          ? form.id
            ? 'تم تحديث الجامعة.'
            : 'تمت إضافة الجامعة.'
          : form.id
            ? 'University updated.'
            : 'University added.'
      );
      setShowForm(false);
      setForm({ ...emptyForm });
      await load();
    }
    setBusy(false);
  };

  const needle = q.trim().toLowerCase();
  const shown = rows.filter((r) => {
    if (filter !== 'all' && r.type !== filter) return false;
    if (!needle) return true;
    const hay = `${r.name || ''} ${r.name_ar || ''}`.toLowerCase();
    return hay.includes(needle);
  });
  const counts = {
    all: rows.length,
    governmental: rows.filter((r) => r.type === 'governmental').length,
    national: rows.filter((r) => r.type === 'national').length,
    private: rows.filter((r) => r.type === 'private').length,
  };

  return (
    <div className="space-y-4" dir={ar ? 'rtl' : 'ltr'}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Building2 className="w-5 h-5 text-indigo-600" />
          <h2 className="text-lg font-bold">{ar ? 'الجامعات' : 'Universities'}</h2>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => void load()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium"
          >
            <RefreshCw className="w-3.5 h-3.5" /> {ar ? 'تحديث' : 'Refresh'}
          </button>
          <button
            onClick={startNew}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold"
          >
            <Plus className="w-3.5 h-3.5" /> {ar ? 'إضافة جامعة' : 'Add university'}
          </button>
        </div>
      </div>

      <p className="text-[11px] text-slate-500">
        {ar
          ? 'كل جامعة لها مقرراتها وملفاتها. الطالب يرى مقررات جامعته فقط، وتُحدَّد جامعته من دومين بريده. لا يُستخدم دومين غير مؤكد في المطابقة حتى تؤكده هنا.'
          : 'Each university keeps its own courses and files. A student sees their own university only, matched from their email domain. A domain that is not marked verified is never used for matching until you confirm it here.'}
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

      <div className="flex flex-wrap gap-2">
        {(['all', 'governmental', 'national', 'private'] as Filter[]).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold border ${
              filter === f
                ? 'bg-indigo-600 text-white border-indigo-600'
                : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
            }`}
          >
            {f === 'all' ? (ar ? 'الكل' : 'All') : ar ? TYPE_LABEL[f].ar : TYPE_LABEL[f].en} ({counts[f]})
          </button>
        ))}
      </div>

      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={ar ? 'ابحث عن جامعة' : 'Search a university'}
        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
      />

      {showForm && (
        <div ref={formRef} className="scroll-mt-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-sm font-bold">{form.id ? (ar ? 'تعديل جامعة' : 'Edit university') : ar ? 'جامعة جديدة' : 'New university'}</div>
            <button onClick={() => setShowForm(false)} className="text-slate-400 hover:text-slate-600">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-slate-500">{ar ? 'الاسم بالإنجليزية' : 'Name (English)'}</span>
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Galala University"
                className="px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-slate-500">{ar ? 'الاسم بالعربية' : 'Name (Arabic)'}</span>
              <input
                value={form.nameAr}
                onChange={(e) => setForm({ ...form, nameAr: e.target.value })}
                placeholder="جامعة الجلالة"
                dir="rtl"
                className="px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-slate-500">{ar ? 'النوع' : 'Type'}</span>
              <select
                value={form.type}
                onChange={(e) => setForm({ ...form, type: e.target.value as Uni['type'] })}
                className="px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="governmental">{ar ? 'حكومية' : 'Governmental'}</option>
                <option value="national">{ar ? 'أهلية' : 'National'}</option>
                <option value="private">{ar ? 'خاصة' : 'Private'}</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-slate-500">{ar ? 'دومينات البريد (مفصولة بفاصلة)' : 'Email domains (comma separated)'}</span>
              <input
                value={form.domains}
                onChange={(e) => setForm({ ...form, domains: e.target.value })}
                placeholder="gu.edu.eg"
                dir="ltr"
                className="px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
              />
            </label>
          </div>
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={form.verified}
              onChange={(e) => setForm({ ...form, verified: e.target.checked })}
            />
            <span>
              {ar
                ? 'الدومينات مؤكدة (تُستخدم في مطابقة بريد الطلاب)'
                : 'These domains are verified (used to match student emails)'}
            </span>
          </label>
          <button
            onClick={() => void save()}
            disabled={busy}
            className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-semibold disabled:opacity-50"
          >
            <Check className="w-3.5 h-3.5" /> {busy ? (ar ? 'جارٍ الحفظ…' : 'Saving…') : ar ? 'حفظ' : 'Save'}
          </button>
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-900 text-slate-500">
            <tr>
              <th className="text-start px-2 py-2 font-semibold">{ar ? 'الجامعة' : 'University'}</th>
              <th className="text-start px-2 py-2 font-semibold">{ar ? 'النوع' : 'Type'}</th>
              <th className="text-start px-2 py-2 font-semibold">{ar ? 'الدومينات' : 'Domains'}</th>
              <th className="text-start px-2 py-2 font-semibold">{ar ? 'المقررات' : 'Courses'}</th>
              <th className="text-start px-2 py-2 font-semibold">{ar ? 'تعديل' : 'Edit'}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => (
              <tr key={u.id} className="border-t border-slate-100 dark:border-slate-800">
                <td className="px-2 py-2 font-medium text-slate-800 dark:text-slate-200">
                  {ar && u.name_ar ? u.name_ar : u.name}
                  {ar && u.name_ar ? <div className="text-[10px] text-slate-400">{u.name}</div> : null}
                </td>
                <td className="px-2 py-2">
                  <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-semibold">
                    {ar ? TYPE_LABEL[u.type].ar : TYPE_LABEL[u.type].en}
                  </span>
                </td>
                <td className="px-2 py-2 font-mono">
                  {u.domains && u.domains.length ? (
                    <span className="flex flex-wrap items-center gap-1">
                      {u.domains.join(', ')}
                      {u.domains_verified ? (
                        <span className="text-emerald-600" title={ar ? 'مؤكد' : 'verified'}>
                          <Check className="w-3 h-3 inline" />
                        </span>
                      ) : (
                        <span className="text-amber-600" title={ar ? 'غير مؤكد: لا يُستخدم في المطابقة' : 'not verified: never used for matching'}>
                          <AlertTriangle className="w-3 h-3 inline" />
                        </span>
                      )}
                    </span>
                  ) : (
                    <span className="text-slate-400">{ar ? 'لا يوجد' : 'none'}</span>
                  )}
                </td>
                <td className="px-2 py-2">{u.courses}</td>
                <td className="px-2 py-2">
                  <button
                    onClick={() => startEdit(u)}
                    className="flex items-center gap-1 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 font-semibold"
                  >
                    <Pencil className="w-3 h-3" /> {ar ? 'تعديل' : 'Edit'}
                  </button>
                </td>
              </tr>
            ))}
            {!shown.length && (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-slate-500">
                  {ar ? 'لا توجد جامعات في هذا التصنيف.' : 'No universities in this type yet.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
