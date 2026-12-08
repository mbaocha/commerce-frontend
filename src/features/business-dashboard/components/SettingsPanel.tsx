'use client';

import React, { useEffect, useMemo, useState } from 'react';

import { isTemplateFreeServiceCategory } from '@/config/globalConfig';
import FAQsForm from '@/features/onboarding/FAQsForm';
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

        const [orgResult, hotelSettingsResult, servicesResult] = await Promise.all([
          loadOrganization(),
          hasHotelSettings(),
          loadServices(),
        ]);

        if (isMounted && orgResult.success && orgResult.data?.businessCategoryId) {
          setBusinessCategoryId(orgResult.data.businessCategoryId);
        }

        if (isMounted && hotelSettingsResult.success) {
          setAvailabilitySettings(hotelSettingsResult.hasHotelSettings ? { config: { hotel_settings: {} } } : null);
        }

        const derivedType = getBusinessTypeForOrg({
          businessCategoryId: orgResult?.data?.businessCategoryId ?? null,
        });
        if (isMounted) {
          if (derivedType === 'services' && servicesResult.success && Array.isArray(servicesResult.data)) {
            const missing = servicesResult.data.some(
              (svc: any) => !svc.canonicalKey || String(svc.canonicalKey).trim() === '',
            );
            setHasMissingCanonicals(missing);
          } else {
            setHasMissingCanonicals(false);
          }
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

  const blockAdvancedConfig = derivedBusinessType === 'services'
    && !isTemplateFreeServiceCategory(businessCategoryId)
    && hasMissingCanonicals;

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
                {activeTab === 'profile' && <ProfileForm mode="settings" />}
                {activeTab === 'services' && (
                  isHospitality
                    ? (
                        <div className="space-y-8">
                          <RoomTypeForm mode="settings" />
                          <RoomExtrasForm mode="settings" />
                        </div>
                      )
                    : <ServicesForm mode="settings" />
                )}
                {activeTab === 'availability' && availabilityContent}
                {activeTab === 'guest-requirements' && hasHotelSettings && guestRequirementsContent}
                {activeTab === 'billing-subscription' && <PaymentMethodsForm mode="settings" />}
                {activeTab === 'payment-options' && <PaymentOptionsForm />}
                {activeTab === 'stripe-connect' && <PayoutsForm />}
                {activeTab === 'faqs' && <FAQsForm mode="settings" businessCategoryId={businessCategoryId} />}
              </>
            )}
      </div>
    </div>
  );
}

export default SettingsPanel;
