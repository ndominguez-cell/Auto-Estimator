'use client';

// Shared field chrome for the bid forms (New Bid + Import). Kept in one place
// so the manual form and the import review screen can never drift apart.

export function FormSection({
  title,
  children,
  cols = 2,
}: {
  title: string;
  children: React.ReactNode;
  cols?: 2 | 3;
}) {
  return (
    <div className="card p-5 space-y-4">
      <h2 className="card-title">{title}</h2>
      <div className={cols === 3 ? 'grid grid-cols-3 gap-4' : 'grid grid-cols-2 gap-4'}>{children}</div>
    </div>
  );
}

export function FieldLabel({ children }: { children: React.ReactNode }) {
  return <label className="label-mono block mb-1">{children}</label>;
}

export function FieldInput({ className = '', ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={`w-full rounded border px-3 py-2 text-[13px] outline-none transition-colors ${className}`}
      style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
      onFocus={e => (e.currentTarget.style.borderColor = 'var(--orange)')}
      onBlur={e => (e.currentTarget.style.borderColor = 'var(--border)')}
      {...props}
    />
  );
}

export function FieldSelect({ children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className="w-full rounded border px-3 py-2 text-[13px] outline-none transition-colors cursor-pointer"
      style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
      {...props}
    >
      {children}
    </select>
  );
}

export function FieldTextarea({ className = '', ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={`w-full rounded border px-3 py-2 text-[13px] outline-none transition-colors resize-none ${className}`}
      style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
      onFocus={e => (e.currentTarget.style.borderColor = 'var(--orange)')}
      onBlur={e => (e.currentTarget.style.borderColor = 'var(--border)')}
      {...props}
    />
  );
}

/** Trade chips — the same picker on both bid forms. */
export function TradeChips({
  trades,
  selected,
  onToggle,
}: {
  trades: readonly string[];
  selected: string[];
  onToggle: (trade: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {trades.map(t => {
        const on = selected.includes(t);
        return (
          <button
            key={t}
            type="button"
            onClick={() => onToggle(t)}
            className="text-[12px] font-semibold px-3 py-1.5 rounded border transition-colors"
            style={on
              ? { background: 'var(--primary)', color: 'var(--on-primary)', borderColor: 'var(--primary)' }
              : { background: 'transparent', color: 'var(--text-2)', borderColor: 'var(--border)' }}
          >
            {t}
          </button>
        );
      })}
    </div>
  );
}
