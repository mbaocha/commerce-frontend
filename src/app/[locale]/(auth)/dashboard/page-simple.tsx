'use client';

import { useState } from 'react';

const DashboardIndexPage = () => {
  const [currentStep, setCurrentStep] = useState<string>('profile');

  return (
    <div className="min-h-screen p-6">
      <h1 className="text-2xl font-bold mb-6">Dashboard</h1>
      <p>Current step: {currentStep}</p>
      <button 
        onClick={() => setCurrentStep(currentStep === 'profile' ? 'services' : 'profile')}
        className="mt-4 bg-blue-600 text-white px-4 py-2 rounded-md"
      >
        Toggle Step
      </button>
    </div>
  );
};

export default DashboardIndexPage;
