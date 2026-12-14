import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="mx-auto flex min-h-[60vh] w-full max-w-lg flex-col items-start justify-center px-7 py-16">
      <p className="font-mono text-[11px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
        404
      </p>
      <h1 className="mt-2 text-[28px] font-medium leading-tight" style={{ color: 'var(--text)' }}>
        That page is not in this workspace
      </h1>
      <p className="mt-3 text-[14px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
        The link may be old, or the record was archived. Bids, estimates, and proposals are on the left.
      </p>
      <Link href="/dashboard" className="btn btn-primary mt-6">
        Back to dashboard
      </Link>
    </div>
  );
}
