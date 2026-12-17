'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import React from 'react';

type SidebarProps = {
  open: boolean;
  onClose: () => void;
};

type NavKey = 'dashboard' | 'payments' | 'reports' | 'settings';

type NavItem = {
  key: NavKey;
  href: string;
  label: string;
  query?: Record<string, string>;
};

const navItems: NavItem[] = [
  {
    key: 'dashboard',
    href: '/business-dashboard/v2',
    label: 'Dashboard',
  },
  {
    key: 'payments',
    href: '/business-dashboard/v2',
    label: 'Financials',
    query: { section: 'payments' },
  },
  {
    key: 'reports',
    href: '/business-dashboard/v2',
    label: 'Reports',
    query: { section: 'reports' },
  },
  {
    key: 'settings',
    href: '/business-dashboard/v2',
    label: 'Settings',
    query: { section: 'settings' },
  },
];

export function Sidebar({ open, onClose }: SidebarProps) {
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const activeKey: NavKey | null = React.useMemo(() => {
    if (!pathname) {
      return null;
    }

    if (pathname === '/business-dashboard' || pathname === '/business-dashboard/v2') {
      const section = searchParams.get('section');
      if (section === 'payments' || section === 'reports' || section === 'settings') {
        return section;
      }
      return 'dashboard';
    }

    if (pathname.startsWith('/business-dashboard/v2')) {
      const section = searchParams.get('section');
      if (section === 'payments' || section === 'reports' || section === 'settings') {
        return section;
      }
      return 'dashboard';
    }

    return null;
  }, [pathname, searchParams]);

  // Backdrop for mobile
  return (
    <>
      {/* Mobile overlay */}
      <button
        type="button"
        aria-label="Close navigation"
        disabled={!open}
        className={`fixed inset-0 z-40 bg-black/40 transition-opacity md:hidden ${open ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'}`}
        onClick={onClose}
      />

      <aside
        className={`
          fixed z-50 flex h-full
          w-72 flex-col border-r border-gray-200
          bg-white/80 shadow-sm
          backdrop-blur-xl transition-transform dark:border-zinc-800
          dark:bg-zinc-900/70 md:static md:z-auto
          md:h-auto
          md:w-64
          ${open ? 'translate-x-0' : '-translate-x-full md:translate-x-0'}
        `}
      >
        <div className="flex items-center justify-between p-6 text-2xl font-bold text-[#2563EB]">
          <Image
            src="/assets/images/dialogcart-wordmark.png"
            alt="DialogCart"
            width={330}
            height={70}
            className="h-[30px] w-auto dark:rounded dark:bg-white"
          />
          <button
            type="button"
            className="rounded-md border border-gray-300 px-2 py-1 text-sm hover:bg-gray-100 dark:border-zinc-700 dark:hover:bg-zinc-800 md:hidden"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <nav className="flex-1 space-y-1 p-4 text-sm font-medium">
          {navItems.map((item) => {
            const active = item.key === activeKey;
            return (
              <Link
                key={item.key}
                data-booking-information-exit
                href={item.query ? { pathname: item.href, query: item.query } : item.href}
                className={`
                  relative flex items-center gap-2 rounded-lg px-4 py-2
                  ${active
                ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30'
                : 'hover:bg-gray-100 dark:hover:bg-zinc-800'}
                `}
                onClick={onClose}
              >
                {active && <span className="absolute left-0 top-0 h-full w-1 rounded-r bg-blue-600" />}
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-gray-200 p-4 text-xs text-gray-500 dark:border-zinc-800">
          © 2025 Bulkpot
        </div>
      </aside>
    </>
  );
}
