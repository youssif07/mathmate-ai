import { useEffect, useState, useCallback } from 'react';
import { FileText, RefreshCw, Trash2, X, Download, Upload } from 'lucide-react';
import { supabase } from './lib/supabase';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// Text out of the PDF's own text layer, page by page, the way the course sheets were read. A
// scanned or handwritten page has no text layer, and the caller says so rather than pretending.
const extractPdfText = async (file: File): Promise<string> => {
  const buf = await file.arrayBuffer();
  const doc = await pdfjsLib.getDocument({ data: buf }).promise;
  let out = '';
  for (let p = 1; p <= doc.numPages; p += 1) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const line = content.items.map((item: any) => (item && typeof item.str === 'string' ? item.str : '')).join(' ');
    out += `--- Page ${p} ---\n${line.trim()}\n`;
  }
  return out.trim();
};

type DocRow = {
  id: string;
  course_id: string;
  title: string;
  chars: number;
  uploaded_at: string;
  file_name: string | null;
  file_path: string | null;
  byte_size: number | null;
  uploaded_at_fmt?: string;
};

const kb = (bytes: number) => (bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`);

const UI_RANK: Record<string, number> = { owner: 4, admin: 3, professor: 2, student: 1 };

export default function KnowledgeBase({ role }: { role: string }) {
  const isAdmin = (UI_RANK[String(role || '').toLowerCase()] ?? 1) >= 3;
  const [rows, setRows] = useState<DocRow[]>([]);
  const [course, setCourse] = useState<string>('all');
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [open, setOpen] = useState<{ id: string; title: string; text: string } | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadCourse, setUploadCourse] = useState('');

  const load = useCallback(async () => {
    if (!supabase) {
      setErr('Supabase is not configured.');
      return;
    }
    const { data, error } = await supabase.rpc('staff_documents');
    if (error) setErr(error.message);
    else setRows((data || []) as DocRow[]);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Download serves the file that was actually uploaded, byte for byte, under its original name.
  // Rows that only ever held transcribed text have no file, and say so instead of showing text.
  const downloadDoc = async (row: DocRow) => {
    if (!supabase) return;
    setErr(null);
    setNote(null);
    if (!row.file_path) {
      setErr(`"${row.title}" has no original file: this row only holds transcribed text. Upload the original PDF to make it downloadable.`);
      return;
    }
    const { data, error } = await supabase.storage
      .from('course-files')
      .createSignedUrl(row.file_path, 120, { download: row.file_name || row.title });
    if (error || !data?.signedUrl) {
      setErr(error?.message || 'The download link could not be made.');
      return;
    }
    window.open(data.signedUrl, '_blank');
  };

  const uploadFile = async (file: File, courseId: string) => {
    if (!supabase) return;
    setErr(null);
    setNote(null);
    if (!courseId) {
      setErr('Pick the course this file belongs to first.');
      return;
    }
    setUploading(true);
    const safe = file.name.split('/').pop() || 'file.pdf';
    const path = `${courseId}/${Date.now()}-${safe}`;
    // One upload does both jobs: keep the original bytes, and pull the text out for the solver.
    let text = '';
    const looksPdf = (file.type || '').includes('pdf') || safe.toLowerCase().endsWith('.pdf');
    if (looksPdf) {
      try {
        text = await extractPdfText(file);
      } catch (_e) {
        text = '';
      }
    }
    const up = await supabase.storage.from('course-files').upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false });
    if (up.error) {
      setErr(up.error.message);
      setUploading(false);
      return;
    }
    const { data: docId, error } = await supabase.rpc('staff_attach_document', {
      p_course_id: courseId,
      p_title: safe,
      p_file_path: path,
      p_file_name: safe,
      p_mime: file.type || 'application/octet-stream',
      p_bytes: file.size,
    });
    if (error) setErr(error.message);
    else {
      let indexed = 0;
      if (text.trim() && docId) {
        const set = await supabase.rpc('staff_set_document_text', { doc_id: docId, p_text: text });
        if (set.error) setErr(set.error.message);
        else indexed = Number(set.data) || 0;
      }
      setNote(
        indexed > 0
          ? `Stored "${safe}" (${kb(file.size)}) and indexed ${indexed.toLocaleString()} characters for the solver. Download returns this exact file.`
          : `Stored "${safe}" (${kb(file.size)}). It has no text layer, so the solver has nothing to read from it yet; the download is still the original file.`
      );
      await load();
    }
    setUploading(false);
  };

  const removeDoc = async (row: DocRow) => {
    if (!supabase) return;
    setErr(null);
    setNote(null);
    const { error } = await supabase.rpc('admin_delete_document', { doc_id: row.id });
    if (error) setErr(error.message);
    else {
      setNote(`Deleted "${row.title}" from ${row.course_id.toUpperCase()}.`);
      setConfirmId(null);
      await load();
    }
  };

  const courseOptions = Array.from(new Set([...rows.map((r) => r.course_id), 'mat112', 'mat114', 'aie111'])).sort();  const courses = Array.from(new Set(rows.map((r) => r.course_id))).sort();
  const shown = course === 'all' ? rows : rows.filter((r) => r.course_id === course);
  const totalChars = rows.reduce((sum, r) => sum + r.chars, 0);

  return (
    <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-4">
      <div className="flex flex-wrap items-center gap-2 p-3 rounded-xl border border-dashed border-slate-300 dark:border-slate-700">
        <span className="text-xs font-semibold flex items-center gap-1.5">
          <Upload className="w-3.5 h-3.5" /> Upload the original file
        </span>
        <select
          value={uploadCourse}
          onChange={(e) => setUploadCourse(e.target.value)}
          className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
        >
          <option value="">Course</option>
          {courseOptions.map((c) => (
            <option key={c} value={c}>
              {c.toUpperCase()}
            </option>
          ))}
        </select>
        <input
          type="file"
          accept="application/pdf,image/*"
          disabled={uploading || !uploadCourse}
          onChange={(e) => {
            const f = e.target.files && e.target.files[0];
            if (f) void uploadFile(f, uploadCourse);
            e.currentTarget.value = '';
          }}
          className="text-xs"
        />
        <span className="text-[11px] text-slate-500 dark:text-slate-400">
          The original bytes are kept, so Download returns the exact file under its own name.
        </span>
      </div>
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="font-semibold text-sm">Indexed Documents ({rows.length})</h3>
          <p className="text-xs text-slate-500">
            {kb(totalChars)} of extracted text across {courses.length} courses. Read-only view of what the solver can
            retrieve.
          </p>
        </div>
        <button
          onClick={() => void load()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      </div>

      {err && (
        <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
          {err}
        </div>
      )}
      {note && (
        <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {note}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          onClick={() => setCourse('all')}
          className={`px-3 py-1.5 rounded-lg text-xs font-semibold border ${
            course === 'all'
              ? 'bg-indigo-600 text-white border-indigo-600'
              : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
          }`}
        >
          All ({rows.length})
        </button>
        {courses.map((c) => (
          <button
            key={c}
            onClick={() => setCourse(c)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold border uppercase ${
              course === c
                ? 'bg-indigo-600 text-white border-indigo-600'
                : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
            }`}
          >
            {c} ({rows.filter((r) => r.course_id === c).length})
          </button>
        ))}
      </div>

      <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800 max-h-[420px] overflow-y-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-950 text-slate-500 sticky top-0">
            <tr>
              <th className="text-left px-3 py-2 font-semibold">Course</th>
              <th className="text-left px-3 py-2 font-semibold">Title</th>
              <th className="text-left px-3 py-2 font-semibold">File</th>
              <th className="text-left px-3 py-2 font-semibold">Solver text</th>
              <th className="text-left px-3 py-2 font-semibold">Open</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id} className="border-t border-slate-100 dark:border-slate-800">
                <td className="px-3 py-2 uppercase text-slate-500">{r.course_id}</td>
                <td className="px-3 py-2 font-medium text-slate-800 dark:text-slate-200">{r.title}</td>
                <td className="px-3 py-2 text-slate-500">{r.byte_size ? kb(Number(r.byte_size)) : 'no original'}</td>
                <td className="px-3 py-2">
                  {r.chars > 0 ? (
                    <span>{r.chars.toLocaleString()} chars</span>
                  ) : (
                    <span className="px-1.5 py-0.5 rounded border border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-400 font-semibold">
                      file only, not indexed
                    </span>
                  )}
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => void downloadDoc(r)}
                      className={`px-2 py-1 rounded border font-semibold flex items-center gap-1 ${
                        r.file_path
                          ? 'border-indigo-300 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300'
                          : 'border-slate-300 dark:border-slate-700 text-slate-400'
                      }`}
                      title={r.file_path ? `Download ${r.file_name || r.title}` : 'No original file stored for this row'}
                    >
                      <Download className="w-3 h-3" /> Download
                    </button>
                    {isAdmin &&
                      (confirmId === r.id ? (
                        <>
                          <button
                            onClick={() => void removeDoc(r)}
                            className="px-2 py-1 rounded bg-rose-600 text-white font-semibold"
                          >
                            Confirm delete
                          </button>
                          <button
                            onClick={() => setConfirmId(null)}
                            className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700"
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          onClick={() => setConfirmId(r.id)}
                          className="px-2 py-1 rounded border border-rose-300 text-rose-600 font-semibold flex items-center gap-1"
                        >
                          <Trash2 className="w-3 h-3" /> Delete
                        </button>
                      ))}
                  </div>
                </td>
              </tr>
            ))}
            {!shown.length && (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-slate-500">
                  No indexed documents in this course.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {open && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl w-full max-w-3xl max-h-[80vh] flex flex-col border border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between p-4 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <FileText className="w-4 h-4 text-indigo-600" /> {open.title}
              </div>
              <button onClick={() => setOpen(null)} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800">
                <X className="w-4 h-4" />
              </button>
            </div>
            <pre className="p-4 overflow-auto text-xs whitespace-pre-wrap text-slate-700 dark:text-slate-300">
              {open.text}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
