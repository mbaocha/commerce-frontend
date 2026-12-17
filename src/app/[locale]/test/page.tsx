'use client';

import { useState } from 'react';

// Import the dashboard component (we'll need to extract it)
// For now, let's create a simplified version to test the layout

export default function Test() {
  const [currentStep, setCurrentStep] = useState('profile');

  const steps = [
    { id: 'profile', label: '1. Profile' },
    { id: 'services', label: '2. Services' },
    { id: 'availability', label: '3. Availability' },
    { id: 'whatsapp', label: '4. WhatsApp' },
    { id: 'payments', label: '5. Payments' },
    { id: 'faq', label: '6. Knowledge Base' },
  ];

  return (
    <div className="min-h-screen bg-background">
      <div className="container mx-auto px-4 py-8">
        <div className="mx-auto max-w-4xl">
          <h1 className="mb-8 text-3xl font-bold text-foreground">Dashboard Test Page</h1>

          {/* Step Navigation */}
          <div className="mb-8">
            <div className="mb-4 flex flex-wrap gap-2">
              {steps.map(step => (
                <button
                  type="button"
                  key={step.id}
                  onClick={() => setCurrentStep(step.id)}
                  className={`rounded-lg px-4 py-2 text-sm font-medium transition-colors ${
                    currentStep === step.id
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-muted-foreground hover:bg-muted/80'
                  }`}
                >
                  {step.label}
                </button>
              ))}
            </div>
          </div>

          {/* Test Content */}
          <div className="space-y-6">
            <div className="rounded-lg border border-border bg-card p-6">
              <h2 className="mb-4 text-xl font-semibold text-card-foreground">
                Current Step:
                {currentStep}
              </h2>
              <p className="text-muted-foreground">
                This is a test page to preview the dashboard layout without authentication.
                You can navigate between different steps to see how the dashboard will look.
              </p>
            </div>

            {/* Sample Dashboard Content */}
            <div className="rounded-lg border border-border bg-card p-6">
              <h3 className="mb-4 text-lg font-semibold text-card-foreground">Sample Dashboard Content</h3>

              {/* Business Hours Sample */}
              <div className="mb-6">
                <h4 className="mb-3 text-base font-medium text-card-foreground">Business Hours</h4>
                <div className="space-y-2">
                  {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map(day => (
                    <div key={day} className="flex items-center justify-between rounded bg-muted px-3 py-2">
                      <span className="text-sm font-medium">{day}</span>
                      <span className="text-sm text-muted-foreground">9:00 AM - 5:00 PM</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Holidays Sample */}
              <div className="mb-6">
                <h4 className="mb-3 text-base font-medium text-card-foreground">Special Closures & Holidays</h4>
                <div className="space-y-2">
                  {[
                    { date: '2024-12-25', notes: 'Christmas Day' },
                    { date: '2025-01-01', notes: 'New Year\'s Day' },
                    { date: '2025-07-04', notes: 'Independence Day' },
                  ].map(holiday => (
                    <div key={JSON.stringify(holiday)} className="flex items-center justify-between rounded bg-muted px-3 py-2">
                      <span className="text-sm font-medium">{holiday.date}</span>
                      <span className="text-sm text-muted-foreground">{holiday.notes}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Services Sample */}
              <div>
                <h4 className="mb-3 text-base font-medium text-card-foreground">Services</h4>
                <div className="space-y-2">
                  {[
                    { name: 'Haircut', price: '$25', duration: '30 min' },
                    { name: 'Hair Color', price: '$80', duration: '2 hours' },
                    { name: 'Manicure', price: '$35', duration: '45 min' },
                  ].map(service => (
                    <div key={JSON.stringify(service)} className="flex items-center justify-between rounded bg-muted px-3 py-2">
                      <div>
                        <span className="text-sm font-medium">{service.name}</span>
                        <span className="ml-2 text-sm text-muted-foreground">
                          (
                          {service.duration}
                          )
                        </span>
                      </div>
                      <span className="text-sm font-medium">{service.price}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Navigation Help */}
            <div className="rounded-lg border border-blue-200 bg-blue-50 p-4">
              <h4 className="mb-2 text-sm font-medium text-blue-900">Test Navigation</h4>
              <p className="text-sm text-blue-700">
                Use the step buttons above to navigate between different sections of the dashboard.
                This helps you preview how the actual dashboard will look and function.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
