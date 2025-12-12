'use client';

import React, { useEffect, useState } from 'react';

import FAQsForm from '@/features/onboarding/FAQsForm';
import GeneralAvailabilityForm from '@/features/onboarding/GeneralAvailabilityForm';
import GuestRequirementsForm from '@/features/onboarding/GuestRequirementsForm';
import HotelAvailabilityForm from '@/features/onboarding/HotelAvailabilityForm';
import PaymentMethodsForm from '@/features/onboarding/PaymentMethodsForm';
import PaymentOptionsForm from '@/features/onboarding/PaymentOptionsForm';
import ProfileForm from '@/features/onboarding/ProfileForm';
import RoomExtrasForm from '@/features/onboarding/RoomExtrasForm';
import RoomTypeForm from '@/features/onboarding/RoomTypeForm';
import ServicesForm from '@/features/onboarding/ServicesForm';

import type { SettingsTab } from '../business-dashboard.types';

type SettingsPanelProps = {
  className?: string;
  activeTab: SettingsTab;
  onSelectTab: (tab: SettingsTab) => void;
};

const DEFAULT_CONTAINER_CLASSES = 'flex space-x-6 relative z-10 bg-card border border-border rounded-xl p-6 shadow-xl';

export function SettingsPanel({ className, activeTab, onSelectTab }: SettingsPanelProps) {
  const [businessCategory, setBusinessCategory] = useState<string | null>(null);
  const [availabilitySettings, setAvailabilitySettings] = useState<any>(null);
  const [isLoadingCategory, setIsLoadingCategory] = useState(true);

  useEffect(() => {
    let isMounted = true;

    const loadData = async () => {
      try {
        const [
          { loadOrganization },
          { hasHotelSettings },
        ] = await Promise.all([
          import('@/app/actions/organization'),
          import('@/app/actions/availability-settings'),
        ]);

        // Load business category
        const orgResult = await loadOrganization();
        if (isMounted && orgResult.success && orgResult.data?.businessCategory) {
          setBusinessCategory(orgResult.data.businessCategory);
          console.log('[SettingsPanel] Loaded business category:', orgResult.data.businessCategory);
        }

        // Check if hotel_settings exists
        const hotelSettingsResult = await hasHotelSettings();
        if (isMounted && hotelSettingsResult.success) {
          setAvailabilitySettings(hotelSettingsResult.hasHotelSettings ? { config: { hotel_settings: {} } } : null);
        }
      } catch (error) {
        console.error('[SettingsPanel] Error loading data:', error);
      } finally {
        if (isMounted) {
          setIsLoadingCategory(false);
        }
      }
    };

    loadData();

    return () => {
      isMounted = false;
    };
  }, []);

  const isHospitality = businessCategory
    ? businessCategory.toLowerCase().includes('hospitality')
    || businessCategory.toLowerCase().includes('accommodation')
    : false;

  // Check if hotel_settings exists (more accurate than just category)
  const hasHotelSettings = availabilitySettings?.config?.hotel_settings !== undefined;

  return (
    <div className={className ?? DEFAULT_CONTAINER_CLASSES}>
      <div className="w-64 rounded-lg border border-border bg-card p-4">
        <h3 className="mb-4 text-lg font-semibold text-foreground">Settings</h3>
        <nav className="space-y-2">
          {([
            'profile',
            'services',
            'availability',
            ...(hasHotelSettings ? ['guest-requirements'] : []),
            'billing-subscription',
            'payment-options',
            'faqs',
          ] as SettingsTab[]).map(tab => (
            <button
              key={tab}
              onClick={() => onSelectTab(tab)}
              className={`w-full rounded-md px-3 py-2 text-left text-sm ${
                activeTab === tab
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              {tab === 'faqs'
                ? 'FAQ Setup'
                : tab === 'guest-requirements'
                  ? 'Guest Requirements'
                  : tab === 'billing-subscription'
                    ? 'Billing & Subscription'
                    : tab === 'payment-options'
                      ? 'Payment Options'
                      : tab.replace(/-/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase())}
            </button>
          ))}
        </nav>
      </div>
      <div className="flex-1 rounded-lg border border-border bg-card p-6">
        {isLoadingCategory
          ? (
              <div className="py-8 text-center">
                <p className="text-muted-foreground">Loading...</p>
              </div>
            )
          : (
              <>
                <div className={activeTab === 'profile' ? '' : 'hidden'}>
                  <ProfileForm mode="settings" />
                </div>
                <div className={activeTab === 'services' ? '' : 'hidden'}>
                  {isHospitality
                    ? (
                        <div className="space-y-8">
                          <RoomTypeForm mode="settings" />
                          <RoomExtrasForm mode="settings" />
                        </div>
                      )
                    : (
                        <ServicesForm mode="settings" />
                      )}
                </div>
                <div className={activeTab === 'availability' ? '' : 'hidden'}>
                  {isHospitality
                    ? (
                        <HotelAvailabilityForm mode="settings" />
                      )
                    : (
                        <GeneralAvailabilityForm mode="settings" />
                      )}
                </div>
                {hasHotelSettings && (
                  <div className={activeTab === 'guest-requirements' ? '' : 'hidden'}>
                    <GuestRequirementsForm mode="settings" />
                  </div>
                )}
                <div className={activeTab === 'billing-subscription' ? '' : 'hidden'}>
                  <PaymentMethodsForm mode="settings" />
                </div>
                <div className={activeTab === 'payment-options' ? '' : 'hidden'}>
                  <PaymentOptionsForm mode="settings" />
                </div>
                <div className={activeTab === 'faqs' ? '' : 'hidden'}>
                  <FAQsForm mode="settings" />
                </div>
              </>
            )}
      </div>
    </div>
  );
}

export default SettingsPanel;
