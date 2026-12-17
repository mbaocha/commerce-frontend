'use client';

import { usePathname } from 'next/navigation';
import React from 'react';

import { Sidebar } from '../navigation/Sidebar';

type MainLayoutProps = {
  title: string;
  children: React.ReactNode;
  rightPanel?: React.ReactNode; // optional (e.g., Today’s Appointments / Recent Payments)
  headerActions?: React.ReactNode;
};

export default function MainLayout({ title, children, rightPanel, headerActions }: MainLayoutProps) {
  const [sidebarOpen, setSidebarOpen] = React.useState(false);
  const pathname = usePathname();

  // Theme persistence
  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return;
    }

    const stored = localStorage.getItem('theme');
    const prefersDark = window.matchMedia
      && window.matchMedia('(prefers-color-scheme: dark)').matches;

    const initialTheme = stored ?? (prefersDark ? 'dark' : 'light');
    if (initialTheme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, []);

  const toggleTheme = () => {
    if (typeof document === 'undefined') {
      return;
    }
    const isDark = document.documentElement.classList.toggle('dark');
    if (typeof window !== 'undefined') {
      localStorage.setItem('theme', isDark ? 'dark' : 'light');
    }
  };

  // Close sidebar on route change (mobile)
  React.useEffect(() => {
    setSidebarOpen(false);
  }, [pathname]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-indigo-50 via-slate-50 to-emerald-50 text-slate-800 dark:from-zinc-950 dark:via-zinc-900 dark:to-zinc-950 dark:text-slate-100">
      <div className="flex min-h-screen">
        {/* Sidebar */}
        <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />

        {/* Main content column */}
        <div className="flex flex-1 flex-col">
          {/* Header */}
          <header className="sticky top-0 z-30 flex items-center justify-between border-b border-gray-200 bg-white/80 px-4 py-3 shadow-sm backdrop-blur-xl dark:border-zinc-800 dark:bg-zinc-900/70 sm:px-6">
            <div className="flex items-center gap-3">
              {/* Mobile: open sidebar */}
              <button
                type="button"
                onClick={() => setSidebarOpen(true)}
                className="inline-flex items-center justify-center rounded-lg border border-gray-300 px-2 py-1.5 hover:bg-gray-100 dark:border-zinc-700 dark:hover:bg-zinc-800 md:hidden"
                aria-label="Open sidebar"
              >
                ☰
              </button>
              <div>
                <h1 className="text-lg font-semibold sm:text-xl">{title}</h1>
                <p className="text-xs text-gray-500 dark:text-gray-400 sm:text-sm">
                  Last updated
                  <span className="font-medium">Today</span>
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 sm:gap-3">
              <button
                type="button"
                onClick={toggleTheme}
                className="rounded-lg border border-gray-300 p-2 hover:bg-gray-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                title="Toggle dark mode"
              >
                🌙
              </button>
              {headerActions
                ? (
                    <div className="flex items-center">{headerActions}</div>
                  )
                : null}
            </div>
          </header>

          {/* Body */}
          <div className="flex-1 p-4 sm:p-6 md:p-10">
            <div className="flex flex-col gap-6 md:gap-8 lg:flex-row">
              <div className="min-w-0 flex-1">{children}</div>
              {rightPanel
                ? (
                    <aside className="w-full shrink-0 lg:w-[400px] xl:w-[480px]">{rightPanel}</aside>
                  )
                : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
