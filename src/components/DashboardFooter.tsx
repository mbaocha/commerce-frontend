'use client';

export function DashboardFooter() {
  return (
    <footer className="mt-12 border-t border-border bg-card">
      <div className="mx-auto max-w-screen-xl px-3 py-8">
        <div className="grid grid-cols-1 gap-8 md:grid-cols-3">
          <div>
            <h4 className="mb-3 font-semibold text-foreground">Business Dashboard</h4>
            <p className="mb-2 text-sm text-muted-foreground">Manage your appointments, payments, and business operations in one place.</p>
            <p className="text-xs text-muted-foreground">© 2024 Your Business Name. All rights reserved.</p>
          </div>
          <div>
            <h4 className="mb-3 font-semibold text-foreground">Support</h4>
            <div className="space-y-2">
              <a href="mailto:support@dialogcart.com" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">support@dialogcart.com</a>
              <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Help Center</a>
              <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Documentation</a>
              <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">FAQ</a>
            </div>
          </div>
          <div>
            <h4 className="mb-3 font-semibold text-foreground">Legal & System</h4>
            <div className="space-y-2">
              <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Privacy Policy</a>
              <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Terms of Service</a>
              <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Cookie Policy</a>
              <div className="mt-3 text-xs text-muted-foreground">
                <p>Version 1.2.3</p>
                <p>
                  Last updated:
                  {typeof window !== 'undefined' ? new Date().toISOString().split('T')[0] : ''}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
}
