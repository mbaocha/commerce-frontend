'use client';

import Link from 'next/link';
import { useParams, usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

import { loadAssistance } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';
import { getI18nPath } from '@/utils/Helpers';

export function DashboardNavigationTabs({ dashboardPath = '/business-dashboard' }: { dashboardPath?: string } = {}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const params = useParams();
  const locale = params.locale as string;
  // Off or unknown advertises no conversations. The page stays linked: it also holds staff access and identity settings.
  const [assistance, setAssistance] = useState(false);
  useEffect(() => {
    loadAssistance().then(enabled => setAssistance(!!enabled), () => {});
  }, []);

  const isMembersPage = pathname?.includes('/organization-profile/organization-members');
  const isBusinessDashboard = pathname?.includes('/business-dashboard');

  // Sections for Business Dashboard
  const sections = ['dashboard', 'payments', 'reports', 'settings'] as const;

  // Get active section from URL if on business dashboard
  const getActiveSection = () => {
    if (isMembersPage || pathname?.endsWith('/conversations')) {
      return null;
    }
    if (isBusinessDashboard) {
      const section = searchParams?.get('section');
      return section || 'dashboard';
    }
    return null;
  };

  const activeSection = getActiveSection();

  return (
    <nav className="mb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Dashboard tabs - left side */}
        <div className="flex flex-wrap gap-1 rounded-lg bg-muted p-1">
          {sections.map((section) => {
            const isActive = !isMembersPage && activeSection === section;
            const href = getI18nPath(dashboardPath, locale)
              + (section !== 'dashboard' ? `?section=${section}` : '');

            return (
              <Link
                key={section}
                data-booking-information-exit
                href={href}
                className={`rounded-md px-3 py-2 text-[13px] font-semibold transition-colors ${
                  isActive
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {section === 'payments' ? 'Financials' : section && section.length > 0 ? (section[0]?.toUpperCase() ?? '') + section.slice(1) : section}
              </Link>
            );
          })}
        </div>

        <Link
          data-booking-information-exit
          href={getI18nPath('/business-dashboard/conversations', locale)}
          className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
        >
          {assistance ? 'Conversations' : 'Customer chat'}
        </Link>
        {/* Members button - right side */}
        <Link
          data-booking-information-exit
          href={getI18nPath('/dashboard/organization-profile/organization-members', locale)}
          className={`rounded-md border px-4 py-2 text-sm font-medium transition-colors ${
            isMembersPage
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-border bg-background text-foreground hover:bg-muted'
          }`}
        >
          Members
        </Link>
      </div>
    </nav>
  );
}
