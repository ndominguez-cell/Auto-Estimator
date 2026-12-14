'use client';

import Link from 'next/link';

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="mx-auto flex min-h-[60vh] w-full max-w-lg flex-col items-start justify-center px-7 py-16">
      <p className="font-mono text-[11px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
        Something went wrong
      </p>
      <h1 className="mt-2 text-[28px] font-medium leading-tight" style={{ color: 'var(--text)' }}>
        This page did not load
      </h1>
      <p className="mt-3 text-[14px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
        The rest of the app is still available. Try the page again, or go back to the dashboard.
      </p>
      {error.digest && (
        <p className="mt-3 font-mono text-[11px]" style={{ color: 'var(--text-subtle)' }}>
          Reference {error.digest}
        </p>
      )}
      <div className="mt-6 flex items-center gap-2">
        <button type="button" onClick={reset} className="btn btn-primary">
          Try again
        </button>
        <Link href="/dashboard" className="btn">
          Dashboard
        </Link>
      </div>
    </div>
  );
}
