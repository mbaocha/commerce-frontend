'use client';

import React from 'react';
import MainLayout from '@/components/layout/MainLayout';

// If you already have a settings page content, import and render it here.
// Example:
// import SettingsContent from '@/features/settings/SettingsContent';

export default function SettingsPage2() {
  const content = (
    <section className="rounded-2xl border border-gray-200 dark:border-zinc-800 bg-white/90 dark:bg-zinc-900/60 shadow-sm backdrop-blur-lg p-6 md:p-8">
      <h3 className="text-lg font-semibold mb-6 text-gray-800 dark:text-gray-200">Profile</h3>

      {/* Replace the mock form below with your existing settings forms/components */}
      <form className="space-y-6 max-w-2xl">
        <div>
          <label className="block text-sm font-medium mb-2 text-gray-700 dark:text-gray-300">What best describes you?</label>
          <div className="flex gap-6">
            <label className="flex items-center gap-2">
              <input type="radio" name="type" className="text-blue-600 focus:ring-blue-500" />
              <span>Individual / Sole Trader</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="type" defaultChecked className="text-blue-600 focus:ring-blue-500" />
              <span>Company / Business</span>
            </label>
          </div>
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Business Name</label>
          <input type="text" defaultValue="Test Business" className="w-full border border-gray-300 dark:border-zinc-700 rounded-lg px-3 py-2 bg-white/50 dark:bg-zinc-800/40 focus:outline-none focus:ring-2 focus:ring-blue-500" />
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Service Category</label>
          <select className="w-full border border-gray-300 dark:border-zinc-700 rounded-lg px-3 py-2 bg-white/50 dark:bg-zinc-800/40 focus:ring-2 focus:ring-blue-500">
            <option>Hospitality & Accommodation</option>
            <option>Beauty & Wellness</option>
            <option>Food & Beverages</option>
            <option>Health & Fitness</option>
          </select>
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Country</label>
          <select className="w-full border border-gray-300 dark:border-zinc-700 rounded-lg px-3 py-2 bg-white/50 dark:bg-zinc-800/40 focus:ring-2 focus:ring-blue-500">
            <option>🇬🇧 United Kingdom</option>
            <option>🇳🇬 Nigeria</option>
            <option>🇰🇪 Kenya</option>
            <option>🇿🇦 South Africa</option>
          </select>
          <p className="text-xs text-gray-500 mt-1">Supported countries are expanding — more regions will be added soon.</p>
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Business Phone</label>
          <input type="text" defaultValue="+447440066887" className="w-full border border-gray-300 dark:border-zinc-700 rounded-lg px-3 py-2 bg-white/50 dark:bg-zinc-800/40 focus:ring-2 focus:ring-blue-500" />
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Tell us about your business</label>
          <textarea rows={3} className="w-full border border-gray-300 dark:border-zinc-700 rounded-lg px-3 py-2 bg-white/50 dark:bg-zinc-800/40 focus:ring-2 focus:ring-blue-500">Automated onboarding test business description.</textarea>
          <p className="text-xs text-gray-500 mt-1">
            This will be the first message customers see when they reach you on WhatsApp. Keep it short and friendly.
          </p>
        </div>

        <div className="pt-4">
          <button type="submit" className="rounded-md bg-gradient-to-r from-blue-600 to-indigo-600 text-white px-5 py-2 font-medium hover:shadow-[0_0_10px_rgba(37,99,235,0.25)]">
            Save Changes
          </button>
        </div>
      </form>
    </section>
  );

  return (
    <MainLayout title="Settings">{content}</MainLayout>
  );
}
