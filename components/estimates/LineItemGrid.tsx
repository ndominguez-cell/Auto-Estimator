'use client';

import { useCallback, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Copy, Plus, Trash2 } from 'lucide-react';
import { formatCurrency } from '@/lib/utils';
import { money, type LineItem } from '@/lib/estimate-math';

/**
 * Spreadsheet-style editor for estimate line items.
 *
 * Estimators work in Excel, so the grid behaves like one: Enter and the arrow
 * keys walk rows, Enter on the last row appends, and a block pasted from a
 * spreadsheet fills across columns and down rows, creating rows as needed.
 * Totals stay derived — total is always qty x unit_price (lib/estimate-math).
 */

type ColumnKey = 'trade' | 'description' | 'qty' | 'unit' | 'unit_price';

const COLUMNS: Array<{
  key: ColumnKey;
  label: string;
  numeric?: boolean;
  className: string;
}> = [
  { key: 'trade',       label: 'Trade',      className: 'w-40' },
  { key: 'description', label: 'Description', className: '' },
  { key: 'qty',         label: 'Qty',        numeric: true, className: 'w-24' },
  { key: 'unit',        label: 'Unit',       className: 'w-20' },
  { key: 'unit_price',  label: 'Unit Price', numeric: true, className: 'w-28' },
];

export const EMPTY_ROW: LineItem = {
  trade: '', description: '', qty: 0, unit: '', unit_price: 0, total: 0,
};

interface LineItemGridProps {
  items: LineItem[];
  onChange: (items: LineItem[]) => void;
  tradeOptions: string[];
  readOnly?: boolean;
  defaultTrade?: string;
}

