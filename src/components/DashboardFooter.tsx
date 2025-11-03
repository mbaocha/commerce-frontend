'use client';

export function DashboardFooter() {
  return (
    <footer className="border-t border-border bg-card mt-12">
      <div className="mx-auto max-w-screen-xl px-3 py-8">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
          <div>
            <h4 className="font-semibold text-foreground mb-3">Business Dashboard</h4>
            <p className="text-sm text-muted-foreground mb-2">Manage your appointments, payments, and business operations in one place.</p>
            <p className="text-xs text-muted-foreground">© 2024 Your Business Name. All rights reserved.</p>
          </div>
          <div>
            <h4 className="font-semibold text-foreground mb-3">Support</h4>
            <div className="space-y-2">
              <a href="mailto:support@dialogcart.com" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">support@dialogcart.com</a>
              <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Help Center</a>
              <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Documentation</a>
              <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">FAQ</a>
            </div>
          </div>
          <div>
            <h4 className="font-semibold text-foreground mb-3">Legal & System</h4>
            <div className="space-y-2">
              <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Privacy Policy</a>
              <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Terms of Service</a>
              <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Cookie Policy</a>
              <div className="text-xs text-muted-foreground mt-3">
                <p>Version 1.2.3</p>
                <p>Last updated: {typeof window !== 'undefined' ? new Date().toISOString().split('T')[0] : ''}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
}

