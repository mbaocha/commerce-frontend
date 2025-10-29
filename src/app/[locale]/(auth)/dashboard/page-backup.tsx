'use client';

import { useState } from 'react';

// TypeScript interfaces
interface FormData {
  businessName: string;
  businessCategory: string;
  businessAddress: string;
  businessPhone: string;
  businessAbout: string;
}

const DashboardIndexPage = () => {
  // Simple state management
  const [formData, setFormData] = useState<FormData>({
    businessName: '',
    businessCategory: '',
    businessAddress: '',
    businessPhone: '',
    businessAbout: '',
  });

  const [isLoading, setIsLoading] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  // Simple test component
  return (
    <div className="min-h-screen p-6">
      <h1 className="text-2xl font-bold mb-6">Dashboard Test</h1>
      
      <div className="bg-white rounded-lg shadow p-6">
        <h2 className="text-xl font-semibold mb-4">Step 1: Complete Organization Profile</h2>
        
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium mb-1">Business Name</label>
            <input
              type="text"
              placeholder="e.g. Glow & Go Hair Studio"
              value={formData.businessName}
              onChange={(e) => setFormData(prev => ({ ...prev, businessName: e.target.value }))}
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
          
          <div>
            <label className="block text-sm font-medium mb-1">Business Category</label>
            <select
              value={formData.businessCategory}
              onChange={(e) => setFormData(prev => ({ ...prev, businessCategory: e.target.value }))}
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">Select Category</option>
              <option value="Salon">Salon</option>
              <option value="Clinic">Clinic</option>
              <option value="Spa">Spa</option>
              <option value="Barbershop">Barbershop</option>
              <option value="Other">Other</option>
            </select>
          </div>
          
          <div>
            <label className="block text-sm font-medium mb-1">Business Address</label>
            <input
              type="text"
              placeholder="e.g. 12B Park Avenue, London"
              value={formData.businessAddress}
              onChange={(e) => setFormData(prev => ({ ...prev, businessAddress: e.target.value }))}
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
          
          <div>
            <label className="block text-sm font-medium mb-1">Contact Phone</label>
            <input
              type="text"
              placeholder="+44 7123 456 789"
              value={formData.businessPhone}
              onChange={(e) => setFormData(prev => ({ ...prev, businessPhone: e.target.value }))}
              className="w-full \x-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
          
          <div>
            <label className="block text-sm font-medium mb-1">About the Business</label>
            <textarea
              rows={4}
              placeholder="Briefly describe what your business offers..."
              value={formData.businessAbout}
              onChange={(e) => setFormData(prev => ({ ...prev, businessAbout: e.target.value }))}
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
        </div>
        
        <div className="mt-6">
          <button 
            onClick={() => {
              setIsLoading(true);
              setSaveStatus('saving');
              // Simulate save
              setTimeout(() => {
                setIsLoading(false);
                setSaveStatus('saved');
              }, 1000);
            }}
            disabled={isLoading}
            className="bg-blue-600 text-white px-4 py-2 rounded-md hover:bg-blue-700 disabled:opacity-50"
          >
            {isLoading ? 'Saving...' : 'Save & Continue'}
          </button>
          
          {saveStatus === 'saved' && (
            <div className="mt-2 text-green-600">✅ Profile saved successfully</div>
          )}
        </div>
      </div>
    </div>
  );
};

export default DashboardIndexPage;
