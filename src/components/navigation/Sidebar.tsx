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
      <div
        className={`fixed inset-0 z-40 bg-black/40 transition-opacity md:hidden ${open ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'}`}
        onClick={onClose}
      />

      <aside
        className={`
          fixed md:static z-50 md:z-auto
          w-72 md:w-64 h-full md:h-auto
          flex flex-col
          bg-white/80 dark:bg-zinc-900/70 backdrop-blur-xl
          border-r border-gray-200 dark:border-zinc-800
          shadow-sm
          transform transition-transform
          ${open ? 'translate-x-0' : '-translate-x-full md:translate-x-0'}
        `}
      >
        <div className="p-6 text-2xl font-bold text-[#2563EB] flex items-center justify-between">
          <Image src="/assets/images/dialogcart-wordmark.png" alt="DialogCart" width={330} height={70}
            className="h-[30px] w-auto dark:rounded dark:bg-white" />
          <button
            className="md:hidden rounded-md border border-gray-300 dark:border-zinc-700 px-2 py-1 text-sm hover:bg-gray-100 dark:hover:bg-zinc-800"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <nav className="flex-1 space-y-1 p-4 text-sm font-medium">
          {navItems.map(item => {
            const active = item.key === activeKey;
            return (
              <Link
                key={item.key}
                data-booking-information-exit
                href={item.query ? { pathname: item.href, query: item.query } : item.href}
                className={`
                  relative flex items-center gap-2 rounded-lg px-4 py-2
                  ${active
                    ? 'text-blue-600 bg-blue-50 dark:bg-blue-900/30'
                    : 'hover:bg-gray-100 dark:hover:bg-zinc-800'}
                `}
                onClick={onClose}
              >
                {active && <span className="absolute left-0 top-0 h-full w-1 bg-blue-600 rounded-r" />}
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="p-4 border-t border-gray-200 dark:border-zinc-800 text-xs text-gray-500">
          © 2025 Bulkpot
        </div>
      </aside>
    </>
  );
}
