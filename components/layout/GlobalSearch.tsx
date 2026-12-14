'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Search } from 'lucide-react';

type Hit = { href: string; title: string; subtitle: string; kind: string };

export default function GlobalSearch() {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    function onDown(event: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setHits([]);
      setBusy(false);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setBusy(true);
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(trimmed)}`, { signal: controller.signal });
        if (!res.ok) {
          setHits([]);
          return;
        }
        const json = await res.json();
        const next = Array.isArray(json.results) ? json.results as Hit[] : [];
        setHits(next);
        setActive(0);
        setOpen(true);
      } catch (error: unknown) {
        if (error instanceof Error && error.name === 'AbortError') return;
        setHits([]);
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  function go(hit: Hit | undefined) {
    if (!hit) return;
    setOpen(false);
    setQuery('');
    router.push(hit.href);
  }

  const showList = open && query.trim().length >= 2;

  return (
    <div ref={boxRef} className="relative ml-auto min-w-0 flex-1 sm:flex-none sm:w-[300px]">
      <div
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        aria-haspopup="listbox"
        className="flex items-center gap-2 rounded border px-2.5 py-1.5 transition-colors focus-within:border-[var(--orange)]"
        style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
      >
        <Search size={13} style={{ color: 'var(--text-muted)' }} />
        <input
          ref={inputRef}
          type="search"
          value={query}
          placeholder="Search bids, GCs, projects…"
          aria-label="Search bids, GCs, and projects"
          aria-autocomplete="list"
          className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-[var(--text-subtle)]"
          style={{ color: 'var(--text)' }}
          onChange={(event) => setQuery(event.target.value)}
          onFocus={() => { if (hits.length) setOpen(true); }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActive((index) => Math.min(index + 1, Math.max(hits.length - 1, 0)));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActive((index) => Math.max(index - 1, 0));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              go(hits[active]);
            } else if (event.key === 'Escape') {
              setOpen(false);
            }
          }}
        />
        <span
          className="hidden rounded border px-1.5 py-px font-mono text-[10px] sm:inline"
          style={{ color: 'var(--text-subtle)', borderColor: 'var(--border)' }}
        >
          ⌘K
        </span>
      </div>
      {showList && (
        <div
          id={listId}
          role="listbox"
          className="absolute right-0 z-50 mt-1 max-h-80 w-full min-w-[260px] overflow-auto rounded-md border shadow-lg"
          style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          {hits.length === 0 ? (
            <p className="px-3 py-3 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
              {busy ? 'Searching…' : 'No matches.'}
            </p>
          ) : hits.map((hit, index) => (
            <button
              key={`${hit.kind}-${hit.href}-${hit.title}`}
              type="button"
              role="option"
              aria-selected={index === active}
              className="flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left"
              style={{ background: index === active ? 'var(--surface-2)' : 'transparent' }}
              onMouseEnter={() => setActive(index)}
              onClick={() => go(hit)}
            >
              <span className="w-full truncate text-[13px] font-medium" style={{ color: 'var(--text)' }}>{hit.title}</span>
              <span className="w-full truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {hit.kind}{hit.subtitle ? ` · ${hit.subtitle}` : ''}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
