'use client';
import { BRAND } from '@/lib/branding';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Plus, Search, X } from 'lucide-react';
import {
  ALL_TRADES,
  DEFAULT_TRADE_SCOPE,
  FULL_PROJECT_SCOPE,
  MAX_TRADES,
  TRADE_GROUPS,
} from '@/lib/trades';

interface TradeScopePickerProps {
  value: string[];
  onChange: (next: string[]) => void;
  /** Workspace defaults from Settings → Estimating, offered as a one-click preset. */
  defaults?: string[];
  disabled?: boolean;
  /** Label on the dropdown button. */
  buttonLabel?: string;
  /**
   * Compact mode puts the selected chips inside the dropdown instead of above
   * it — used in the estimate toolbar where horizontal space is tight.
   */
  compact?: boolean;
  align?: 'left' | 'right';
}

export default function TradeScopePicker({
  value,
  onChange,
  defaults,
  disabled = false,
  buttonLabel,
  compact = false,
  align = 'left',
}: TradeScopePickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const selectedKeys = useMemo(
    () => new Set(value.map(t => t.toLowerCase())),
    [value]
  );

  // Trades that were typed in or came from an older estimate and are not in the
  // built-in catalog — surfaced so they are still removable/visible.
  const customTrades = useMemo(() => {
    const known = new Set(ALL_TRADES.map(t => t.toLowerCase()));
    return value.filter(t => !known.has(t.toLowerCase()));
  }, [value]);

  const needle = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const catalog = customTrades.length
      ? [...TRADE_GROUPS, { group: 'Custom', trades: customTrades }]
      : TRADE_GROUPS;
    if (!needle) return catalog;
    return catalog
      .map(g => ({ group: g.group, trades: g.trades.filter(t => t.toLowerCase().includes(needle)) }))
      .filter(g => g.trades.length > 0);
  }, [needle, customTrades]);

  const exactMatch = needle
    ? [...ALL_TRADES, ...customTrades].some(t => t.toLowerCase() === needle)
    : true;
  const atLimit = value.length >= MAX_TRADES;

  function toggle(trade: string) {
    if (selectedKeys.has(trade.toLowerCase())) {
      onChange(value.filter(t => t.toLowerCase() !== trade.toLowerCase()));
    } else if (!atLimit) {
      onChange([...value, trade]);
    }
  }

  function addCustom() {
    const trade = query.trim().replace(/\s+/g, ' ');
    if (!trade || selectedKeys.has(trade.toLowerCase()) || atLimit) return;
    onChange([...value, trade]);
    setQuery('');
  }

  const presets: Array<{ label: string; trades: string[] }> = [
    ...(defaults?.length ? [{ label: 'Settings defaults', trades: defaults }] : []),
    { label: `${BRAND.companyMark} self-perform`, trades: DEFAULT_TRADE_SCOPE },
    { label: 'Full project', trades: FULL_PROJECT_SCOPE },
  ];

  const chips = (
    <div className="flex flex-wrap gap-1.5">
      {value.length === 0 && (
        <span className="text-[12px]" style={{ color: 'var(--text-subtle)' }}>
          No trades selected yet
        </span>
      )}
      {value.map(trade => (
        <span
          key={trade}
          className="inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium"
          style={{ background: 'var(--navy-soft)', color: 'var(--navy)' }}
        >
          {trade}
          {!disabled && (
            <button
              type="button"
              onClick={() => toggle(trade)}
              aria-label={`Remove ${trade}`}
              className="leading-none transition-opacity hover:opacity-60"
            >
              <X size={11} />
            </button>
          )}
        </span>
      ))}
    </div>
  );

  return (
    <div className={compact ? 'relative' : 'space-y-3'} ref={wrapRef}>
      {!compact && chips}

      <div className={compact ? '' : 'relative inline-block'}>
        <button
          type="button"
          disabled={disabled}
          onClick={() => setOpen(o => !o)}
          className="btn btn-ghost btn-sm flex items-center gap-1.5"
        >
          <Plus size={13} />
          {buttonLabel ?? 'Add Trade / Scope'}
          <span className="text-[11px]" style={{ color: 'var(--text-subtle)' }}>
            ({value.length})
          </span>
          <ChevronDown size={12} />
        </button>

        {open && (
          <div
            className={`absolute z-30 mt-1.5 w-[320px] rounded-lg shadow-lg ${align === 'right' ? 'right-0' : 'left-0'}`}
            style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
          >
            {/* Search / custom entry */}
            <div className="p-2.5" style={{ borderBottom: '1px solid var(--border)' }}>
              <div
                className="flex items-center gap-2 rounded px-2 py-1.5"
                style={{ background: 'var(--surface-2)' }}
              >
                <Search size={12} style={{ color: 'var(--text-subtle)' }} />
                <input
                  autoFocus
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addCustom();
                    }
                  }}
                  placeholder="Search or type a custom trade…"
                  className="flex-1 bg-transparent text-[12px] outline-none"
                  style={{ color: 'var(--text)' }}
                />
              </div>
              {needle && !exactMatch && (
                <button
                  type="button"
                  onClick={addCustom}
                  className="mt-1.5 flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-[12px] font-medium transition-colors hover:bg-[var(--surface-2)]"
                  style={{ color: 'var(--orange)' }}
                >
                  <Plus size={12} /> Add “{query.trim()}” as a custom trade
                </button>
              )}
            </div>

            {compact && (
              <div className="p-2.5" style={{ borderBottom: '1px solid var(--border)' }}>
                {chips}
              </div>
            )}

            {/* Grouped catalog */}
            <div className="max-h-[280px] overflow-y-auto p-1.5">
              {groups.length === 0 && (
                <p className="px-2 py-3 text-[12px]" style={{ color: 'var(--text-subtle)' }}>
                  No matching trades — press Enter to add it as a custom trade.
                </p>
              )}
              {groups.map(group => (
                <div key={group.group} className="mb-1.5 last:mb-0">
                  <p className="label-mono px-2 py-1">{group.group}</p>
                  {group.trades.map(trade => {
                    const checked = selectedKeys.has(trade.toLowerCase());
                    return (
                      <label
                        key={trade}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-[12.5px] transition-colors hover:bg-[var(--surface-2)]"
                        style={{ color: 'var(--text)' }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!checked && atLimit}
                          onChange={() => toggle(trade)}
                          className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--orange)]"
                        />
                        {trade}
                      </label>
                    );
                  })}
                </div>
              ))}
            </div>

            {/* Presets */}
            <div
              className="flex flex-wrap items-center gap-1.5 p-2.5"
              style={{ borderTop: '1px solid var(--border)' }}
            >
              <span className="label-mono">Presets</span>
              {presets.map(p => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => onChange([...p.trades])}
                  className="rounded px-2 py-1 text-[11px] font-medium transition-opacity hover:opacity-80"
                  style={{ background: 'var(--surface-2)', color: 'var(--text-2)' }}
                >
                  {p.label}
                </button>
              ))}
              {value.length > 0 && (
                <button
                  type="button"
                  onClick={() => onChange([])}
                  className="ml-auto text-[11px] font-medium transition-opacity hover:opacity-80"
                  style={{ color: 'var(--text-subtle)' }}
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {atLimit && (
        <p className="text-[11px]" style={{ color: 'var(--warn)' }}>
          Maximum of {MAX_TRADES} trades reached.
        </p>
      )}
    </div>
  );
}
