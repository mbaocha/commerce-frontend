'use client';

import { useState } from 'react';

// Mock dashboard header component
const DashboardHeader = ({ menu }: { menu: Array<{ href: string; label: string }> }) => {
  const [activeMenu, setActiveMenu] = useState('home');

  return (
    <div className="flex items-center space-x-8">
      <div className="flex items-center space-x-2">
        <div className="w-8 h-8 bg-primary rounded-lg flex items-center justify-center">
          <span className="text-primary-foreground font-bold text-sm">B</span>
        </div>
        <span className="font-semibold text-lg">BusinessApp</span>
      </div>
      
      <nav className="hidden md:flex items-center space-x-6">
        {menu.map((item) => (
          <a
            key={item.href}
            href={item.href}
            onClick={(e) => {
              e.preventDefault();
              setActiveMenu(item.href);
            }}
            className={`px-3 py-2 rounded-md text-sm font-medium transition-colors ${
              activeMenu === item.href
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground hover:bg-muted'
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
    <h1 className="text-3xl font-bold text-foreground mb-2">{title}</h1>
    <p className="text-muted-foreground">{description}</p>
  </div>
);

// Mock message state component
const MessageState = ({ 
  icon, 
  title, 
  description, 
  button 
}: { 
  icon: React.ReactNode; 
  title: string; 
  description: string; 
  button: React.ReactNode; 
}) => (
  <div className="text-center py-12">
    <div className="mx-auto w-16 h-16 bg-muted rounded-full flex items-center justify-center mb-6">
      {icon}
    </div>
    <h2 className="text-2xl font-semibold text-foreground mb-4">{title}</h2>
    <p className="text-muted-foreground mb-8 max-w-md mx-auto">{description}</p>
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
                className="w-8 h-8 text-muted-foreground"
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
                  Want more features using the same stack? Try{' '}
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
