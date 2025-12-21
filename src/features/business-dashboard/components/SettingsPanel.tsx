'use client';

import React, { useEffect, useMemo, useState } from 'react';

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
import { getBusinessTypeForOrg } from '@/utils/businessType';

import type { SettingsTab } from '../business-dashboard.types';

type SettingsPanelProps = {
  className?: string;
  activeTab: SettingsTab;
  onSelectTab: (tab: SettingsTab) => void;
};

const DEFAULT_CONTAINER_CLASSES = 'flex space-x-6 relative z-10 bg-card border border-border rounded-xl p-6 shadow-xl';

export function SettingsPanel({ className, activeTab, onSelectTab }: SettingsPanelProps) {
  const [businessCategoryId, setBusinessCategoryId] = useState<string | null>(null);
  const [availabilitySettings, setAvailabilitySettings] = useState<any>(null);
  const [isLoadingCategory, setIsLoadingCategory] = useState(true);
  const [hasMissingCanonicals, setHasMissingCanonicals] = useState(false);

  useEffect(() => {
    let isMounted = true;

    const loadData = async () => {
      try {
        const [
          { loadOrganization },
          { hasHotelSettings },
          { loadServices },
        ] = await Promise.all([
          import('@/app/actions/organization'),
          import('@/app/actions/availability-settings'),
          import('@/app/actions/services'),
        ]);

        // Load business category
        const orgResult = await loadOrganization();
        if (isMounted && orgResult.success && orgResult.data) {
          if (orgResult.data.businessCategoryId) {
            setBusinessCategoryId(orgResult.data.businessCategoryId);
          }
        }

        // Check if hotel_settings exists
        const hotelSettingsResult = await hasHotelSettings();
        if (isMounted && hotelSettingsResult.success) {
          setAvailabilitySettings(hotelSettingsResult.hasHotelSettings ? { config: { hotel_settings: {} } } : null);
        }

        // Detect services missing canonicals (only for service businesses)
        const derivedType = getBusinessTypeForOrg({
          businessCategoryId: orgResult?.data?.businessCategoryId ?? null,
        });
        if (derivedType === 'services') {
          const servicesResult = await loadServices();
          if (isMounted && servicesResult.success && Array.isArray(servicesResult.data)) {
            const missing = servicesResult.data.some(
              (svc: any) => !svc.canonicalKey || String(svc.canonicalKey).trim() === '',
            );
            setHasMissingCanonicals(missing);
          }
        } else {
          setHasMissingCanonicals(false);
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

  const blockAdvancedConfig = derivedBusinessType === 'services' && hasMissingCanonicals;

  const availabilityContent = useMemo(() => {
    if (blockAdvancedConfig) {
      return (
        <div className="rounded-md border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
          Map all services to canonical families to enable availability configuration.
        </div>
      );
    }
    if (isHospitality) {
      return <HotelAvailabilityForm mode="settings" />;
    }
    return <GeneralAvailabilityForm mode="settings" />;
  }, [blockAdvancedConfig, isHospitality]);

  const guestRequirementsContent = useMemo(() => {
    if (blockAdvancedConfig) {
      return (
        <div className="rounded-md border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
          Map all services to canonical families to enable guest requirements.
        </div>
      );
    }
    return <GuestRequirementsForm mode="settings" />;
  }, [blockAdvancedConfig]);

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
        {blockAdvancedConfig && (
          <div className="mb-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
            <div className="font-semibold">Resolve missing service types</div>
            <div>Some services are missing a service type. Availability, staff, and booking-related settings are disabled until all services are mapped.</div>
          </div>
        )}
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
                  {availabilityContent}
                </div>
                {hasHotelSettings && (
                  <div className={activeTab === 'guest-requirements' ? '' : 'hidden'}>
                    {guestRequirementsContent}
                  </div>
                )}
                <div className={activeTab === 'billing-subscription' ? '' : 'hidden'}>
                  <PaymentMethodsForm mode="settings" />
                </div>
                <div className={activeTab === 'payment-options' ? '' : 'hidden'}>
                  <PaymentOptionsForm />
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
