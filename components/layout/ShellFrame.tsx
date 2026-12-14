'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';

const MobileNavContext = createContext<(() => void) | null>(null);

export function useOpenMobileNav() {
  return useContext(MobileNavContext);
}

export default function ShellFrame({
  sidebar,
  children,
}: {
  sidebar: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  return (
    <MobileNavContext.Provider value={() => setOpen(true)}>
      <div
        className="min-h-screen md:grid"
        style={{ background: 'var(--bg)', gridTemplateColumns: '232px minmax(0, 1fr)' }}
      >
        <div
          className={
            'fixed inset-y-0 left-0 z-40 w-[232px] transition-transform md:static md:z-auto md:translate-x-0 ' +
            (open ? 'translate-x-0' : '-translate-x-full')
          }
        >
          {sidebar}
        </div>
        {open && (
          <button
            type="button"
            className="fixed inset-0 z-30 bg-black/40 md:hidden"
            aria-label="Close menu"
            onClick={() => setOpen(false)}
          />
        )}
        <div className="flex min-w-0 flex-col">{children}</div>
      </div>
    </MobileNavContext.Provider>
  );
}
