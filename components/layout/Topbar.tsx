'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Menu, Sun, Moon } from 'lucide-react';
import NotificationBell from '@/components/notifications/NotificationBell';
import BackgroundTasksTray from '@/components/jobs/BackgroundTasksTray';
import GlobalSearch from './GlobalSearch';
import { useOpenMobileNav } from './ShellFrame';
import { crumbsFromPath } from '@/lib/nav-labels.mjs';

export default function Topbar() {
  const pathname = usePathname();
  const openMobileNav = useOpenMobileNav();
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const crumbs = crumbsFromPath(pathname);

  useEffect(() => {
    const saved = localStorage.getItem('ae-theme') as 'light' | 'dark' | null;
    if (saved) setTheme(saved);
  }, []);

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    document.documentElement.dataset.theme = next;
    localStorage.setItem('ae-theme', next);
  }

  return (
    <header
      className="sticky top-0 z-10 flex h-14 items-center gap-2 border-b px-3 sm:gap-4 sm:px-7"
      style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
    >
      {openMobileNav && (
        <button
          type="button"
          className="icon-btn md:hidden"
          aria-label="Open menu"
          onClick={openMobileNav}
        >
          <Menu size={16} />
        </button>
      )}
      {/* Breadcrumbs */}
      <div className="hidden min-w-0 items-center gap-1.5 text-[13px] sm:flex" style={{ color: 'var(--text-muted)' }}>
        {crumbs.map((c, i) => (
          <span key={i} className="inline-flex items-center gap-1.5">
            {c.href ? (
              <Link
                href={c.href}
                className="transition-colors hover:text-[var(--orange)]"
                style={{ color: 'var(--text-muted)' }}
              >
                {c.label}
              </Link>
            ) : (
              <strong className="font-medium" style={{ color: 'var(--text)' }}>{c.label}</strong>
            )}
            {i < crumbs.length - 1 && (
              <span style={{ color: 'var(--text-subtle)' }}>/</span>
            )}
          </span>
        ))}
      </div>

      <GlobalSearch />

      {/* Actions */}
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          onClick={toggleTheme}
          className="icon-btn"
          title={theme === 'dark' ? 'Switch to light' : 'Switch to dark'}
          aria-label="Toggle theme"
        >
          {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>
        <BackgroundTasksTray />
        <NotificationBell />
      </div>
    </header>
  );
}