export default function LineItemGrid({
  items, onChange, tradeOptions, readOnly = false, defaultTrade = '',
}: LineItemGridProps) {
  const [focused, setFocused] = useState<{ row: number; col: ColumnKey } | null>(null);
  const cellRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const listId = useRef(`trades-${Math.random().toString(36).slice(2)}`).current;

  const key = (row: number, col: ColumnKey) => `${row}:${col}`;

  const focusCell = useCallback((row: number, col: ColumnKey) => {
    // Wait for the row to exist in the DOM before focusing it.
    requestAnimationFrame(() => {
      const el = cellRefs.current[key(row, col)];
      el?.focus();
      el?.select?.();
    });
  }, []);

  function withRecalc(item: LineItem): LineItem {
    return { ...item, total: money((Number(item.qty) || 0) * (Number(item.unit_price) || 0)) };
  }

  function updateCell(row: number, col: ColumnKey, value: string) {
    const next = [...items];
    const numeric = col === 'qty' || col === 'unit_price';
    next[row] = withRecalc({
      ...next[row],
      [col]: numeric ? (parseFloat(value.replace(/[$,\s]/g, '')) || 0) : value,
    });
    onChange(next);
  }

  function addRow(at = items.length) {
    const next = [...items];
    next.splice(at, 0, { ...EMPTY_ROW, trade: defaultTrade || tradeOptions[0] || '' });
    onChange(next);
    return at;
  }

  function duplicateRow(row: number) {
    const next = [...items];
    next.splice(row + 1, 0, { ...items[row] });
    onChange(next);
    focusCell(row + 1, 'description');
  }

  function moveRow(row: number, delta: number) {
    const target = row + delta;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    [next[row], next[target]] = [next[target], next[row]];
    onChange(next);
    focusCell(target, focused?.col ?? 'description');
  }

  function removeRow(row: number) {
    onChange(items.filter((_, i) => i !== row));
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>, row: number, col: ColumnKey) {
    if (readOnly) return;

    if (e.key === 'Enter') {
      e.preventDefault();
      if (row === items.length - 1) {
        const at = addRow();
        focusCell(at, col);
      } else {
        focusCell(row + 1, col);
      }
      return;
    }
    // Up/Down walk rows. Safe to hijack: these do nothing useful in a
    // single-line input, and it is what a spreadsheet does.
    if (e.key === 'ArrowDown' && row < items.length - 1) {
      e.preventDefault();
      focusCell(row + 1, col);
      return;
    }
    if (e.key === 'ArrowUp' && row > 0) {
      e.preventDefault();
      focusCell(row - 1, col);
      return;
    }
    if (e.key === 'Escape') e.currentTarget.blur();
  }

  /**
   * Paste a block copied out of Excel/Sheets. Tab-separated columns, newline
   * rows, applied from the focused cell — extra rows are appended rather than
   * silently dropped.
   */
  function handlePaste(e: React.ClipboardEvent) {
    if (readOnly || !focused) return;
    const text = e.clipboardData.getData('text/plain');
    if (!text || (!text.includes('\t') && !text.trim().includes('\n'))) return; // single value: let the browser handle it

    e.preventDefault();
    const rows = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(r => r.split('\t'));
    const startCol = COLUMNS.findIndex(c => c.key === focused.col);

    const next = [...items];
    rows.forEach((cells, r) => {
      const rowIndex = focused.row + r;
      if (!next[rowIndex]) next[rowIndex] = { ...EMPTY_ROW };
      const item = { ...next[rowIndex] };

      cells.forEach((raw, c) => {
        const column = COLUMNS[startCol + c];
        if (!column) return;
        const value = raw.trim();
        if (column.numeric) {
          const n = parseFloat(value.replace(/[$,\s]/g, ''));
          (item[column.key] as number) = Number.isFinite(n) ? n : 0;
        } else {
          (item[column.key] as string) = value;
        }
      });

      next[rowIndex] = withRecalc(item);
    });

    onChange(next);
  }

  return (
    <div className="overflow-x-auto" onPaste={handlePaste}>
      <datalist id={listId}>
        {tradeOptions.map(t => <option key={t} value={t} />)}
      </datalist>

      <table className="w-full text-[13px]">
        <thead>
          <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
            <th className="w-8 px-2 py-2.5 label-mono text-left" />
            {COLUMNS.map(c => (
              <th
                key={c.key}
                className={`px-3 py-2.5 label-mono ${c.numeric ? 'text-right' : 'text-left'} ${c.className}`}
              >
                {c.label}
              </th>
            ))}
            <th className="w-28 px-3 py-2.5 label-mono text-right">Total</th>
            <th className="w-20 px-2 py-2.5" />
          </tr>
        </thead>

        <tbody>
          {items.map((item, row) => (
            <tr key={row} className="group" style={{ borderBottom: '1px solid var(--border)' }}>
              <td className="px-2 py-1 text-center">
                <span className="mono text-[11px]" style={{ color: 'var(--text-subtle)' }}>{row + 1}</span>
              </td>

              {COLUMNS.map(c => (
                <td key={c.key} className="px-1 py-1">
                  <input
                    ref={el => { cellRefs.current[key(row, c.key)] = el; }}
                    value={
                      c.numeric
                        ? ((item[c.key] as number) || '')
                        : ((item[c.key] as string) ?? '')
                    }
                    onChange={e => updateCell(row, c.key, e.target.value)}
                    onFocus={() => setFocused({ row, col: c.key })}
                    onKeyDown={e => handleKeyDown(e, row, c.key)}
                    readOnly={readOnly}
                    inputMode={c.numeric ? 'decimal' : undefined}
                    list={c.key === 'trade' ? listId : undefined}
                    placeholder={c.key === 'description' ? 'Description…' : ''}
                    className={`w-full rounded border border-transparent bg-transparent px-2 py-1 outline-none ${c.numeric ? 'text-right' : ''} ${readOnly ? 'cursor-default' : 'focus:border-[var(--orange)] focus:bg-[var(--surface)]'}`}
                    style={{ color: c.key === 'description' ? 'var(--text)' : 'var(--text-2)' }}
                  />
                  {c.key === 'description' && item.basis && (
                    <p className="px-2 pb-1 text-[11px] leading-snug" style={{ color: 'var(--text-subtle)' }}>
                      Basis: {item.basis}
                    </p>
                  )}
                </td>
              ))}

              <td className="px-3 py-1 text-right font-semibold" style={{ color: 'var(--navy)' }}>
                {formatCurrency(item.total)}
              </td>

              <td className="px-2 py-1">
                {!readOnly && (
                  <div className="flex items-center justify-end gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                    <button type="button" onClick={() => moveRow(row, -1)} title="Move up"
                      className="p-0.5" style={{ color: 'var(--text-subtle)' }}>
                      <ChevronUp size={13} />
                    </button>
                    <button type="button" onClick={() => moveRow(row, 1)} title="Move down"
                      className="p-0.5" style={{ color: 'var(--text-subtle)' }}>
                      <ChevronDown size={13} />
                    </button>
                    <button type="button" onClick={() => duplicateRow(row)} title="Duplicate row"
                      className="p-0.5" style={{ color: 'var(--text-subtle)' }}>
                      <Copy size={12} />
                    </button>
                    <button type="button" onClick={() => removeRow(row)} title="Delete row"
                      className="p-0.5" style={{ color: 'var(--bad)' }}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                )}
              </td>
            </tr>
          ))}

          {items.length === 0 && (
            <tr>
              <td colSpan={COLUMNS.length + 3} className="px-4 py-8 text-center text-[13px]" style={{ color: 'var(--text-subtle)' }}>
                No line items yet — add one, or paste a block straight from a spreadsheet.
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {!readOnly && (
        <div className="flex items-center justify-between px-4 py-3" style={{ borderTop: '1px solid var(--border)' }}>
          <button
            type="button"
            onClick={() => { const at = addRow(); focusCell(at, 'trade'); }}
            className="flex items-center gap-1.5 text-[12px] font-medium transition-colors"
            style={{ color: 'var(--text-muted)' }}
            onMouseEnter={e => (e.currentTarget.style.color = 'var(--orange)')}
            onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-muted)')}
          >
            <Plus size={13} /> Add Line Item
          </button>
          <span className="text-[11px]" style={{ color: 'var(--text-subtle)' }}>
            Enter / arrows move between rows · paste columns from Excel
          </span>
        </div>
      )}
    </div>
  );
}
