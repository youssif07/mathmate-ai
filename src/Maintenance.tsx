import React from 'react';

/**
 * The whole site while the maintenance switch is on. It is deliberately a dead end for everyone
 * except the owner's own account: no sign-in form, no links into the app, nothing to click that
 * leads anywhere useful. The owner reaches his sign-in through the small staff line at the bottom.
 */
export default function Maintenance({ onStaffSignIn }: { onStaffSignIn?: () => void }) {
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex items-center justify-center px-4">
      <div className="w-full max-w-lg text-center">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-indigo-600 text-white flex items-center justify-center text-2xl font-bold shadow-lg shadow-indigo-600/20">
          ∑
        </div>
        <h1 className="mt-5 text-xl font-semibold">MathMate AI</h1>

        {/* Arabic first, in its own direction, then the same sentence in English. */}
        <p
          dir="rtl"
          lang="ar"
          className="mt-6 text-2xl leading-relaxed font-semibold"
          style={{ fontFamily: "'Cairo', 'Segoe UI', Tahoma, sans-serif" }}
        >
          الموقع تحت التحديث، جرّب تاني بعد شوية
        </p>
        <p className="mt-3 text-base text-slate-600 dark:text-slate-400">
          The site is under maintenance. Please try again in a little while.
        </p>

        {onStaffSignIn && (
          <button
            type="button"
            onClick={onStaffSignIn}
            className="mt-10 text-[11px] text-slate-400 dark:text-slate-600 hover:text-slate-600 dark:hover:text-slate-400 underline underline-offset-2"
          >
            Staff sign-in
          </button>
        )}
      </div>
    </div>
  );
}
