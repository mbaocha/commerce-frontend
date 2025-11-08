'use client';

import { useState } from 'react';

const DashboardIndexPage = () => {
  const [currentStep, setCurrentStep] = useState<string>('profile');

  return (
    <div className="min-h-screen p-6">
      <h1 className="mb-6 text-2xl font-bold">Dashboard</h1>
      <p>
        Current step:
        {currentStep}
      </p>
      <button
        onClick={() => setCurrentStep(currentStep === 'profile' ? 'services' : 'profile')}
        className="mt-4 rounded-md bg-blue-600 px-4 py-2 text-white"
      >
        Toggle Step
      </button>
    </div>
  );
};

export default DashboardIndexPage;
