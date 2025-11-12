'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import React from 'react';

type SidebarProps = {
  open: boolean;
  onClose: () => void;
};

const navItems = [
  { href: '/business-dashboard', label: 'Dashboard' },
  { href: '/business-dashboard/bookings', label: 'Bookings' },
  { href: '/business-dashboard/payments', label: 'Payments' },
  { href: '/business-dashboard/reports', label: 'Reports' },
  { href: '/business-dashboard/settings', label: 'Settings' },
];

export function Sidebar({ open, onClose }: SidebarProps) {
  const pathname = usePathname();

  // Active checker
  const isActive = (href: string) => {
    if (href === '/business-dashboard') {
      return pathname === href;
    }
    return pathname?.startsWith(href);
  };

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
          DialogCart
          <button
            className="md:hidden rounded-md border border-gray-300 dark:border-zinc-700 px-2 py-1 text-sm hover:bg-gray-100 dark:hover:bg-zinc-800"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <nav className="flex-1 space-y-1 p-4 text-sm font-medium">
          {navItems.map(item => {
            const active = isActive(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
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
