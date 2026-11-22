'use client';

import Link from 'next/link';
import { useParams, usePathname, useSearchParams } from 'next/navigation';

import { getI18nPath } from '@/utils/Helpers';

export function DashboardNavigationTabs() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const params = useParams();
  const locale = params.locale as string;

  const isMembersPage = pathname?.includes('/organization-profile/organization-members');
  const isBusinessDashboard = pathname?.includes('/business-dashboard');

  // Sections for Business Dashboard
  const sections = ['dashboard', 'payments', 'reports', 'settings'] as const;

  // Get active section from URL if on business dashboard
  const getActiveSection = () => {
    if (isMembersPage) {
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
    <nav className="mb-8">
      <div className="flex items-center justify-between">
        {/* Dashboard tabs - left side */}
        <div className="flex w-fit space-x-1 rounded-lg bg-muted p-1">
          {sections.map((section) => {
            const isActive = !isMembersPage && activeSection === section;
            const href = getI18nPath('/business-dashboard', locale)
              + (section !== 'dashboard' ? `?section=${section}` : '');

            return (
              <Link
                key={section}
                href={href}
                className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${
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

        {/* Members button - right side */}
        <Link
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
