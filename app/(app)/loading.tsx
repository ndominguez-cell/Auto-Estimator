export default function Loading() {
  return (
    <div className="mx-auto w-full max-w-[1480px] px-4 pb-20 pt-6 sm:px-7" aria-busy="true" aria-live="polite">
      <div className="mb-6 h-8 w-48 animate-pulse rounded" style={{ background: 'var(--surface-3)' }} />
      <div className="mb-4 h-4 w-72 animate-pulse rounded" style={{ background: 'var(--surface-2)' }} />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="h-28 animate-pulse rounded-md border" style={{ background: 'var(--surface)', borderColor: 'var(--border)' }} />
        ))}
      </div>
    </div>
  );
}
