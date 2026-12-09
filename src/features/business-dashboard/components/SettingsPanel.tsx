'use client';

import { useAuth } from '@clerk/nextjs';
import React, { useEffect, useMemo, useState } from 'react';

import KnowledgeDocuments from '@/features/onboarding/KnowledgeDocuments';
import GeneralAvailabilityForm from '@/features/onboarding/GeneralAvailabilityForm';
import GuestRequirementsForm from '@/features/onboarding/GuestRequirementsForm';
import HotelAvailabilityForm from '@/features/onboarding/HotelAvailabilityForm';
import PaymentMethodsForm from '@/features/onboarding/PaymentMethodsForm';
import PaymentOptionsForm from '@/features/onboarding/PaymentOptionsForm';
import PayoutsForm from '@/features/onboarding/PayoutsForm';
import ProfileForm from '@/features/onboarding/ProfileForm';
import RoomExtrasForm from '@/features/onboarding/RoomExtrasForm';
import RoomTypeForm from '@/features/onboarding/RoomTypeForm';
import ServicesForm from '@/features/onboarding/ServicesForm';
import { getBusinessTypeForOrg } from '@/utils/businessType';

import BookingRequirementsEditor from './BookingRequirementsEditor';

import type { SettingsTab } from '../business-dashboard.types';

type SettingsPanelProps = {
  className?: string;
  activeTab: SettingsTab;
  onSelectTab: (tab: SettingsTab) => void;
};

const DEFAULT_CONTAINER_CLASSES = 'flex flex-col gap-4 lg:flex-row lg:gap-6 relative z-10 bg-card border border-border rounded-xl p-4 shadow-xl sm:p-6';

export function SettingsPanel({ className, activeTab, onSelectTab }: SettingsPanelProps) {
  const { orgId, userId } = useAuth();
  const [businessCategoryId, setBusinessCategoryId] = useState<string | null>(null);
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

        const [orgResult, hotelSettingsResult] = await Promise.all([
          loadOrganization(),
          hasHotelSettings(),
        ]);

        if (isMounted && orgResult.success && orgResult.data?.businessCategoryId) {
          setBusinessCategoryId(orgResult.data.businessCategoryId);
        }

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

  const derivedBusinessType = useMemo(
    () => getBusinessTypeForOrg({
      businessCategoryId,
    }),
    [businessCategoryId],
  );

  const isHospitality = useMemo(() => {
    return derivedBusinessType === 'reservations';
  }, [derivedBusinessType]);

  // Check if hotel_settings exists (more accurate than just category)
  const hasHotelSettings = availabilitySettings?.config?.hotel_settings !== undefined;

  return (
    <div className={className ?? DEFAULT_CONTAINER_CLASSES}>
      <div className="w-full shrink-0 rounded-lg lg:w-64 border border-border bg-card p-4">
        <h3 className="mb-4 text-lg font-semibold text-foreground">Settings</h3>
        <nav className="space-y-2">
          {([
            'profile',
            'services',
            'availability',
            ...(hasHotelSettings ? ['guest-requirements'] : []),
            'billing-subscription',
            'payment-options',
            'stripe-connect',
            'faqs',
          ] as SettingsTab[]).map(tab => (
            <button
              type="button"
              key={tab}
              onClick={() => onSelectTab(tab)}
              className={`w-full rounded-md px-3 py-2 text-left text-sm ${
                activeTab === tab
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              {tab === 'faqs'
                ? 'Knowledge Base'
                : tab === 'guest-requirements'
                  ? 'Guest Requirements'
                  : tab === 'billing-subscription'
                    ? 'Billing & Subscription'
                    : tab === 'payment-options'
                      ? 'Payment Options'
                      : tab === 'stripe-connect'
                        ? 'Payouts'
                        : tab.replace(/-/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase())}
            </button>
          ))}
        </nav>
      </div>
      <div className="min-w-0 flex-1 rounded-lg border border-border bg-card p-4 sm:p-6">
        {isLoadingCategory
          ? (
              <div className="py-8 text-center">
                <p className="text-muted-foreground">Loading...</p>
              </div>
            )
          : (
              <>
                {activeTab === 'profile' && (
                  <div className="space-y-6">
                    <ProfileForm key={JSON.stringify([userId, orgId])} mode="settings" />
                    {!isHospitality && <BookingRequirementsEditor key={JSON.stringify([userId, orgId])} />}
                  </div>
                )}
                {activeTab === 'services' && (
                  isHospitality
                    ? (
                        <div className="space-y-8">
                          <RoomTypeForm mode="settings" />
                          <RoomExtrasForm mode="settings" />
                        </div>
                      )
                    : <ServicesForm key={JSON.stringify([userId, orgId])} mode="settings" />
                )}
                {activeTab === 'availability' && (isHospitality ? <HotelAvailabilityForm mode="settings" /> : <GeneralAvailabilityForm mode="settings" />)}
                {activeTab === 'guest-requirements' && hasHotelSettings && <GuestRequirementsForm mode="settings" />}
                {activeTab === 'billing-subscription' && <PaymentMethodsForm mode="settings" />}
                {activeTab === 'payment-options' && <PaymentOptionsForm />}
                {activeTab === 'stripe-connect' && <PayoutsForm key={JSON.stringify([userId, orgId])} />}
                {activeTab === 'faqs' && <KnowledgeDocuments />}
              </>
            )}
      </div>
    </div>
  );
}

export default SettingsPanel;
