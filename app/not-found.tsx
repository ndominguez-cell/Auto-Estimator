import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-6" style={{ background: 'var(--bg)' }}>
      <p className="font-mono text-[11px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>404</p>
      <h1 className="mt-2 text-[28px] font-medium" style={{ color: 'var(--text)' }}>Page not found</h1>
      <p className="mt-2 max-w-md text-center text-[14px]" style={{ color: 'var(--text-muted)' }}>
        That address is not part of the bid platform.
      </p>
      <Link href="/dashboard" className="btn btn-primary mt-6">
        Go to dashboard
      </Link>
    </div>
  );
}
