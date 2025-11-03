'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useParams } from 'next/navigation';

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
    if (isMembersPage) return null;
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
        <div className="flex space-x-1 bg-muted p-1 rounded-lg w-fit">
          {sections.map(section => {
            const isActive = !isMembersPage && activeSection === section;
            const href = getI18nPath('/business-dashboard', locale) + 
              (section !== 'dashboard' ? `?section=${section}` : '');
            
            return (
              <Link
                key={section}
                href={href}
                className={`px-4 py-2 rounded-md text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {section[0].toUpperCase() + section.slice(1)}
              </Link>
            );
          })}
        </div>

        {/* Members button - right side */}
        <Link
          href={getI18nPath('/dashboard/organization-profile/organization-members', locale)}
          className={`px-4 py-2 rounded-md text-sm font-medium transition-colors border ${
            isMembersPage
              ? 'bg-primary text-primary-foreground border-primary'
              : 'bg-background text-foreground border-border hover:bg-muted'
          }`}
        >
          Members
        </Link>
      </div>
    </nav>
  );
}

