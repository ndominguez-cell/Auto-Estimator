import { BRAND } from '@/lib/branding';
import type { ReactNode } from 'react';

/** Wordmark + card chrome shared by login, signup and password reset. */
export function AuthShell({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-[var(--bg)] px-4 py-10">
      <div className="flex items-center gap-3 mb-8">
        <div className="bg-[var(--orange)] px-3 py-2 rounded-lg">
          <span className="text-white font-black text-xl tracking-widest">{BRAND.companyMark}</span>
        </div>
        <div>
          <div className="text-[var(--navy)] font-bold text-lg tracking-wide">BID PLATFORM</div>
          <div className="text-[var(--text-subtle)] text-xs">{caption}</div>
        </div>
      </div>

      <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl shadow-lg p-8 w-full max-w-sm">
        {children}
      </div>
    </div>
  );
}

export const fieldClass =
  'w-full bg-[var(--surface)] border border-[var(--border)] rounded-lg px-3 py-2.5 text-sm ' +
  'text-[var(--text)] placeholder:text-[var(--text-subtle)] focus:outline-none ' +
  'focus:border-[var(--navy)] transition-colors';

export const labelClass =
  'block text-xs font-semibold text-[var(--text-2)] mb-1 uppercase tracking-wide';

export const primaryButtonClass =
  'w-full bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--on-primary)] font-bold py-2.5 rounded-lg ' +
  'transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm';

export const linkClass = 'text-[var(--navy)] font-semibold hover:text-[var(--orange)]';

/** Inline action that reads as a link but triggers a handler (resend, reset…). */
export const inlineActionClass =
  'font-semibold underline underline-offset-2 hover:text-[var(--orange)] disabled:opacity-50 ' +
  'disabled:cursor-not-allowed';

export function Notice({ tone, children }: { tone: 'error' | 'info' | 'ok'; children: ReactNode }) {
  const tones = {
    error: 'bg-[var(--bad-soft)] border-[var(--bad)] text-[var(--bad)]',
    info: 'bg-[var(--info-soft)] border-[var(--info)] text-[var(--info)]',
    ok: 'bg-[var(--ok-soft)] border-[var(--ok)] text-[var(--ok)]',
  } as const;
  return (
    <div className={`${tones[tone]} border text-sm rounded-lg px-3 py-2 leading-relaxed`}>
      {children}
    </div>
  );
}
