'use client';

import { useState } from 'react';

// Mock dashboard header component
const DashboardHeader = ({ menu }: { menu: Array<{ href: string; label: string }> }) => {
  const [activeMenu, setActiveMenu] = useState('home');

  return (
    <div className="flex items-center space-x-8">
      <div className="flex items-center space-x-2">
        <div className="flex size-8 items-center justify-center rounded-lg bg-primary">
          <span className="text-sm font-bold text-primary-foreground">B</span>
        </div>
        <span className="text-lg font-semibold">BusinessApp</span>
      </div>

      <nav className="hidden items-center space-x-6 md:flex">
        {menu.map(item => (
          <a
            key={item.href}
            href={item.href}
            onClick={(e) => {
              e.preventDefault();
              setActiveMenu(item.href);
            }}
            className={`rounded-md px-3 py-2 text-sm font-medium transition-colors ${
              activeMenu === item.href
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            {item.label}
          </a>
        ))}
      </nav>
    </div>
  );
};

// Mock title bar component
const TitleBar = ({ title, description }: { title: string; description: string }) => (
  <div className="mb-8">
    <h1 className="mb-2 text-3xl font-bold text-foreground">{title}</h1>
    <p className="text-muted-foreground">{description}</p>
  </div>
);

// Mock message state component
const MessageState = ({
  icon,
  title,
  description,
  button,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  button: React.ReactNode;
}) => (
  <div className="py-12 text-center">
    <div className="mx-auto mb-6 flex size-16 items-center justify-center rounded-full bg-muted">
      {icon}
    </div>
    <h2 className="mb-4 text-2xl font-semibold text-foreground">{title}</h2>
    <p className="mx-auto mb-8 max-w-md text-muted-foreground">{description}</p>
    {button}
  </div>
);

const DashboardPreviewPage = () => {
  const menu = [
    { href: '/dashboard', label: 'Home' },
    { href: '/dashboard/members', label: 'Members' },
    { href: '/dashboard/settings', label: 'Settings' },
  ];

  return (
    <>
      {/* Dashboard Header */}
      <div className="shadow-md">
        <div className="mx-auto flex max-w-screen-xl items-center justify-between px-3 py-4">
          <DashboardHeader menu={menu} />
        </div>
      </div>

      {/* Dashboard Content */}
      <div className="min-h-[calc(100vh-72px)] bg-muted">
        <div className="mx-auto max-w-screen-xl px-3 pb-16 pt-6">
          <TitleBar
            title="Dashboard"
            description="Welcome to your dashboard"
          />

          <MessageState
            icon={(
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-8 text-muted-foreground"
              >
                <path d="M0 0h24v24H0z" stroke="none" />
                <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3M12 12l8-4.5M12 12v9M12 12L4 7.5" />
              </svg>
            )}
            title="Let's get started"
            description="You can customize this page by editing the file at dashboard/page.tsx"
            button={(
              <>
                <div className="mt-2 text-xs font-light text-muted-foreground">
                  Want more features using the same stack? Try
                  {' '}
                  <a
                    className="text-blue-500 hover:text-blue-600"
                    href="https://nextjs-boilerplate.com/pro-saas-starter-kit"
                  >
                    Next.js Boilerplate SaaS
                  </a>
                  .
                </div>

                <div className="mt-7">
                  <div className="flex items-center justify-center space-x-4 text-xs text-muted-foreground">
                    <span>Powered by Next.js</span>
                    <span>•</span>
                    <span>TypeScript</span>
                    <span>•</span>
                    <span>Tailwind CSS</span>
                  </div>
                </div>
              </>
            )}
          />
        </div>
      </div>
    </>
  );
};

export default DashboardPreviewPage;
