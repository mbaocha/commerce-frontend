'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

import { saveOnboardingStep } from '@/app/actions/organization';
import StripeEmbeddedOnboarding from '@/components/StripeEmbeddedOnboarding';
import { defaultConfig } from '@/config/defaults';
import { formatPrice, getCurrencyFromCountry, getCurrencySymbol, getPlanPriceConfig } from '@/utils/currency';

// TypeScript interfaces
type FormData = {
  businessType: 'individual' | 'company';
  businessName: string;
  firstName?: string; // For individuals
  lastName?: string; // For individuals
  businessCategory: string;
  businessPhone: string;
  businessAbout: string;
  country: string;
};

type Service = {
  name: string;
  role: string;
  price: string;
  duration: string;
  details: string;
  // Payment configuration fields
  reservationFee: string;
};

type Holiday = {
  date: string;
  notes: string;
};

type Staff = {
  name: string;
  role: string;
  workStart: string;
  workEnd: string;
  breakStart: string;
  breakEnd: string;
  available: boolean;
};

type Leave = {
  staff: string;
  startDate: string;
  endDate: string;
  notes: string;
};

const USE_BATCH_LOAD = true;

type DashboardIndexPageProps = {
  initialStep?: string | null;
};

const DashboardIndexPage = ({ initialStep: initialStepProp }: DashboardIndexPageProps) => {
  console.log('DashboardIndexPage component function called');
  const router = useRouter();

  // Test if useEffect works at all
  useEffect(() => {
    console.log('SIMPLE useEffect test - this should run immediately');
  }, []);

  // Unique component instance ID for debugging
  const componentId = useRef(Math.random().toString(36).substr(2, 9));

  // Request cache to prevent duplicate calls (persist across dev StrictMode remounts)
  const requestCache: Map<string, Promise<any>>
    = typeof window !== 'undefined'
      ? ((window as any).__onboardingRequestCache ||= new Map<string, Promise<any>>())
      : new Map<string, Promise<any>>();

  // Refs to prevent multiple concurrent operations
  const isSavingRef = useRef(false);
  const isLoadingDataRef = useRef(false);
  // Prevent duplicate payment return handling in dev/StrictMode
  const handledPaymentReturnRef = useRef(false);

  // State management
  // Check URL params first for payment return, then server-provided initialStepProp
  const getInitialStep = () => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search);
      const sessionId = urlParams.get('session_id');
      const step = urlParams.get('step');
      // If returning from payment with onboard step, go directly to onboard
      if (sessionId && step === 'onboard') {
        return 'onboard';
      }
    }
    return initialStepProp || 'profile';
  };
  const [currentStep, setCurrentStep] = useState<string>(getInitialStep());

  // Auto-redirect state for success tab
  const [redirectCountdown, setRedirectCountdown] = useState<number | null>(null);
  const [redirecting, setRedirecting] = useState(false);

  // Auto-redirect from success tab to FAQ setup
  useEffect(() => {
    if (currentStep === 'success' && !redirecting && redirectCountdown === null) {
      setRedirectCountdown(7); // Start with 7 seconds
    }
  }, [currentStep, redirecting, redirectCountdown]);

  // Countdown timer for auto-redirect
  useEffect(() => {
    if (redirectCountdown !== null && redirectCountdown > 0 && !redirecting) {
      const timer = setTimeout(() => {
        setRedirectCountdown((prev) => {
          if (prev !== null && prev <= 1) {
            setRedirecting(true);
            router.push('/business-dashboard?section=settings&tab=faqs');
            return 0;
          }
          return prev !== null ? prev - 1 : null;
        });
      }, 1000);

      return () => clearTimeout(timer);
    }
  }, [redirectCountdown, redirecting, router]);

  // Authoritative step from server; used to enforce back-navigation rule
  const [serverOnboardingStep, setServerOnboardingStep] = useState<string>('');
  const [formData, setFormData] = useState<FormData>({
    businessType: 'company', // 'individual' or 'company'
    businessName: '',
    firstName: '',
    lastName: '',
    businessCategory: '',
    businessPhone: '',
    businessAbout: '',
    country: 'GB',
  });

  // Debug form data changes
  useEffect(() => {
    console.log('Form data changed:', formData);
    console.log('Form data values:', {
      businessName: formData.businessName,
      businessCategory: formData.businessCategory,
      businessPhone: formData.businessPhone,
      businessAbout: formData.businessAbout,
    });
  }, [formData]);

  // Debug current step
  useEffect(() => {
    console.log('Current step changed:', currentStep);
  }, [currentStep]);

  // Test useEffect to see if useEffect works at all
  useEffect(() => {
    console.log('Test useEffect running');
  }, []);

  // Reusable onboarding forms (shared with settings)
  const ProfileForm = require('@/features/onboarding/ProfileForm').default;
  const ServicesForm = require('@/features/onboarding/ServicesForm').default;
  const RoomTypeForm = require('@/features/onboarding/RoomTypeForm').default;
  const RoomExtrasForm = require('@/features/onboarding/RoomExtrasForm').default;
  const GeneralAvailabilityForm = require('@/features/onboarding/GeneralAvailabilityForm').default;
  const HotelAvailabilityForm = require('@/features/onboarding/HotelAvailabilityForm').default;
  const [triggerHotelSave, setTriggerHotelSave] = useState<null | (() => void)>(null);
  const registerHotelSave = useCallback((fn: () => void) => setTriggerHotelSave(() => fn), []);
  const [triggerGeneralAvailabilitySave, setTriggerGeneralAvailabilitySave] = useState<null | (() => void)>(null);
  const registerGeneralAvailabilitySave = useCallback((fn: () => void) => setTriggerGeneralAvailabilitySave(() => fn), []);
  const [hotelAvailability, setHotelAvailability] = useState<any | null>(null);
  // Prevents rendering Stripe iframe until we pre-check completion
  const [stripePrechecked, setStripePrechecked] = useState(false);
  const FAQsForm = require('@/features/onboarding/FAQsForm').default;
  const PaymentMethodsForm = require('@/features/onboarding/PaymentMethodsForm').default;
  // Track hospitality room types in onboarding
  const [roomTypes, setRoomTypes] = useState<any[]>([]);
  const [roomExtras, setRoomExtras] = useState<any[]>([]);

  // Load room types from DB when category is hospitality
  useEffect(() => {
    let cancelled = false;
    async function loadRooms() {
      if (formData.businessCategory !== 'Hospitality & Accommodation') {
        return;
      }
      try {
        const { loadRoomTypes } = await import('@/app/actions/room-types');
        const res = await loadRoomTypes();
        if (!cancelled && res?.success) {
          setRoomTypes(res.data || []);
        }
      } catch (e) {
        console.error('[onboarding] failed to load room types', e);
      }
    }
    loadRooms();
    return () => {
      cancelled = true;
    };
  }, [formData.businessCategory]);

  useEffect(() => {
    let cancelled = false;
    async function loadExtras() {
      if (formData.businessCategory !== 'Hospitality & Accommodation') {
        setRoomExtras([]);
        return;
      }
      try {
        const { loadRoomExtras } = await import('@/app/actions/room-extras');
        const res = await loadRoomExtras();
        if (!cancelled && res?.success) {
          setRoomExtras(normaliseRoomExtras(res.data || []));
        }
      } catch (e) {
        console.error('[onboarding] failed to load room extras', e);
      }
    }
    void loadExtras();
    return () => {
      cancelled = true;
    };
  }, [formData.businessCategory]);

  const normaliseRoomExtras = useCallback((rows: any[]) => {
    return (rows || []).map((extra) => {
      const name = String(extra?.name ?? '').trim();

      let description: string | undefined;
      const rawDescription = extra?.description ?? extra?.Description;
      if (rawDescription !== undefined && rawDescription !== null) {
        const trimmed = String(rawDescription).trim();
        if (trimmed.length > 0) {
          description = trimmed;
        }
      }

      const price = Number(extra?.price ?? 0);
      const chargeType = (extra?.charge_type ?? extra?.chargeType ?? 'per_night') as 'per_night' | 'per_person' | 'one_time';
      const appliesToAll = Boolean(extra?.applies_to_all ?? extra?.appliesToAll);
      const rawRooms = extra?.applicable_rooms ?? extra?.applicableRooms ?? [];
      const applicableRooms = Array.isArray(rawRooms)
        ? rawRooms
          .map((value: any) => Number(value))
          .filter((value: number) => Number.isFinite(value))
        : [];
      const isActive = extra?.is_active ?? extra?.isActive ?? true;
      const meta = typeof extra?.meta === 'object' && extra?.meta !== null ? extra.meta : {};

      return {
        id: extra?.id ? Number(extra.id) : undefined,
        name,
        description,
        price,
        charge_type: chargeType,
        applies_to_all: appliesToAll,
        applicable_rooms: appliesToAll ? [] : applicableRooms,
        is_active: Boolean(isActive),
        meta,
      };
    });
  }, []);

  const mapRoomExtrasForSave = useCallback((extrasList: any[]) => {
    const normalised = normaliseRoomExtras(extrasList);
    return normalised.map(extra => ({
      id: extra.id,
      name: extra.name,
      description: extra.description,
      price: Number(extra.price ?? 0),
      charge_type: extra.charge_type,
      applies_to_all: extra.applies_to_all,
      applicable_rooms: extra.applies_to_all ? [] : extra.applicable_rooms,
      is_active: extra.is_active,
      meta: extra.meta || {},
    }));
  }, [normaliseRoomExtras]);

  // Load hotel availability JSON (always try; logs explain skips)
  useEffect(() => {
    let cancelled = false;
    async function loadAvail() {
      try {
        const category = formData.businessCategory;
        console.log('[availability.load] current businessCategory:', category);
        const { loadHotelAvailability } = await import('@/app/actions/hotel-availability');
        const res = await loadHotelAvailability();
        console.log('[availability.load] server response:', res);
        if (!cancelled && res?.success) {
          setHotelAvailability(res.data);
        }
      } catch (e) {
        console.error('[onboarding] failed to load hotel availability', e);
      }
    }
    loadAvail();
    return () => {
      cancelled = true;
    };
  }, [formData.businessCategory]);

  const [services, setServices] = useState<Service[]>([]);

  // Service form state
  const [showServiceForm, setShowServiceForm] = useState(false);
  const [editingServiceIndex, setEditingServiceIndex] = useState<number | null>(null);
  const [serviceForm, setServiceForm] = useState<Service>({
    name: '',
    role: '',
    price: '',
    duration: '',
    details: '',
    reservationFee: '',
  });

  // Staff form state
  const [showStaffForm, setShowStaffForm] = useState(false);
  const [editingStaffIndex, setEditingStaffIndex] = useState<number | null>(null);
  const [staffForm, setStaffForm] = useState<Staff>({
    name: '',
    role: '',
    workStart: '08:00',
    workEnd: '17:00',
    breakStart: '12:00',
    breakEnd: '13:00',
    available: true,
  });

  // Holiday form state
  const [showHolidayForm, setShowHolidayForm] = useState(false);
  const [editingHolidayIndex, setEditingHolidayIndex] = useState<number | null>(null);
  const [holidayForm, setHolidayForm] = useState<Holiday>({
    date: '',
    notes: '',
  });

  // Leave form state
  const [showLeaveForm, setShowLeaveForm] = useState(false);
  const [editingLeaveIndex, setEditingLeaveIndex] = useState<number | null>(null);
  const [leaveForm, setLeaveForm] = useState<Leave>({
    staff: '',
    startDate: '',
    endDate: '',
    notes: '',
  });

  // Dynamic data state
  const [businessHours, setBusinessHours] = useState<any[]>([]);
  const [bookingRules, setBookingRules] = useState<any>(null);
  const [holidays, setHolidays] = useState<Holiday[]>(defaultConfig.holidays);
  const [staff, setStaff] = useState<Staff[]>([]);
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [isBootstrapping, setIsBootstrapping] = useState(true);

  // Debug holidays state
  useEffect(() => {
    console.log('Holidays state changed:', holidays);
    console.log('Holidays length:', holidays.length);
  }, [holidays]);

  const [leaves, setLeaves] = useState<Leave[]>([
    { staff: 'Sarah', startDate: '2025-12-10', endDate: '2025-12-15', notes: 'Annual Leave' },
  ]);

  // Cancellation rules state
  const [cancellationRules, setCancellationRules] = useState({
    policy: 'free', // 'free', 'partial', 'none'
    timeLimit: 24, // hours
    refundPercentage: 50, // percentage for partial refund
    reschedulingPolicy: 'allowed', // 'allowed', 'timeLimit', 'notAllowed'
    reschedulingTimeLimit: 4, // hours before appointment
  });

  // Cancellation rules are now loaded from availability_settings (see useEffect above)
  // This separate loader is no longer needed

  // Step navigation with forward-only constraint (defined early for payment success handler)
  const steps = [
    { id: 'profile', label: '1. Profile' },
    { id: 'services', label: '2. Services' },
    { id: 'availability', label: '3. Availability' },
    { id: 'payments', label: '4. Billing' },
    { id: 'onboard', label: '5. Onboard' },
    { id: 'success', label: '6. Success' },
  ];

  const paymentsIndex = steps.findIndex(s => s.id === 'payments');
  const onboardIndex = steps.findIndex(s => s.id === 'onboard');
  const successIndex = steps.findIndex(s => s.id === 'success');

  const [minAllowedIndex, setMinAllowedIndex] = useState<number>(() => {
    const local = (typeof window !== 'undefined') ? window.localStorage.getItem('onboardingMinAllowedIndex') : null;
    const parsed = local ? Number.parseInt(local, 10) : 0;
    // If loaded current step is already beyond/on onboard, lock back navigation
    const initialIndex = steps.findIndex(s => s.id === (initialStepProp || 'profile'));
    if (initialIndex !== -1 && initialIndex >= successIndex) {
      return Math.max(parsed, successIndex);
    }
    return isNaN(parsed) ? 0 : parsed;
  });

  // Handle successful payment return from Stripe
  useEffect(() => {
    const handlePaymentSuccess = async () => {
      if (handledPaymentReturnRef.current) {
        return;
      }
      const urlParams = new URLSearchParams(window.location.search);
      const sessionId = urlParams.get('session_id');
      const step = urlParams.get('step');
      const selectedPlan = urlParams.get('plan');

      if (sessionId && step === 'onboard') {
        handledPaymentReturnRef.current = true;
        console.log('[onboarding] payment return detected', { sessionId, step, selectedPlan });
        // Persist selected plan if provided
        if (selectedPlan) {
          try {
            void fetch('/api/payments/save-plan', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ plan: selectedPlan }),
            }).then(async (res) => {
              const data = await res.json().catch(() => ({}));
              if (!res.ok) {
                console.error('[onboarding] save-plan API error', { status: res.status, data });
              } else {
                console.log('[onboarding] save-plan API ok', data);
              }
            }).catch((e) => {
              console.error('[onboarding] save-plan API fetch failed', e);
            });
          } catch (e) {
            console.error('[onboarding] save-plan API outer try/catch', e);
          }
        } else {
          console.warn('[onboarding] selectedPlan missing in URL; not saving');
        }

        // Clear the URL parameters to avoid sticky onboarding step on refresh
        const newUrl = window.location.pathname;
        window.history.replaceState({}, '', newUrl);

        // Persist and set the current step to onboard (not success)
        try {
          await saveOnboardingStep('onboard');
          if (typeof window !== 'undefined') {
            window.localStorage.setItem('currentOnboardingStep', 'onboard');
          }
        } catch (e) {
          console.error('[onboarding] failed to persist onboard step after payment return', e);
        }
        if (currentStep !== 'onboard') {
          setCurrentStep('onboard');
        }
        setServerOnboardingStep('onboard');
        // Lock back navigation at least to onboard once payment completed
        setMinAllowedIndex(prev => Math.max(prev, onboardIndex));
      }
    };

    void handlePaymentSuccess();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // Only run once on mount

  // FAQ state - template-based system
  const [faqTemplates, setFaqTemplates] = useState<any[]>([]);
  const [faqAnswers, setFaqAnswers] = useState<{ [key: number]: string }>({}); // templateId -> answer
  const [customFAQs, setCustomFAQs] = useState<Array<{ question: string; answer: string; category: string }>>([]);

  // FAQ accordion state
  const [expandedFAQs, setExpandedFAQs] = useState<{ [key: string]: boolean }>({});
  const [isLoading, setIsLoading] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  // Plan selection and payment state
  const [selectedPlan, setSelectedPlan] = useState<string>('');
  const [planError, setPlanError] = useState<string>('');

  // Helper function to cache requests
  const cachedRequest = async (key: string, requestFn: () => Promise<any>): Promise<any> => {
    if (requestCache.has(key)) {
      return requestCache.get(key)!;
    }

    const promise = requestFn();
    requestCache.set(key, promise);

    // Clear cache after request completes
    promise.finally(() => {
      requestCache.delete(key);
    });

    return promise;
  };

  // Load all data on component mount
  useEffect(() => {
    console.log(`Dashboard component mounted [${componentId.current}]`);
    let isMounted = true; // Flag to prevent state updates after unmount
    // Skip duplicate initial load on dev StrictMode remounts
    if (typeof window !== 'undefined' && (window as any).__onboardingInitialLoadDone) {
      console.log('[onboarding] Skipping duplicate initial load due to StrictMode remount');
      setIsLoadingData(false);
      setIsBootstrapping(false);
      return;
    }

    const loadData = async () => {
      console.log(`loadData: Starting data loading [${componentId.current}]`);
      console.log('Current loading states:', { isLoadingData, isLoadingDataRef: isLoadingDataRef.current });

      // Prevent multiple concurrent loads
      if (isLoadingData || isLoadingDataRef.current) {
        console.log('loadData: Skipping due to concurrent load');
        return;
      }

      isLoadingDataRef.current = true;
      try {
        setIsLoadingData(true);

        // Batch load short-circuit
        if (USE_BATCH_LOAD) {
          try {
            const res = await fetch('/api/onboarding/load', { method: 'GET' });
            const json = await res.json();
            if (json?.success) {
              const d = json.data || {};
              if (d.organization) {
                setFormData({
                  businessType: (d.organization.businessType as 'individual' | 'company') || 'company',
                  businessName: d.organization.businessName || '',
                  firstName: d.organization.firstName || '',
                  lastName: d.organization.lastName || '',
                  businessCategory: d.organization.businessCategory || '',
                  businessPhone: d.organization.businessPhone || '',
                  businessAbout: d.organization.businessAbout || '',
                  country: d.organization.country || 'GB',
                });
                // If no explicit step is in the URL, adopt server-sourced onboarding step
                // But don't override if payment success handler already set it
                try {
                  const urlStepParam = (typeof window !== 'undefined') ? new URLSearchParams(window.location.search).get('step') : null;
                  if (!urlStepParam && d.organization.currentOnboardingStep && !handledPaymentReturnRef.current) {
                    setCurrentStep(d.organization.currentOnboardingStep);
                    setServerOnboardingStep(d.organization.currentOnboardingStep);
                    if (typeof window !== 'undefined') {
                      window.localStorage.setItem('currentOnboardingStep', d.organization.currentOnboardingStep);
                    }
                  } else if (d.organization.currentOnboardingStep) {
                    setServerOnboardingStep(d.organization.currentOnboardingStep);
                  }
                  // Auto-reset back-lock if onboarding not completed and user hasn't reached onboard
                  const orgStep = (d.organization.currentOnboardingStep as string) || '';
                  const completedAt = d.organization.onboardingCompletedAt as Date | null | undefined;
                  const hasCompleted = !!completedAt;
                  const beforeOnboard = orgStep !== 'onboard' && orgStep !== 'success';
                  if (!hasCompleted && beforeOnboard) {
                    setMinAllowedIndex(0);
                    if (typeof window !== 'undefined') {
                      window.localStorage.removeItem('onboardingMinAllowedIndex');
                    }
                  }
                } catch {}
              }
              if (Array.isArray(d.businessHours)) {
                setBusinessHours(d.businessHours);
              }
              if (d.bookingRules) {
                setBookingRules(d.bookingRules);
              }
              if (Array.isArray(d.holidays)) {
                // Deduplicate holidays by date and notes
                const seen = new Set<string>();
                const uniqueHolidays = d.holidays.filter((holiday: any) => {
                  const key = `${holiday.date}-${holiday.notes || ''}`;
                  if (seen.has(key)) {
                    return false;
                  }
                  seen.add(key);
                  return true;
                });
                setHolidays(uniqueHolidays);
              }
              if (Array.isArray(d.staff)) {
                setStaff(d.staff);
              }
              if (Array.isArray(d.services)) {
                console.log('[onboarding.load] services from API len=', d.services.length);
                const loadedServices = d.services.map((service: any) => ({
                  id: service.id,
                  name: service.name,
                  role: service.role,
                  price: Number(service.price),
                  durationMinutes: service.durationMinutes,
                  details: service.details || '',
                }));
                console.log('[onboarding.load] mapped services len=', loadedServices.length, 'sample=', loadedServices[0]);
                setServices(loadedServices);
                console.log('[onboarding.load] state services set');
              }
              if (d.cancellationRules) {
                setCancellationRules(d.cancellationRules);
              }
              // FAQ data kept as is in forms
            }
          } finally {
            setIsBootstrapping(false);
            setIsLoadingData(false);
            isLoadingDataRef.current = false;
            if (typeof window !== 'undefined') {
              (window as any).__onboardingInitialLoadDone = true;
            }
          }
          return; // Skip legacy per-action loads
        }

        // Load organization data
        const orgResult = await cachedRequest('loadOrganization', async () => {
          const { loadOrganization } = await import('@/app/actions/organization');
          return loadOrganization();
        });

        if (!isMounted) {
          console.log('Component unmounted, skipping form data update');
          return; // Check if component is still mounted
        }

        if (orgResult.success && orgResult.data) {
          console.log('Setting form data from organization:', orgResult.data);
          const newFormData = {
            businessType: (orgResult.data.businessType as 'individual' | 'company') || 'company',
            businessName: orgResult.data.businessName || '',
            firstName: orgResult.data.firstName || '',
            lastName: orgResult.data.lastName || '',
            businessCategory: orgResult.data.businessCategory || '',
            businessPhone: orgResult.data.businessPhone || '',
            businessAbout: orgResult.data.businessAbout || '',
            country: orgResult.data.country || 'GB',
          };
          console.log('New form data:', newFormData);
          setFormData(newFormData);
          console.log('Form data set, triggering re-render');

          // Load saved Stripe Connect account ID if available
          if (orgResult.data.stripeConnectAccountId) {
            console.log('Found saved Stripe Connect account ID:', orgResult.data.stripeConnectAccountId);
            setStripeAccountId(orgResult.data.stripeConnectAccountId);
          }
        } else {
          console.log('No organization data found or failed to load');
        }

        // Load from consolidated availability_settings table
        const [availabilityResult, holidaysResult, staffResult, servicesResult] = await Promise.all([
          cachedRequest('loadAvailabilitySettings', async () => {
            const { loadAvailabilitySettingsAction } = await import('@/app/actions/availability-settings');
            return loadAvailabilitySettingsAction();
          }),
          cachedRequest('loadHolidays', async () => {
            const { loadHolidays } = await import('@/app/actions/holidays');
            return loadHolidays();
          }),
          cachedRequest('loadStaff', async () => {
            const { loadStaff } = await import('@/app/actions/staff');
            return loadStaff();
          }),
          cachedRequest('loadServices', async () => {
            const { loadServices } = await import('@/app/actions/services');
            return loadServices();
          }),
        ]);

        if (!isMounted) {
          return;
        } // Check if component is still mounted

        console.log('Availability settings result:', availabilityResult);
        console.log('Holidays result:', holidaysResult);
        console.log('Holidays result data:', holidaysResult?.data);
        console.log('Holidays result success:', holidaysResult?.success);
        console.log('Staff result:', staffResult);
        console.log('Services result:', servicesResult);

        // Set data from consolidated availability_settings
        if (availabilityResult.success && availabilityResult.data) {
          setBusinessHours(availabilityResult.data.businessHours || []);
          setBookingRules(availabilityResult.data.bookingRules || defaultConfig.bookingRules);
          setCancellationRules(availabilityResult.data.cancellationRules || {
            policy: 'free',
            timeLimit: 24,
            refundPercentage: 50,
            reschedulingPolicy: 'allowed',
            reschedulingTimeLimit: 4,
          });
        }

        if (holidaysResult.success) {
          console.log('Setting holidays data:', holidaysResult.data);
          // If server returns empty array, keep the default holidays
          if (holidaysResult.data && holidaysResult.data.length > 0) {
            // Deduplicate holidays by date and notes
            const seen = new Set<string>();
            const uniqueHolidays = holidaysResult.data.filter((holiday: any) => {
              const key = `${holiday.date}-${holiday.notes || ''}`;
              if (seen.has(key)) {
                return false;
              }
              seen.add(key);
              return true;
            });
            setHolidays(uniqueHolidays);
          } else {
            console.log('Server returned empty holidays, keeping default holidays');
            // Keep the default holidays that were already loaded
          }
        } else {
          console.log('Holidays result failed:', holidaysResult);
        }

        if (staffResult.success) {
          setStaff(staffResult.data || []);
        }

        if (servicesResult.success && servicesResult.data) {
          // Transform database format to component format
          const loadedServices = servicesResult.data.map((service: any) => ({
            name: service.name,
            role: service.role,
            price: service.price.toString(),
            duration: service.durationMinutes.toString(),
            details: service.details || '',
            reservationFee: service.price.toString(), // Default to full price
          }));
          setServices(loadedServices);
        }

        // Load FAQ templates and answers
        const businessCategory = formData.businessCategory || 'general';
        const [faqTemplatesResult, faqAnswersResult] = await Promise.all([
          cachedRequest('loadFAQTemplates', async () => {
            const { loadFAQTemplates } = await import('@/app/actions/faqs');
            return loadFAQTemplates(businessCategory);
          }),
          cachedRequest('loadFAQAnswers', async () => {
            const { loadFAQAnswers } = await import('@/app/actions/faqs');
            return loadFAQAnswers();
          }),
        ]);

        if (!isMounted) {
          return;
        } // Check if component is still mounted

        if (faqTemplatesResult.success) {
          setFaqTemplates(faqTemplatesResult.data || []);
        }

        if (faqAnswersResult.success && faqAnswersResult.data) {
          // Convert answers array to map for easy lookup
          const answersMap: { [key: number]: string } = {};
          const customFAQsList: Array<{ question: string; answer: string; category: string }> = [];

          faqAnswersResult.data.forEach((answer: any) => {
            if (answer.faqTemplateId) {
              // Template-based answer
              answersMap[answer.faqTemplateId] = answer.answer;
            } else {
              // Custom FAQ
              customFAQsList.push({
                question: answer.question,
                answer: answer.answer,
                category: answer.category || 'general',
              });
            }
          });

          setFaqAnswers(answersMap);
          if (customFAQsList.length > 0) {
            setCustomFAQs(customFAQsList);
          }
        }
      } catch (error) {
        console.error('Error loading data:', error);
        if (!isMounted) {
          return;
        } // Check if component is still mounted
        // On error, set empty arrays (data should exist in DB after organization save)
        setBusinessHours([]);
        setBookingRules(defaultConfig.bookingRules);
        setHolidays([]);
        setStaff([]);
        setFaqTemplates([]);
        setFaqAnswers({});
      } finally {
        if (isMounted) {
          console.log('Setting isLoadingData to false');
          setIsLoadingData(false);
          setIsBootstrapping(false);
        }
        isLoadingDataRef.current = false;
      }
    };

    loadData();

    // Cleanup function
    return () => {
      console.log(`Dashboard component unmounting [${componentId.current}]`);
      isMounted = false;
      isLoadingDataRef.current = false; // Reset the ref when component unmounts
    };
  }, []); // Empty dependency array to run only once on mount

  // Server Action integration
  const saveOrganization = async () => {
    // Prevent multiple concurrent saves
    if (isLoading || saveStatus === 'saving' || isSavingRef.current) {
      console.log('saveOrganization: Skipping due to concurrent save');
      return;
    }

    console.log(`saveOrganization: Starting save operation [${componentId.current}]`);
    console.log('saveOrganization: Current formData.country:', formData.country);
    console.log('saveOrganization: Current formData.businessCategory:', formData.businessCategory);
    isSavingRef.current = true;
    try {
      setIsLoading(true);
      setSaveStatus('saving');

      // Use a ref to get the latest formData value to avoid stale closure issues
      const currentFormData = formData;
      console.log('saveOrganization: Saving with country:', currentFormData.country || 'GB');
      console.log('saveOrganization: Saving with businessCategory:', currentFormData.businessCategory);

      const formDataToSend = new FormData();
      formDataToSend.append('businessType', currentFormData.businessType);
      formDataToSend.append('businessName', currentFormData.businessName);
      formDataToSend.append('firstName', currentFormData.firstName || '');
      formDataToSend.append('lastName', currentFormData.lastName || '');
      formDataToSend.append('businessCategory', currentFormData.businessCategory || '');
      formDataToSend.append('businessPhone', currentFormData.businessPhone);
      formDataToSend.append('businessAbout', currentFormData.businessAbout);
      formDataToSend.append('country', currentFormData.country || 'GB');

      console.log('[saveOrganization] Sending businessCategory to server:', formDataToSend.get('businessCategory'));
      const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
      const result = await saveOrgAction(formDataToSend);

      console.log('saveOrganization result:', result);

      if (result.success) {
        // Update form data with cleared fields from server
        if (result.data) {
          setFormData(prev => ({
            ...prev,
            businessName: result.data.businessName || '',
            firstName: result.data.firstName || '',
            lastName: result.data.lastName || '',
            country: result.data.country || prev.country || 'GB',
          }));
        }

        setSaveStatus('saved');
        setTimeout(() => {
          setSaveStatus('idle');
          goToNextStep(); // Navigate to next step after successful save
        }, 1000);
      } else {
        throw new Error(result.error);
      }
    } catch (error) {
      console.error('Error saving organization:', error);
      setSaveStatus('error');
    } finally {
      setIsLoading(false);
      isSavingRef.current = false;
    }
  };

  const saveServices = async () => {
    // Prevent multiple concurrent saves
    if (isLoading || saveStatus === 'saving') {
      console.log('saveServices: Skipping due to concurrent save');
      return;
    }

    console.log('saveServices: Starting save operation');
    console.log('saveServices: Current services state:', services);
    console.log('saveServices: Services count:', services.length);
    try {
      setIsLoading(true);
      setSaveStatus('saving');

      // First, ensure organization exists (in case user jumped directly to this step)
      console.log('saveServices: Ensuring organization exists first');
      console.log('[saveServices] formData.businessCategory before save:', formData.businessCategory);
      const formDataToSend = new FormData();
      formDataToSend.append('businessType', formData.businessType);
      formDataToSend.append('businessName', formData.businessName);
      formDataToSend.append('firstName', formData.firstName || '');
      formDataToSend.append('lastName', formData.lastName || '');
      formDataToSend.append('businessCategory', formData.businessCategory || '');
      formDataToSend.append('businessPhone', formData.businessPhone);
      formDataToSend.append('businessAbout', formData.businessAbout);
      formDataToSend.append('country', formData.country || 'GB');

      console.log('[saveServices] Sending businessCategory to server:', formDataToSend.get('businessCategory'));
      const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
      const orgResult = await saveOrgAction(formDataToSend);
      console.log('saveServices: Organization save result:', orgResult);

      if (!orgResult.success) {
        throw new Error(`Failed to save organization: ${orgResult.error}`);
      }

      const { saveServices: saveServicesAction } = await import('@/app/actions/services');
      console.log('saveServices: Calling server action with services:', services);
      const result = await saveServicesAction(services);
      console.log('saveServices: Server action result:', result);

      if (result.success) {
        setSaveStatus('saved');
        setTimeout(() => {
          setSaveStatus('idle');
          goToNextStep(); // Navigate to next step after successful save
        }, 1000);
      } else {
        throw new Error(result.error);
      }
    } catch (error) {
      console.error('Error saving services:', error);
      setSaveStatus('error');
    } finally {
      setIsLoading(false);
    }
  };

  // Payment form handlers

  const handlePaymentSubmit = async () => {
    // Prevent multiple concurrent saves
    if (isLoading || saveStatus === 'saving') {
      return;
    }

    try {
      if (!selectedPlan) {
        setPlanError('Select a plan to continue');
        return;
      } else {
        setPlanError('');
      }
      setIsLoading(true);
      setSaveStatus('saving');

      console.log('Creating Stripe checkout session for plan:', selectedPlan);

      // Get user's country from profile data
      const userCountry = formData.country || 'GB';
      const userCurrency = getCurrencyFromCountry(userCountry);

      // Get price ID and amount based on user's currency
      const planConfig = {
        basic: getPlanPriceConfig('basic', userCurrency),
        professional: getPlanPriceConfig('professional', userCurrency),
        premium: getPlanPriceConfig('premium', userCurrency),
      };

      const selectedPlanConfig = planConfig[selectedPlan as keyof typeof planConfig];

      if (!selectedPlanConfig) {
        throw new Error('Invalid plan selected');
      }

      if (!selectedPlanConfig.priceId) {
        throw new Error(`Price ID not configured for ${selectedPlan} plan in ${userCurrency.toUpperCase()} currency. Please set NEXT_PUBLIC_STRIPE_${selectedPlan.toUpperCase()}_MONTHLY_PRICE_ID_${userCurrency.toUpperCase()} in your environment variables.`);
      }

      console.log(`Using ${userCurrency.toUpperCase()} prices for country: ${userCountry}`);
      console.log(`Plan config for ${selectedPlan}:`, selectedPlanConfig);
      console.log('Sending to API:', { plan: selectedPlan, priceId: selectedPlanConfig.priceId });

      // Create Stripe checkout session
      const response = await fetch('/api/stripe/create-checkout-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          plan: selectedPlan,
          priceId: selectedPlanConfig.priceId, // Pass the price ID from environment
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        console.error('API Error Response:', errorData);
        throw new Error(errorData.details || errorData.error || 'Failed to create checkout session');
      }

      const { url } = await response.json();
      console.log('Received checkout URL:', url);

      if (url) {
        console.log('Redirecting to Stripe checkout:', url);
        // Redirect to Stripe checkout
        window.location.href = url;
      } else {
        throw new Error('No checkout URL received');
      }
    } catch (error) {
      console.error('Payment submission error:', error);
      setSaveStatus('error');
      alert(`Payment setup failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      setIsLoading(false);
    }
  };

  const [showEmbeddedOnboarding, setShowEmbeddedOnboarding] = useState(false);
  const [stripeAccountId, setStripeAccountId] = useState<string | null>(null);
  const [stripeClientSecret, setStripeClientSecret] = useState<string>('');

  const handleStripeConnect = async () => {
    try {
      setIsLoading(true);

      // Call the Stripe Embedded Onboarding API
      const response = await fetch('/api/stripe/embedded-onboarding', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          country: 'GB', // UK country code - change this based on your needs
        }),
      });

      if (!response.ok) {
        let errorData;
        try {
          errorData = await response.json();
        } catch (jsonError) {
          throw new Error(`Server error: ${response.status} ${response.statusText}`);
        }

        if (errorData.connectNotEnabled) {
          alert('Stripe Connect is not enabled on your account. Please enable Connect in your Stripe Dashboard at https://dashboard.stripe.com/connect');
          return;
        }

        throw new Error(errorData.error || 'Failed to start embedded onboarding');
      }

      let data;
      try {
        data = await response.json();
      } catch (jsonError) {
        throw new Error('Invalid JSON response from server');
      }

      if (data.accountId) {
        if (data.clientSecret) {
          // Show embedded onboarding component
          setStripeAccountId(data.accountId);
          setStripeClientSecret(data.clientSecret);
          setShowEmbeddedOnboarding(true);
        } else if (data.onboardingUrl) {
          // Redirect to Stripe onboarding
          window.location.href = data.onboardingUrl;
        } else {
          // Fallback: Redirect to API to create onboarding link
          console.log('No embedded onboarding available, creating onboarding link...');
          const response = await fetch('/api/stripe/connect', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              accountId: data.accountId,
            }),
          });

          if (response.ok) {
            const linkData = await response.json();
            if (linkData.onboardingUrl) {
              window.location.href = linkData.onboardingUrl;
            } else {
              throw new Error('No onboarding URL available');
            }
          } else {
            throw new Error('Failed to create onboarding link');
          }
        }
      } else {
        throw new Error('No account ID received');
      }
    } catch (error) {
      console.error('Stripe Embedded Onboarding error:', error);
      const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
      alert(`Failed to start account setup: ${errorMessage}. Please check your Stripe configuration.`);
    } finally {
      setIsLoading(false);
    }
  };

  const handleOnboardingComplete = async () => {
    console.log('Onboarding completed! Redirecting to success step...');

    // Save Stripe Connect account ID before clearing state
    const accountIdToSave = stripeAccountId;
    if (accountIdToSave) {
      // Save account ID in background (non-blocking, doesn't delay redirect)
      import('@/app/actions/organization').then(({ saveStripeConnectAccount }) => {
        saveStripeConnectAccount(accountIdToSave, 'active').catch((e) => {
          console.error('[onboarding] failed to save Stripe Connect account ID', e);
        });
      }).catch((e) => {
        console.error('[onboarding] failed to import saveStripeConnectAccount', e);
      });
    }

    // IMMEDIATELY hide the embedded onboarding and navigate to success (synchronous, no delays)
    setShowEmbeddedOnboarding(false);
    setStripeAccountId(null);
    setStripeClientSecret('');
    setCurrentStep('success');
    setServerOnboardingStep('success');
    setMinAllowedIndex(prev => Math.max(prev, successIndex));

    // Persist step in background (non-blocking, doesn't delay redirect)
    saveOnboardingStep('success').then(() => {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('currentOnboardingStep', 'success');
      }
    }).catch((e) => {
      console.error('[onboarding] failed to persist success step', e);
    });
  };

  // Check if onboarding was already completed
  useEffect(() => {
    if (stripeAccountId && stripeClientSecret) {
      // Check if the account is already fully set up
      const checkAccountStatus = async () => {
        try {
          const params = new URLSearchParams({
            accountId: stripeAccountId,
            country: 'GB',
            _: Date.now().toString(),
          });
          const response = await fetch(`/api/stripe/embedded-onboarding?${params.toString()}`, {
            method: 'GET',
            headers: { 'Cache-Control': 'no-store' },
          });

          if (response.ok) {
            const data = await response.json();
            if (data.accountStatus?.details_submitted && data.accountStatus?.charges_enabled) {
              console.log('Account already fully set up, redirecting to success');
              // Ensure account ID is saved before redirecting
              if (stripeAccountId) {
                import('@/app/actions/organization').then(({ saveStripeConnectAccount }) => {
                  saveStripeConnectAccount(stripeAccountId, 'active').catch((e) => {
                    console.error('[onboarding] failed to save Stripe Connect account ID during status check', e);
                  });
                });
              }
              handleOnboardingComplete();
            }
          }
        } catch (error) {
          console.error('Error checking account status:', error);
        }
      };

      checkAccountStatus();
    }
  }, [stripeAccountId, stripeClientSecret]);

  // Pre-check Stripe status when entering onboard step; skip iframe if already complete
  useEffect(() => {
    (async () => {
      if (currentStep !== 'onboard') {
        return;
      }
      if (!stripeAccountId) {
        setStripePrechecked(true); return;
      }
      try {
        const params = new URLSearchParams({
          accountId: stripeAccountId,
          country: 'GB',
          _: Date.now().toString(),
        });
        const res = await fetch(`/api/stripe/embedded-onboarding?${params.toString()}`, {
          method: 'GET',
          headers: { 'Cache-Control': 'no-store' },
        });
        if (res.ok) {
          const data = await res.json();
          const done = !!data?.accountStatus?.details_submitted || !!data?.accountStatus?.charges_enabled;
          if (done) {
            await handleOnboardingComplete();
            setStripePrechecked(false);
            return;
          }
        }
      } catch (e) {
        console.error('[onboard precheck] failed to check Stripe status', e);
      }
      setStripePrechecked(true);
    })();
  }, [currentStep, stripeAccountId]);

  const handleOnboardingError = (error: string) => {
    console.error('Onboarding error:', error);
    alert(`Onboarding failed: ${error}`);
    setShowEmbeddedOnboarding(false);
    setStripeAccountId(null);
  };

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('onboardingMinAllowedIndex', String(minAllowedIndex));
    }
  }, [minAllowedIndex]);

  const handleStepClick = (stepId: string) => {
    const targetIndex = steps.findIndex(s => s.id === stepId);
    if (targetIndex === -1) {
      return;
    }
    // Allow navigation freely until success; after success, disallow going below success index
    if (targetIndex < minAllowedIndex) {
      return;
    }
    setCurrentStep(stepId);
  };

  // Check for Stripe onboarding completion
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('onboarded') === 'true') {
      // User completed Stripe onboarding, redirect to success step
      (async () => {
        try {
          await saveOnboardingStep('success');
          if (typeof window !== 'undefined') {
            window.localStorage.setItem('currentOnboardingStep', 'success');
          }
        } catch (e) {
          console.error('[onboarding] failed to persist success step from URL param', e);
        }
        setCurrentStep('success');
        setServerOnboardingStep('success');
        setMinAllowedIndex(prev => Math.max(prev, successIndex));
      })();
      // Clean up the URL parameter
      const newUrl = window.location.pathname;
      window.history.replaceState({}, '', newUrl);
    }
  }, [successIndex]);

  // Navigation helper function
  const goToNextStep = async () => {
    const currentIndex = steps.findIndex(step => step.id === currentStep);
    const nextStep = steps[currentIndex + 1];
    if (currentIndex < steps.length - 1 && nextStep) {
      try {
        await saveOnboardingStep(nextStep.id);
        if (typeof window !== 'undefined') {
          window.localStorage.setItem('currentOnboardingStep', nextStep.id);
        }
      } catch (e) {
        console.error('[onboarding] failed to persist next step', { next: nextStep.id, error: e });
      }
      // If moving to success, lock back navigation to success
      if (nextStep.id === 'success') {
        setMinAllowedIndex(prev => Math.max(prev, successIndex));
      }
      setCurrentStep(nextStep.id);
    }
  };

  // Navigation helper (back)
  const goToPrevStep = () => {
    const currentIndex = steps.findIndex(step => step.id === currentStep);
    const prev = steps[currentIndex - 1];
    if (!prev) {
      return;
    }
    // Only enforce minAllowedIndex when we're at/after onboard or success lock
    const lockIndex = (currentStep === 'onboard' || currentStep === 'success') ? minAllowedIndex : 0;
    if (currentIndex - 1 < lockIndex) {
      return;
    }
    setCurrentStep(prev.id);
  };

  // Save Services using current state and advance
  const saveServicesAndContinue = async () => {
    try {
      setIsLoading(true);
      setSaveStatus('saving');

      const fd = new FormData();
      fd.append('businessType', formData.businessType);
      fd.append('businessName', formData.businessName);
      fd.append('firstName', formData.firstName || '');
      fd.append('lastName', formData.lastName || '');
      fd.append('businessCategory', formData.businessCategory || '');
      fd.append('businessPhone', formData.businessPhone || '');
      fd.append('businessAbout', formData.businessAbout || '');

      const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
      const orgResult = await saveOrgAction(fd);
      if (!orgResult.success) {
        throw new Error(orgResult.error);
      }

      const { saveServices: saveServicesAction } = await import('@/app/actions/services');
      const result = await saveServicesAction(services);
      if (!result.success) {
        throw new Error(result.error);
      }

      setSaveStatus('saved');
      setTimeout(() => {
        setSaveStatus('idle'); void goToNextStep();
      }, 600);
    } catch (e) {
      console.error('Onboarding services save error:', e);
      setSaveStatus('error');
    } finally {
      setIsLoading(false);
    }
  };

  // Form handlers
  const handleInputChange = (field: keyof FormData, value: string) => {
    setFormData(prev => ({ ...prev, [field]: value }));
  };

  // Service management functions
  const openServiceForm = () => {
    setServiceForm({
      name: '',
      role: '',
      price: '',
      duration: '',
      details: '',
      reservationFee: '',
    });
    setEditingServiceIndex(null);
    setShowServiceForm(true);
  };

  const editService = (index: number) => {
    const service = services[index];
    if (service) {
      setServiceForm(service);
      setEditingServiceIndex(index);
      setShowServiceForm(true);
    }
  };

  const saveService = async () => {
    try {
      setIsLoading(true);

      // Update local state first
      let updatedServices: Service[];
      if (editingServiceIndex !== null) {
        // Update existing service
        updatedServices = services.map((service, index) =>
          index === editingServiceIndex ? serviceForm : service,
        );
      } else {
        // Add new service
        updatedServices = [...services, serviceForm];
      }

      setServices(updatedServices);

      // Persist to database immediately
      // First ensure organization exists
      const formDataToSend = new FormData();
      formDataToSend.append('businessType', formData.businessType);
      formDataToSend.append('businessName', formData.businessName);
      formDataToSend.append('firstName', formData.firstName || '');
      formDataToSend.append('lastName', formData.lastName || '');
      formDataToSend.append('businessCategory', formData.businessCategory);
      formDataToSend.append('businessPhone', formData.businessPhone);
      formDataToSend.append('businessAbout', formData.businessAbout);
      formDataToSend.append('country', formData.country || 'GB');

      const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
      await saveOrgAction(formDataToSend);

      // Now save services to database
      const { saveServices: saveServicesAction } = await import('@/app/actions/services');
      const result = await saveServicesAction(updatedServices);

      if (result.success) {
        console.log('Service saved successfully to database');
      } else {
        throw new Error(result.error);
      }

      // Close the form
      setShowServiceForm(false);
      setServiceForm({
        name: '',
        role: '',
        price: '',
        duration: '',
        details: '',
        reservationFee: '',
      });
      setEditingServiceIndex(null);
    } catch (error) {
      console.error('Error saving service:', error);
      alert('Failed to save service. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const deleteService = async (index: number) => {
    try {
      setIsLoading(true);

      // Update local state
      const updatedServices = services.filter((_, i) => i !== index);
      setServices(updatedServices);

      // Persist to database immediately
      const { saveServices: saveServicesAction } = await import('@/app/actions/services');
      const result = await saveServicesAction(updatedServices);

      if (result.success) {
        console.log('Service deleted successfully from database');
      } else {
        throw new Error(result.error);
      }
    } catch (error) {
      console.error('Error deleting service:', error);
      alert('Failed to delete service. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleServiceFormChange = (field: keyof Service, value: string) => {
    setServiceForm((prev) => {
      const updated = { ...prev, [field]: value };

      // Auto-set reservation fee to price when price changes (if reservation fee is empty)
      if (field === 'price' && !updated.reservationFee) {
        updated.reservationFee = value;
      }

      // Validation: Ensure reservation fee doesn't exceed service price
      if (field === 'reservationFee' && updated.price) {
        const reservationFee = Number.parseFloat(value) || 0;
        const servicePrice = Number.parseFloat(updated.price) || 0;
        if (reservationFee > servicePrice) {
          updated.reservationFee = servicePrice.toString();
        }
      }

      // Validation: Ensure reservation fee doesn't exceed service price when price changes
      if (field === 'price' && updated.reservationFee) {
        const reservationFee = Number.parseFloat(updated.reservationFee) || 0;
        const servicePrice = Number.parseFloat(value) || 0;
        if (reservationFee > servicePrice) {
          updated.reservationFee = servicePrice.toString();
        }
      }

      return updated;
    });
  };

  // Staff management functions
  const openStaffForm = () => {
    setStaffForm({
      name: '',
      role: '',
      workStart: '08:00',
      workEnd: '17:00',
      breakStart: '12:00',
      breakEnd: '13:00',
      available: true,
    });
    setEditingStaffIndex(null);
    setShowStaffForm(true);
  };

  const editStaff = (index: number) => {
    const staffMember = staff[index];
    if (staffMember) {
      setStaffForm(staffMember);
      setEditingStaffIndex(index);
      setShowStaffForm(true);
    }
  };

  const saveStaffForm = async () => {
    try {
      if (editingStaffIndex !== null) {
        // Update existing staff
        setStaff(prev => prev.map((member, index) =>
          index === editingStaffIndex ? staffForm : member,
        ));
      } else {
        // Add new staff
        setStaff(prev => [...prev, staffForm]);
      }

      // Persist to database immediately
      const updatedStaff = editingStaffIndex !== null
        ? staff.map((member, index) => index === editingStaffIndex ? staffForm : member)
        : [...staff, staffForm];

      const { saveStaff: saveStaffAction } = await import('@/app/actions/staff');
      const result = await saveStaffAction(updatedStaff);

      if (!result.success) {
        console.error('Error saving staff:', result.error);
        // Revert the local state change if save failed
        // You could add a toast notification here
      } else {
        console.log('Staff saved successfully');
      }

      setShowStaffForm(false);
      setStaffForm({
        name: '',
        role: '',
        workStart: '08:00',
        workEnd: '17:00',
        breakStart: '12:00',
        breakEnd: '13:00',
        available: true,
      });
      setEditingStaffIndex(null);
    } catch (error) {
      console.error('Error saving staff form:', error);
    }
  };

  const deleteStaff = (index: number) => {
    setStaff(prev => prev.filter((_, i) => i !== index));
  };

  const handleStaffFormChange = (field: keyof Staff, value: string | boolean) => {
    setStaffForm(prev => ({ ...prev, [field]: value }));
  };

  // Holiday management functions
  const openHolidayForm = () => {
    setHolidayForm({ date: '', notes: '' });
    setEditingHolidayIndex(null);
    setShowHolidayForm(true);
  };

  const editHoliday = (index: number) => {
    const holiday = holidays[index];
    if (holiday) {
      setHolidayForm(holiday);
      setEditingHolidayIndex(index);
      setShowHolidayForm(true);
    }
  };

  const saveHoliday = () => {
    if (editingHolidayIndex !== null) {
      // Update existing holiday
      setHolidays(prev => prev.map((holiday, index) =>
        index === editingHolidayIndex ? holidayForm : holiday,
      ));
    } else {
      // Add new holiday (check for duplicates first)
      const holidayKey = `${holidayForm.date}-${holidayForm.notes || ''}`;
      setHolidays((prev) => {
        const isDuplicate = prev.some(h => `${h.date}-${h.notes || ''}` === holidayKey);
        if (isDuplicate) {
          console.warn('Duplicate holiday detected, not adding:', holidayForm);
          return prev; // Don't add duplicate
        }
        return [...prev, holidayForm];
      });
    }
    setShowHolidayForm(false);
    setHolidayForm({ date: '', notes: '' });
    setEditingHolidayIndex(null);
  };

  const deleteHoliday = (index: number) => {
    setHolidays(prev => prev.filter((_, i) => i !== index));
  };

  const handleHolidayFormChange = (field: keyof Holiday, value: string) => {
    setHolidayForm(prev => ({ ...prev, [field]: value }));
  };

  // Leave management functions
  const openLeaveForm = () => {
    setLeaveForm({ staff: '', startDate: '', endDate: '', notes: '' });
    setEditingLeaveIndex(null);
    setShowLeaveForm(true);
  };

  const editLeave = (index: number) => {
    const leave = leaves[index];
    if (leave) {
      setLeaveForm(leave);
      setEditingLeaveIndex(index);
      setShowLeaveForm(true);
    }
  };

  const saveLeaveForm = () => {
    if (editingLeaveIndex !== null) {
      // Update existing leave
      setLeaves(prev => prev.map((leave, index) =>
        index === editingLeaveIndex ? leaveForm : leave,
      ));
    } else {
      // Add new leave
      setLeaves(prev => [...prev, leaveForm]);
    }
    setShowLeaveForm(false);
    setLeaveForm({ staff: '', startDate: '', endDate: '', notes: '' });
    setEditingLeaveIndex(null);
  };

  const deleteLeave = (index: number) => {
    setLeaves(prev => prev.filter((_, i) => i !== index));
  };

  const handleLeaveFormChange = (field: keyof Leave, value: string) => {
    setLeaveForm(prev => ({ ...prev, [field]: value }));
  };

  // Save all availability data
  const saveAvailability = async () => {
    // Prevent multiple concurrent saves
    if (isLoading || saveStatus === 'saving') {
      console.log('saveAvailability: Skipping due to concurrent save');
      return;
    }

    console.log('saveAvailability: Starting save operation');
    try {
      setIsLoading(true);
      setSaveStatus('saving');

      // Save availability settings using new consolidated table
      const { saveAvailabilitySettingsAction } = await import('@/app/actions/availability-settings');

      // Transform businessHours and bookingRules to match the form format
      const availabilityResult = await saveAvailabilitySettingsAction({
        businessHours: businessHours.map(h => ({
          dayOfWeek: h.dayOfWeek,
          isOpen: h.isOpen,
          startTime: h.startTime || '09:00',
          endTime: h.endTime || '17:00',
        })),
        bookingRules: bookingRules || {
          earliestBookingValue: 2,
          earliestBookingUnit: 'hours',
          latestBookingValue: 30,
          latestBookingUnit: 'days',
        },
        cancellationRules: cancellationRules || {
          policy: 'free',
          timeLimit: 24,
          refundPercentage: 50,
          reschedulingPolicy: 'allowed',
          reschedulingTimeLimit: 4,
        },
      });

      if (!availabilityResult.success) {
        throw new Error(availabilityResult.error || 'Failed to save availability settings');
      }

      // Still save holidays and staff to their separate tables (not part of availability_settings)
      const [
        { saveHolidays },
        { saveStaff: saveStaffAction },
      ] = await Promise.all([
        import('@/app/actions/holidays'),
        import('@/app/actions/staff'),
      ]);

      await Promise.all([
        saveHolidays(holidays),
        saveStaffAction(staff),
      ]);

      setSaveStatus('saved');
      setTimeout(() => {
        setSaveStatus('idle');
        goToNextStep(); // Navigate to next step after successful save
      }, 1000);
    } catch (error) {
      console.error('Error saving availability:', error);
      setSaveStatus('error');
    } finally {
      setIsLoading(false);
    }
  };

  const addFAQ = () => {
    const newFAQ = {
      question: '',
      answer: '',
      category: 'general',
    };
    setCustomFAQs(prev => [...prev, newFAQ]);
  };

  const toggleFAQ = (category: string) => {
    setExpandedFAQs(prev => ({
      ...prev,
      [category]: !prev[category],
    }));
  };

  const saveFAQs = async () => {
    // Prevent multiple concurrent saves
    if (isLoading || saveStatus === 'saving' || isSavingRef.current) {
      return;
    }

    isSavingRef.current = true;
    try {
      setIsLoading(true);
      setSaveStatus('saving');

      // Prepare answers for saving
      const answers: any[] = [];

      // Add template-based answers
      faqTemplates.forEach((template: any) => {
        const answer = faqAnswers[template.id];
        if (answer && answer.trim() !== '') {
          answers.push({
            faqTemplateId: template.id,
            question: template.question,
            answer,
            category: template.category,
            displayOrder: template.displayOrder,
          });
        }
      });

      // Add custom FAQs
      customFAQs.forEach((faq, index) => {
        if (faq.question.trim() !== '' && faq.answer.trim() !== '') {
          answers.push({
            faqTemplateId: null,
            question: faq.question,
            answer: faq.answer,
            category: faq.category || 'general',
            displayOrder: 100 + index, // Custom FAQs come after template FAQs
          });
        }
      });

      const { saveFAQAnswers } = await import('@/app/actions/faqs');
      const result = await saveFAQAnswers(answers);

      if (result.success) {
        setSaveStatus('saved');
        setTimeout(() => setSaveStatus('idle'), 2000);
      } else {
        setSaveStatus('error');
      }
    } catch (error) {
      console.error('Error saving FAQs:', error);
      setSaveStatus('error');
    } finally {
      setIsLoading(false);
      isSavingRef.current = false;
    }
  };

  const deleteRow = (index: number, type: 'holidays' | 'staff' | 'leaves' | 'faqs') => {
    switch (type) {
      case 'holidays':
        setHolidays(prev => prev.filter((_, i) => i !== index));
        break;
      case 'staff':
        setStaff(prev => prev.filter((_, i) => i !== index));
        break;
      case 'leaves':
        setLeaves(prev => prev.filter((_, i) => i !== index));
        break;
      case 'faqs':
        setCustomFAQs(prev => prev.filter((_, i) => i !== index));
        break;
    }
  };

  if (isBootstrapping || isLoadingData) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="size-10 animate-spin rounded-full border-4 border-primary border-t-transparent" aria-hidden="true" />
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">Loading your setup</p>
            <p className="text-xs text-muted-foreground">Please wait while we fetch your latest onboarding data.</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="grid min-h-screen grid-cols-1 lg:grid-cols-[260px_1fr]">
      {/* Sidebar */}
      <aside className="border-b border-border bg-card p-6 lg:sticky lg:top-0 lg:h-screen lg:border-b-0 lg:border-r">
        <h2 className="mb-4 text-base font-semibold text-card-foreground">Organization Setup</h2>
        <nav className="flex flex-col gap-1" aria-label="Onboarding steps">
          {steps.map((step, idx) => {
            const currentIndex = steps.findIndex(s => s.id === currentStep);
            // Disable if before minAllowedIndex (locked) or ahead of current step (no forward tabbing)
            const isDisabled = idx < minAllowedIndex || idx > currentIndex;
            const isActive = currentStep === step.id;
            return (
              <button
                key={step.id}
                disabled={isDisabled}
                aria-disabled={isDisabled}
                className={`step-item flex items-center gap-2 rounded-md px-3 py-2 text-left transition-colors ${
                  isActive ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'
                } ${isDisabled ? 'cursor-not-allowed opacity-50 hover:bg-transparent hover:text-muted-foreground' : ''}`}
                onClick={() => {
                  if (!isDisabled) {
                    handleStepClick(step.id);
                  }
                }}
              >
                {step.label}
              </button>
            );
          })}
        </nav>
      </aside>

      {/* Main Content */}
      <main className="overflow-y-auto p-6 md:p-10">
        {/* Profile Section (kept mounted) */}
        <section className={`content max-w-4xl ${currentStep === 'profile' ? '' : 'hidden'}`}>
          <ProfileForm
            mode="onboarding"
            initialData={{
              businessType: formData.businessType,
              businessName: formData.businessName,
              firstName: formData.firstName || '',
              lastName: formData.lastName || '',
              businessCategory: formData.businessCategory,
              businessPhone: formData.businessPhone,
              businessAbout: formData.businessAbout,
              country: formData.country,
            }}
            onChange={(data: any) => {
              // Update dashboard formData when ProfileForm changes
              console.log('[Dashboard] ProfileForm onChange called, country:', data.country);
              setFormData({
                businessType: data.businessType,
                businessName: data.businessName,
                firstName: data.firstName,
                lastName: data.lastName,
                businessCategory: data.businessCategory,
                businessPhone: data.businessPhone,
                businessAbout: data.businessAbout,
                country: data.country,
              });
            }}
            onSubmit={async (data: any) => {
              try {
                setIsLoading(true);
                setSaveStatus('saving');
                const fd = new FormData();
                fd.append('businessType', data.businessType);
                fd.append('businessName', data.businessName || '');
                fd.append('firstName', data.firstName || '');
                fd.append('lastName', data.lastName || '');
                fd.append('businessCategory', data.businessCategory || '');
                fd.append('businessPhone', data.businessPhone || '');
                fd.append('businessAbout', data.businessAbout || '');
                fd.append('country', data.country || 'GB');
                const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
                const result = await saveOrgAction(fd);
                if (!result.success) {
                  throw new Error(result.error);
                }
                setSaveStatus('saved');
                setTimeout(() => {
                  setSaveStatus('idle'); goToNextStep();
                }, 600);
              } catch (e) {
                console.error('Onboarding profile save error:', e);
                setSaveStatus('error');
              } finally {
                setIsLoading(false);
              }
            }}
          />
          {/* Bottom controls for Profile Step (outside white card) */}
          <div className="mt-6 flex items-center gap-3">
            <button
              onClick={saveOrganization}
              disabled={isLoading}
              className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
            >
              {isLoading ? 'Saving...' : 'Save & Continue'}
            </button>
            {saveStatus === 'saved' && (
              <div className="text-sm text-green-600">✅ Profile saved successfully</div>
            )}
            {saveStatus === 'error' && (
              <div className="text-sm text-red-600">❌ Error saving profile</div>
            )}
          </div>
        </section>

        {false && currentStep === 'profile' && (
          <section className="content max-w-4xl">
            {(() => {
              console.log('Rendering profile section with form data:', formData);
              return null;
            })()}
            <header className="mb-6">
              <h1 className="text-xl font-semibold text-foreground">Step 1: Tell Us About Your Business</h1>
              <p className="mt-1 text-muted-foreground">Help us understand your business so we can set up the right features for you.</p>
              {saveStatus === 'saving' && (
                <div className="mt-2 text-sm text-blue-600">💾 Saving...</div>
              )}
              {saveStatus === 'saved' && (
                <div className="mt-2 text-sm text-green-600">✅ Saved successfully</div>
              )}
              {saveStatus === 'error' && (
                <div className="mt-2 text-sm text-red-600">❌ Error saving data</div>
              )}
            </header>

            <div className="rounded-lg border border-border bg-card p-6 md:p-8">
              <div className="grid gap-5">
                {/* Business Type Selection */}
                <div>
                  <label className="mb-3 block text-sm font-medium text-card-foreground">What best describes you?</label>
                  <div className="space-y-3">
                    <label className="flex cursor-pointer items-center space-x-3">
                      <input
                        type="radio"
                        name="businessType"
                        value="individual"
                        checked={formData.businessType === 'individual'}
                        onChange={e => handleInputChange('businessType', e.target.value as 'individual' | 'company')}
                        className="size-4 border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="text-sm text-card-foreground">Individual/Sole Trader</span>
                    </label>
                    <label className="flex cursor-pointer items-center space-x-3">
                      <input
                        type="radio"
                        name="businessType"
                        value="company"
                        checked={formData.businessType === 'company'}
                        onChange={e => handleInputChange('businessType', e.target.value as 'individual' | 'company')}
                        className="size-4 border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="text-sm text-card-foreground">Company/Business</span>
                    </label>
                  </div>
                </div>

                {/* Business/Individual Name */}
                {formData.businessType === 'individual'
                  ? (
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                        <div>
                          <label htmlFor="firstName" className="block text-sm font-medium text-card-foreground">First Name</label>
                          <input
                            id="firstName"
                            type="text"
                            placeholder="e.g. John"
                            value={formData.firstName || ''}
                            onChange={e => handleInputChange('firstName', e.target.value)}
                            className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                          />
                        </div>
                        <div>
                          <label htmlFor="lastName" className="block text-sm font-medium text-card-foreground">Last Name</label>
                          <input
                            id="lastName"
                            type="text"
                            placeholder="e.g. Smith"
                            value={formData.lastName || ''}
                            onChange={e => handleInputChange('lastName', e.target.value)}
                            className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                          />
                        </div>
                      </div>
                    )
                  : (
                      <div>
                        <label htmlFor="bizName" className="block text-sm font-medium text-card-foreground">Business Name</label>
                        <input
                          id="bizName"
                          type="text"
                          placeholder="e.g. Glow & Go Hair Studio"
                          value={formData.businessName}
                          onChange={e => handleInputChange('businessName', e.target.value)}
                          className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                        />
                      </div>
                    )}
                <div>
                  <label htmlFor="bizCategory" className="block text-sm font-medium text-card-foreground">Service Category</label>
                  <select
                    id="bizCategory"
                    value={formData.businessCategory}
                    onChange={e => handleInputChange('businessCategory', e.target.value)}
                    className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <option value="">Select Category</option>
                    <option value="Healthcare">Healthcare</option>
                    <option value="Beauty & Wellness">Beauty & Wellness</option>
                    <option value="Hospitality & Accommodation">Hospitality & Accommodation</option>
                    <option value="Professional Services">Professional Services</option>
                    <option value="Education & Training">Education & Training</option>
                    <option value="Consulting">Consulting</option>
                    <option value="Other">Other</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="bizPhone" className="block text-sm font-medium text-card-foreground">
                    {formData.businessType === 'individual' ? 'Phone Number' : 'Business Phone'}
                  </label>
                  <input
                    id="bizPhone"
                    type="text"
                    placeholder="+44 7123 456 789"
                    value={formData.businessPhone}
                    onChange={e => handleInputChange('businessPhone', e.target.value)}
                    className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                  />
                </div>
                <div>
                  <label htmlFor="bizAbout" className="block text-sm font-medium text-card-foreground">Tell us about your business</label>
                  <textarea
                    id="bizAbout"
                    rows={4}
                    placeholder="e.g. ABC Clinic is a primary healthcare provider focused on general medicine, pediatrics, and preventive care. We serve families in the local community with comprehensive medical services."
                    value={formData.businessAbout}
                    onChange={e => handleInputChange('businessAbout', e.target.value)}
                    className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                  />
                  <p className="mt-1 text-xs text-muted-foreground">
                    This will be the first message customers see when they reach out to you on WhatsApp. Describe your business in 2-3 sentences.
                  </p>
                </div>
              </div>
            </div>

            {/* Save/Prev Controls for Profile Step */}
            <div className="mt-6 flex items-center gap-3">
              <button
                onClick={goToPrevStep}
                disabled={(steps.findIndex(s => s.id === currentStep) - 1) < 0 || currentStep === 'onboard' || currentStep === 'success'}
                className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Previous
              </button>
              <button
                onClick={saveOrganization}
                disabled={isLoading}
                className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
              >
                {isLoading ? 'Saving...' : 'Save & Continue'}
              </button>
              {saveStatus === 'saved' && (
                <div className="text-sm text-green-600">✅ Profile saved successfully</div>
              )}
              {saveStatus === 'error' && (
                <div className="text-sm text-red-600">❌ Error saving profile</div>
              )}
            </div>
          </section>
        )}

        {/* Services/Rooms Section (kept mounted) */}
        <section className={`content max-w-5xl ${currentStep === 'services' ? '' : 'hidden'}`}>
          {formData.businessCategory === 'Hospitality & Accommodation' ? (
            <>
              <RoomTypeForm
                mode="onboarding"
                country={formData.country}
                initialRooms={roomTypes}
                onChange={(rows: any[]) => setRoomTypes(rows)}
                onSubmit={async (rows: any[]) => {
                  try {
                    setIsLoading(true);
                    setSaveStatus('saving');
                    console.log('[RoomTypeForm onSubmit] formData.businessCategory:', formData.businessCategory);
                    const fd = new FormData();
                    fd.append('businessType', formData.businessType);
                    fd.append('businessName', formData.businessName);
                    fd.append('firstName', formData.firstName || '');
                    fd.append('lastName', formData.lastName || '');
                    fd.append('businessCategory', formData.businessCategory || '');
                    fd.append('businessPhone', formData.businessPhone || '');
                    fd.append('businessAbout', formData.businessAbout || '');
                    fd.append('country', formData.country || 'GB');
                    console.log('[RoomTypeForm onSubmit] Sending businessCategory to server:', fd.get('businessCategory'));
                    const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
                    const orgResult = await saveOrgAction(fd);
                    if (!orgResult.success) {
                      throw new Error(orgResult.error);
                    }
                    const { saveRoomTypes: saveRoomTypesAction } = await import('@/app/actions/room-types');
                    const { saveRoomExtras: saveRoomExtrasAction } = await import('@/app/actions/room-extras');
                    // Ensure currency is derived from country for each room
                    const { getCurrencyFromCountry } = await import('@/utils/currency');
                    const orgCurrency = getCurrencyFromCountry(formData.country || 'GB');
                    const roomsWithCurrency = rows.map((r: any) => ({
                      ...r,
                      currency: r.currency || orgCurrency,
                    }));
                    const roomsResult = await saveRoomTypesAction(roomsWithCurrency);
                    if (!roomsResult.success) {
                      throw new Error(roomsResult.error || 'Failed to save room types');
                    }
                    const extrasPayload = mapRoomExtrasForSave(roomExtras);
                    const extrasResult = await saveRoomExtrasAction(extrasPayload);
                    if (!extrasResult.success) {
                      throw new Error(extrasResult.error || 'Failed to save room extras');
                    }
                    setSaveStatus('saved');
                    setTimeout(() => {
                      setSaveStatus('idle'); goToNextStep();
                    }, 600);
                  } catch (e) {
                    console.error('Onboarding room types save error:', e);
                    setSaveStatus('error');
                  } finally {
                    setIsLoading(false);
                  }
                }}
              />
              <div className="mt-8">
                <RoomExtrasForm
                  mode="onboarding"
                  country={formData.country}
                  initialExtras={roomExtras}
                  availableRooms={roomTypes}
                  onChange={(rows: any[]) => setRoomExtras(normaliseRoomExtras(rows))}
                />
              </div>
              <div className="mt-6 flex items-center gap-3">
                <button
                  onClick={goToPrevStep}
                  disabled={(steps.findIndex(s => s.id === currentStep) - 1) < 0 || currentStep === 'onboard' || currentStep === 'success'}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Previous
                </button>
                <button
                  onClick={async () => {
                    try {
                      setIsLoading(true);
                      setSaveStatus('saving');
                      const fd = new FormData();
                      fd.append('businessType', formData.businessType);
                      fd.append('businessName', formData.businessName);
                      fd.append('firstName', formData.firstName || '');
                      fd.append('lastName', formData.lastName || '');
                      fd.append('businessCategory', formData.businessCategory || '');
                      fd.append('businessPhone', formData.businessPhone || '');
                      fd.append('businessAbout', formData.businessAbout || '');
                      fd.append('country', formData.country || 'GB');
                      const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
                      const orgResult = await saveOrgAction(fd);
                      if (!orgResult.success) {
                        throw new Error(orgResult.error);
                      }
                      const { saveRoomTypes: saveRoomTypesAction } = await import('@/app/actions/room-types');
                      const { saveRoomExtras: saveRoomExtrasAction } = await import('@/app/actions/room-extras');
                      const { getCurrencyFromCountry } = await import('@/utils/currency');
                      const orgCurrency = getCurrencyFromCountry(formData.country || 'GB');
                      const roomsWithCurrency = roomTypes.map((r: any) => ({
                        ...r,
                        currency: r.currency || orgCurrency,
                      }));
                      const roomsResult = await saveRoomTypesAction(roomsWithCurrency);
                      if (!roomsResult.success) {
                        throw new Error(roomsResult.error || 'Failed to save room types');
                      }
                      const extrasPayload = mapRoomExtrasForSave(roomExtras);
                      const extrasResult = await saveRoomExtrasAction(extrasPayload);
                      if (!extrasResult.success) {
                        throw new Error(extrasResult.error || 'Failed to save room extras');
                      }
                      setSaveStatus('saved');
                      setTimeout(() => {
                        setSaveStatus('idle'); goToNextStep();
                      }, 600);
                    } catch (e) {
                      console.error('Onboarding room types save error:', e);
                      setSaveStatus('error');
                    } finally {
                      setIsLoading(false);
                    }
                  }}
                  disabled={isLoading}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
                >
                  {isLoading ? 'Saving...' : 'Save & Continue'}
                </button>
                {saveStatus === 'saved' && (
                  <div className="text-sm text-green-600">✅ Rooms & extras saved successfully</div>
                )}
                {saveStatus === 'error' && (
                  <div className="text-sm text-red-600">❌ Error saving rooms or extras</div>
                )}
              </div>
            </>
          ) : (
            <>
              <ServicesForm
                mode="onboarding"
                country={formData.country}
                onChange={setServices}
                onSubmit={async (services: any[]) => {
                  try {
                    setIsLoading(true);
                    setSaveStatus('saving');
                    const fd = new FormData();
                    fd.append('businessType', formData.businessType);
                    fd.append('businessName', formData.businessName);
                    fd.append('firstName', formData.firstName || '');
                    fd.append('lastName', formData.lastName || '');
                    fd.append('businessCategory', formData.businessCategory || '');
                    fd.append('businessPhone', formData.businessPhone || '');
                    fd.append('businessAbout', formData.businessAbout || '');
                    fd.append('country', formData.country || 'GB');
                    const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
                    const orgResult = await saveOrgAction(fd);
                    if (!orgResult.success) {
                      throw new Error(orgResult.error);
                    }
                    const { saveServices: saveServicesAction } = await import('@/app/actions/services');
                    const result = await saveServicesAction(services);
                    if (!result.success) {
                      throw new Error(result.error);
                    }
                    setSaveStatus('saved');
                    setTimeout(() => {
                      setSaveStatus('idle'); goToNextStep();
                    }, 600);
                  } catch (e) {
                    console.error('Onboarding services save error:', e);
                    setSaveStatus('error');
                  } finally {
                    setIsLoading(false);
                  }
                }}
              />
              {/* Bottom controls for Services Step (mirror Availability) */}
              <div className="mt-6 flex items-center gap-3">
                <button
                  onClick={goToPrevStep}
                  disabled={(steps.findIndex(s => s.id === currentStep) - 1) < 0 || currentStep === 'onboard' || currentStep === 'success'}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Previous
                </button>
                <button
                  onClick={saveServicesAndContinue}
                  disabled={isLoading}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
                >
                  {isLoading ? 'Saving...' : 'Save & Continue'}
                </button>
                {saveStatus === 'saved' && (
                  <div className="text-sm text-green-600">✅ Services saved successfully</div>
                )}
                {saveStatus === 'error' && (
                  <div className="text-sm text-red-600">❌ Error saving services</div>
                )}
              </div>
            </>
          )}
        </section>

        {false && currentStep === 'services' && (
          <section className="content max-w-5xl">
            <header className="mb-6">
              <h1 className="text-xl font-semibold text-foreground">Step 2: Add Your Services</h1>
              <p className="mt-1 text-muted-foreground">List services you offer with pricing and estimated duration.</p>
            </header>

            <div className="rounded-lg border border-border bg-card p-6 md:p-8">
              {/* Services Table with Inline Editing */}
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted">
                    <tr className="border-b border-border">
                      <th className="px-3 py-2 text-left font-medium text-muted-foreground">Service</th>
                      <th className="px-3 py-2 text-left font-medium text-muted-foreground">Role</th>
                      <th className="px-3 py-2 text-left font-medium text-muted-foreground">Price</th>
                      <th className="px-3 py-2 text-left font-medium text-muted-foreground">Duration (mins)</th>
                      <th className="px-3 py-2 text-left font-medium text-muted-foreground">Payment</th>
                      <th className="px-3 py-2 text-left font-medium text-muted-foreground">Details</th>
                      <th className="px-3 py-2 text-left font-medium text-muted-foreground">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {services.map((service, index) => (
                      <tr key={index}>
                        <td className="px-3 py-2 text-card-foreground">
                          {service.name || 'Service name'}
                        </td>
                        <td className="px-3 py-2 text-card-foreground">
                          {service.role || 'Role'}
                        </td>
                        <td className="px-3 py-2 text-card-foreground">
                          {service.price ? formatPrice(Number.parseFloat(service.price) * 100, getCurrencyFromCountry(formData.country)) : 'Price'}
                        </td>
                        <td className="px-3 py-2 text-card-foreground">
                          {service.duration ? `${service.duration} mins` : 'Duration'}
                        </td>
                        <td className="px-3 py-2 text-card-foreground">
                          <div className="flex flex-col gap-1">
                            {(() => {
                              const currency = getCurrencyFromCountry(formData.country);
                              const price = Number.parseFloat(service.price || '0');
                              const reserve = Number.parseFloat(service.reservationFee || '0');
                              const balance = price - reserve;
                              return (
                                <>
                                  <div className="text-sm font-medium">
                                    Total:
                                    {' '}
                                    {formatPrice(price * 100, currency)}
                                  </div>
                                  <div className="text-xs text-muted-foreground">
                                    Reserve:
                                    {' '}
                                    {formatPrice(reserve * 100, currency)}
                                  </div>
                                  {reserve < price && (
                                    <div className="text-xs text-muted-foreground">
                                      Balance:
                                      {' '}
                                      {formatPrice(balance * 100, currency)}
                                    </div>
                                  )}
                                </>
                              );
                            })()}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-card-foreground">
                          {service.details || 'Details'}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex gap-2">
                            <button
                              onClick={() => editService(index)}
                              className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800"
                            >
                              Edit
                            </button>
                            <button
                              onClick={() => deleteService(index)}
                              className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800"
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Add Service Form Modal */}
              {showServiceForm && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50">
                  <div className="mx-4 w-full max-w-md rounded-lg border border-border bg-background p-6">
                    <h3 className="mb-4 text-lg font-semibold">
                      {editingServiceIndex !== null ? 'Edit Service' : 'Add New Service'}
                    </h3>

                    <div className="space-y-4">
                      <div>
                        <label className="mb-1 block text-sm font-medium">Service Name</label>
                        <input
                          type="text"
                          value={serviceForm.name}
                          onChange={e => handleServiceFormChange('name', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2"
                          placeholder="Enter service name"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-sm font-medium">Role</label>
                        <input
                          type="text"
                          value={serviceForm.role}
                          onChange={e => handleServiceFormChange('role', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2"
                          placeholder="Enter role"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-sm font-medium">Price</label>
                        <input
                          type="number"
                          value={serviceForm.price}
                          onChange={e => handleServiceFormChange('price', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2"
                          placeholder="Enter price"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-sm font-medium">Duration (minutes)</label>
                        <input
                          type="number"
                          value={serviceForm.duration}
                          onChange={e => handleServiceFormChange('duration', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2"
                          placeholder="Enter duration"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-sm font-medium">Details</label>
                        <textarea
                          value={serviceForm.details}
                          onChange={e => handleServiceFormChange('details', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2"
                          placeholder="Enter details"
                          rows={3}
                        />
                      </div>
                    </div>

                    {/* Payment Configuration Section */}
                    <div className="border-t pt-4">
                      <h4 className="mb-3 text-sm font-medium text-card-foreground">Payment Configuration</h4>

                      <div className="space-y-4">
                        <div>
                          <label className="mb-1 block text-sm font-medium text-card-foreground">Reservation Fee</label>
                          <div className="flex items-center gap-2">
                            <span className="text-sm text-muted-foreground">{getCurrencySymbol(getCurrencyFromCountry(formData.country))}</span>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={serviceForm.reservationFee || ''}
                              onChange={e => handleServiceFormChange('reservationFee', e.target.value)}
                              className="w-32 rounded-md border border-input bg-background px-3 py-2"
                              placeholder="0.00"
                            />
                            <span className="text-sm text-muted-foreground">to secure booking</span>
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground">
                            {(() => {
                              const currency = getCurrencyFromCountry(formData.country);
                              const price = Number.parseFloat(serviceForm.price || '0');
                              const reserve = Number.parseFloat(serviceForm.reservationFee || '0');
                              const balance = price - reserve;
                              return `Customer pays ${formatPrice(reserve * 100, currency)} reservation fee, remaining ${formatPrice(balance * 100, currency)} due on service day`;
                            })()}
                          </p>
                        </div>
                      </div>
                    </div>

                    <div className="mt-6 flex gap-3">
                      <button
                        onClick={saveService}
                        disabled={isLoading}
                        className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {isLoading ? 'Saving...' : (editingServiceIndex !== null ? 'Update Service' : 'Add Service')}
                      </button>
                      <button
                        onClick={() => setShowServiceForm(false)}
                        disabled={isLoading}
                        className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <div className="mt-6 flex gap-3">
                <button
                  onClick={openServiceForm}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
                >
                  Add Service
                </button>
              </div>
            </div>

            {/* Bottom Previous control in debug preview removed; main section handles it */}
          </section>
        )}

        {/* Availability Section (kept mounted) */}
        <section className={`content max-w-6xl ${currentStep === 'availability' ? '' : 'hidden'}`}>
          {formData.businessCategory === 'Hospitality & Accommodation' ? (
            <>
              <HotelAvailabilityForm
                mode="onboarding"
                initial={hotelAvailability || undefined}
                onRegisterSubmit={registerHotelSave}
                onSubmit={async (payload: any) => {
                  try {
                    setIsLoading(true);
                    setSaveStatus('saving');
                    console.log('[HotelAvailabilityForm onSubmit] formData.businessCategory:', formData.businessCategory);
                    const fd = new FormData();
                    fd.append('businessType', formData.businessType);
                    fd.append('businessName', formData.businessName);
                    fd.append('firstName', formData.firstName || '');
                    fd.append('lastName', formData.lastName || '');
                    fd.append('businessCategory', formData.businessCategory || '');
                    fd.append('businessPhone', formData.businessPhone || '');
                    fd.append('businessAbout', formData.businessAbout || '');
                    fd.append('country', formData.country || 'GB');
                    console.log('[HotelAvailabilityForm onSubmit] Sending businessCategory to server:', fd.get('businessCategory'));
                    const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
                    const orgResult = await saveOrgAction(fd);
                    if (!orgResult.success) {
                      throw new Error(orgResult.error);
                    }

                    // Save hotel availability using new consolidated availability_settings table
                    const { saveHotelAvailabilityAction } = await import('@/app/actions/availability-settings');
                    const result = await saveHotelAvailabilityAction({
                      checkInTime: payload.check_in_time,
                      checkOutTime: payload.check_out_time,
                      bookingLimits: {
                        earliestBookingHours: payload.booking_limits.earliest_booking_hours,
                        latestBookingDays: payload.booking_limits.latest_booking_days,
                      },
                      blackoutDates: payload.blackout_dates.map((bd: any) => ({
                        dateFrom: bd.date_from,
                        dateTo: bd.date_to || null,
                        notes: bd.notes,
                      })),
                      cancellationPolicy: {
                        refundType: payload.cancellation_policy.refund_type,
                        cancelBeforeHours: payload.cancellation_policy.cancel_before_hours,
                        refundPercent: payload.cancellation_policy.refund_percent,
                      },
                      reschedulingPolicy: {
                        type: payload.rescheduling_policy.type,
                        rescheduleBeforeHours: payload.rescheduling_policy.reschedule_before_hours,
                      },
                    });
                    if (!result.success) {
                      throw new Error(result.error || 'Failed to save hotel availability');
                    }
                    setSaveStatus('saved');
                    setTimeout(() => {
                      setSaveStatus('idle'); void goToNextStep();
                    }, 600);
                  } catch (e) {
                    console.error('Onboarding hotel availability save error:', e);
                    setSaveStatus('error');
                  } finally {
                    setIsLoading(false);
                  }
                }}
              />
              {/* Bottom controls for Availability Step (hospitality) */}
              <div className="mt-6 flex items-center gap-3">
                <button
                  onClick={goToPrevStep}
                  disabled={(steps.findIndex(s => s.id === currentStep) - 1) < 0 || currentStep === 'onboard' || currentStep === 'success'}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Previous
                </button>
                <button
                  onClick={() => triggerHotelSave?.()}
                  disabled={isLoading}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
                >
                  {isLoading ? 'Saving...' : 'Save & Continue'}
                </button>
              </div>
            </>
          ) : (
            <>
              <GeneralAvailabilityForm
                mode="onboarding"
                onRegisterSubmit={registerGeneralAvailabilitySave}
                onSubmit={async (payload: any) => {
                  try {
                    setIsLoading(true);
                    setSaveStatus('saving');
                    console.log('[GeneralAvailabilityForm onSubmit] formData.businessCategory:', formData.businessCategory);
                    const fd = new FormData();
                    fd.append('businessType', formData.businessType);
                    fd.append('businessName', formData.businessName);
                    fd.append('firstName', formData.firstName || '');
                    fd.append('lastName', formData.lastName || '');
                    fd.append('businessCategory', formData.businessCategory || '');
                    fd.append('businessPhone', formData.businessPhone || '');
                    fd.append('businessAbout', formData.businessAbout || '');
                    fd.append('country', formData.country || 'GB');
                    console.log('[GeneralAvailabilityForm onSubmit] Sending businessCategory to server:', fd.get('businessCategory'));
                    const { saveOrganization: saveOrgAction } = await import('@/app/actions/organization');
                    const orgResult = await saveOrgAction(fd);
                    if (!orgResult.success) {
                      throw new Error(orgResult.error);
                    }

                    // Save availability settings using new consolidated table
                    const { saveAvailabilitySettingsAction } = await import('@/app/actions/availability-settings');
                    const availabilityResult = await saveAvailabilitySettingsAction({
                      businessHours: payload.businessHours,
                      bookingRules: payload.bookingRules,
                      cancellationRules: payload.cancellationRules,
                    });

                    if (!availabilityResult.success) {
                      throw new Error(availabilityResult.error || 'Failed to save availability settings');
                    }

                    // Still save holidays and staff to their separate tables (not part of availability_settings)
                    const [
                      { saveHolidays },
                      { saveStaff },
                    ] = await Promise.all([
                      import('@/app/actions/holidays'),
                      import('@/app/actions/staff'),
                    ]);

                    await Promise.all([
                      saveHolidays(payload.holidays),
                      saveStaff(payload.staff),
                    ]);

                    setSaveStatus('saved');
                    setTimeout(() => {
                      setSaveStatus('idle'); void goToNextStep();
                    }, 600);
                  } catch (error: any) {
                    console.error('Error saving general availability:', error);
                    setSaveStatus('error');
                    throw error;
                  } finally {
                    setIsLoading(false);
                  }
                }}
              />
              {/* Save/Prev Controls for Availability Step */}
              <div className="mt-6 flex items-center gap-3">
                <button
                  onClick={goToPrevStep}
                  disabled={(steps.findIndex(s => s.id === currentStep) - 1) < 0 || currentStep === 'onboard' || currentStep === 'success'}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Previous
                </button>
                <button
                  onClick={() => triggerGeneralAvailabilitySave?.()}
                  disabled={isLoading}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
                >
                  {isLoading ? 'Saving...' : 'Save & Continue'}
                </button>
                {saveStatus === 'saved' && (
                  <div className="text-sm text-green-600">✅ Availability saved successfully</div>
                )}
                {saveStatus === 'error' && (
                  <div className="text-sm text-red-600">❌ Error saving availability</div>
                )}
              </div>
            </>
          )}
        </section>

        {false && currentStep === 'availability' && (
          <section className="content max-w-6xl">
            <header className="mb-6">
              <h1 className="text-xl font-semibold">Step 3: Configure Availability & Booking Rules</h1>
              <p className="mt-1 text-muted-foreground">Set business hours, booking limits, holidays, staff schedules, and leaves.</p>
            </header>

            {/* Business Hours */}
            <div className="mb-6 rounded-lg border border-border bg-card p-6 md:p-8">
              <h3 className="mb-4 text-base font-semibold text-card-foreground">Business Hours</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-3 py-2 text-left font-medium">Day</th>
                      <th className="px-3 py-2 text-left font-medium">Open</th>
                      <th className="px-3 py-2 text-left font-medium">Start</th>
                      <th className="px-3 py-2 text-left font-medium">End</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {(() => {
                      console.log('Rendering business hours:', { isLoadingData, businessHoursLength: businessHours.length, businessHours });
                      return null;
                    })()}
                    {isLoadingData
                      ? (
                          <tr>
                            <td colSpan={4} className="px-3 py-2 text-center text-muted-foreground">
                              Loading business hours...
                            </td>
                          </tr>
                        )
                      : businessHours.length > 0
                        ? (
                            businessHours.map((hours, index) => (
                              <tr key={hours.dayOfWeek}>
                                <td className="px-3 py-2">{['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][hours.dayOfWeek]}</td>
                                <td className="px-3 py-2">
                                  <input
                                    type="checkbox"
                                    checked={hours.isOpen}
                                    onChange={(e) => {
                                      const updatedHours = [...businessHours];
                                      if (updatedHours[index]) {
                                        updatedHours[index].isOpen = e.target.checked;
                                        setBusinessHours(updatedHours);
                                      }
                                    }}
                                    className="size-4"
                                  />
                                </td>
                                <td className="px-3 py-2">
                                  <input
                                    type="time"
                                    value={hours.startTime || ''}
                                    onChange={(e) => {
                                      const updatedHours = [...businessHours];
                                      if (updatedHours[index]) {
                                        updatedHours[index].startTime = e.target.value;
                                        setBusinessHours(updatedHours);
                                      }
                                    }}
                                    className="rounded-lg border border-slate-300 px-2 py-1 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                                  />
                                </td>
                                <td className="px-3 py-2">
                                  <input
                                    type="time"
                                    value={hours.endTime || ''}
                                    onChange={(e) => {
                                      const updatedHours = [...businessHours];
                                      if (updatedHours[index]) {
                                        updatedHours[index].endTime = e.target.value;
                                        setBusinessHours(updatedHours);
                                      }
                                    }}
                                    className="rounded-lg border border-slate-300 px-2 py-1 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                                  />
                                </td>
                              </tr>
                            ))
                          )
                        : (
                            <tr>
                              <td colSpan={4} className="px-3 py-2 text-center text-muted-foreground">
                                No business hours configured
                              </td>
                            </tr>
                          )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Booking Limits */}
            <div className="mb-6 rounded-lg border border-border bg-card p-6 md:p-8">
              <h3 className="mb-4 text-base font-semibold text-card-foreground">Booking Limits</h3>
              <div className="grid gap-5 md:grid-cols-2">
                <div>
                  <label className="block text-sm font-medium text-card-foreground">Earliest booking allowed</label>
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      type="number"
                      value={bookingRules?.earliestBookingValue || 2}
                      min={0}
                      onChange={e => setBookingRules((prev: any) => ({ ...prev, earliestBookingValue: Number.parseInt(e.target.value) || 0 }))}
                      className="w-24 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    />
                    <select
                      value={bookingRules?.earliestBookingUnit || 'hours'}
                      onChange={e => setBookingRules((prev: any) => ({ ...prev, earliestBookingUnit: e.target.value }))}
                      className="rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    >
                      <option value="hours">hours</option>
                      <option value="days">days</option>
                    </select>
                    <span className="text-sm text-muted-foreground">before appointment</span>
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-card-foreground">Latest booking allowed</label>
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      type="number"
                      value={bookingRules?.latestBookingValue || 30}
                      min={1}
                      onChange={e => setBookingRules((prev: any) => ({ ...prev, latestBookingValue: Number.parseInt(e.target.value) || 0 }))}
                      className="w-24 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    />
                    <select
                      value={bookingRules?.latestBookingUnit || 'days'}
                      onChange={e => setBookingRules((prev: any) => ({ ...prev, latestBookingUnit: e.target.value }))}
                      className="rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    >
                      <option value="days">days</option>
                      <option value="weeks">weeks</option>
                      <option value="months">months</option>
                    </select>
                    <span className="text-sm text-muted-foreground">in advance</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Special Closures & Holidays */}
            <div className="mb-6 rounded-lg border border-border bg-card p-6 md:p-8">
              <h3 className="mb-4 text-base font-semibold text-card-foreground">Special Closures & Holidays</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-3 py-2 text-left font-medium">Date</th>
                      <th className="px-3 py-2 text-left font-medium">Notes</th>
                      <th className="px-3 py-2 text-left font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {isLoadingData ? (
                      <tr>
                        <td colSpan={3} className="px-3 py-2 text-center text-muted-foreground">
                          Loading holidays...
                        </td>
                      </tr>
                    ) : (() => {
                      // Get next 5 upcoming holidays
                      const today = new Date();
                      today.setHours(0, 0, 0, 0);
                      const upcomingHolidays = holidays
                        .filter((h) => {
                          const holidayDate = new Date(h.date);
                          holidayDate.setHours(0, 0, 0, 0);
                          return holidayDate >= today;
                        })
                        .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
                        .slice(0, 5);

                      return upcomingHolidays.length > 0 ? (
                        upcomingHolidays.map((holiday, i) => {
                          // Find original index for edit/delete operations
                          // Use a unique key based on date and notes to avoid issues with duplicates
                          const uniqueKey = `${holiday.date}-${holiday.notes || ''}`;
                          const originalIndex = holidays.findIndex(h => `${h.date}-${h.notes || ''}` === uniqueKey);
                          return (
                            <tr key={`${uniqueKey}-${i}`}>
                              <td className="px-3 py-2 text-card-foreground">{holiday.date}</td>
                              <td className="px-3 py-2 text-card-foreground">{holiday.notes}</td>
                              <td className="px-3 py-2">
                                <div className="flex gap-2">
                                  <button
                                    onClick={() => editHoliday(originalIndex)}
                                    className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800"
                                  >
                                    Edit
                                  </button>
                                  <button
                                    onClick={() => deleteHoliday(originalIndex)}
                                    className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800"
                                  >
                                    Delete
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      ) : (
                        <tr>
                          <td colSpan={3} className="px-3 py-2 text-center text-muted-foreground">
                            No upcoming holidays
                          </td>
                        </tr>
                      );
                    })()}
                  </tbody>
                </table>
                {holidays.length > 5 && (
                  <p className="mt-2 px-3 text-xs text-muted-foreground">
                    Showing next 5 holidays. Total:
                    {' '}
                    {holidays.length}
                    {' '}
                    holidays configured.
                  </p>
                )}
              </div>

              <div className="mt-6">
                <button
                  onClick={openHolidayForm}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
                >
                  + Add Holiday
                </button>
              </div>

              {/* Holiday Form Modal */}
              {showHolidayForm && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50">
                  <div className="mx-4 w-full max-w-md rounded-lg border border-border bg-background p-6">
                    <h3 className="mb-4 text-lg font-semibold">
                      {editingHolidayIndex !== null ? 'Edit Holiday' : 'Add New Holiday'}
                    </h3>

                    <div className="space-y-4">
                      <div>
                        <label className="mb-1 block text-sm font-medium">Date</label>
                        <input
                          type="date"
                          value={holidayForm.date}
                          onChange={e => handleHolidayFormChange('date', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-sm font-medium">Notes</label>
                        <textarea
                          value={holidayForm.notes}
                          onChange={e => handleHolidayFormChange('notes', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2"
                          placeholder="Enter holiday description"
                          rows={3}
                        />
                      </div>
                    </div>

                    <div className="mt-6 flex gap-3">
                      <button
                        onClick={saveHoliday}
                        className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                      >
                        {editingHolidayIndex !== null ? 'Update Holiday' : 'Add Holiday'}
                      </button>
                      <button
                        onClick={() => setShowHolidayForm(false)}
                        className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Staff Availability */}
            <div className="mb-6 rounded-lg border border-border bg-card p-6 md:p-8">
              <h3 className="mb-4 text-base font-semibold text-card-foreground">Staff Availability</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-3 py-2 text-left font-medium">Name</th>
                      <th className="px-3 py-2 text-left font-medium">Role</th>
                      <th className="px-3 py-2 text-left font-medium">Working Hours</th>
                      <th className="px-3 py-2 text-left font-medium">Breaks</th>
                      <th className="px-3 py-2 text-left font-medium">Available</th>
                      <th className="px-3 py-2 text-left font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {staff.map((member, index) => (
                      <tr key={index}>
                        <td className="px-3 py-2 text-card-foreground">{member.name}</td>
                        <td className="px-3 py-2 text-card-foreground">{member.role}</td>
                        <td className="px-3 py-2 text-card-foreground">
                          {member.workStart}
                          –
                          {member.workEnd}
                        </td>
                        <td className="px-3 py-2 text-card-foreground">{member.breakStart && member.breakEnd ? `${member.breakStart}–${member.breakEnd}` : ''}</td>
                        <td className="px-3 py-2">
                          <span className={`inline-flex items-center rounded-full px-2 py-1 text-xs font-medium ${
                            member.available
                              ? 'bg-green-100 text-green-800'
                              : 'bg-red-100 text-red-800'
                          }`}
                          >
                            {member.available ? 'Available' : 'Unavailable'}
                          </span>
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex gap-2">
                            <button
                              onClick={() => editStaff(index)}
                              className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800"
                            >
                              Edit
                            </button>
                            <button
                              onClick={() => deleteStaff(index)}
                              className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800"
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="mt-6">
                <button
                  onClick={openStaffForm}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
                >
                  + Add Staff
                </button>
              </div>

              {/* Staff Form Modal */}
              {showStaffForm && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50">
                  <div className="mx-4 max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg border border-border bg-background p-6">
                    <h3 className="mb-4 text-lg font-semibold">
                      {editingStaffIndex !== null ? 'Edit Staff Member' : 'Add New Staff Member'}
                    </h3>

                    <div className="space-y-4">
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-sm font-medium">Name</label>
                          <input
                            type="text"
                            value={staffForm.name}
                            onChange={e => handleStaffFormChange('name', e.target.value)}
                            className="w-full rounded-md border border-input bg-background px-3 py-2"
                            placeholder="Enter staff name"
                          />
                        </div>

                        <div>
                          <label className="mb-1 block text-sm font-medium">Role</label>
                          <select
                            value={staffForm.role}
                            onChange={e => handleStaffFormChange('role', e.target.value)}
                            className="w-full rounded-md border border-input bg-background px-3 py-2"
                          >
                            <option value="">Select Role</option>
                            <option value="Hairdresser">Hairdresser</option>
                            <option value="Barber">Barber</option>
                            <option value="Optician">Optician</option>
                            <option value="Receptionist">Receptionist</option>
                            <option value="Manager">Manager</option>
                          </select>
                        </div>
                      </div>

                      <div>
                        <label className="mb-1 block text-sm font-medium">Working Hours</label>
                        <div className="flex items-center gap-2">
                          <input
                            type="time"
                            value={staffForm.workStart}
                            onChange={e => handleStaffFormChange('workStart', e.target.value)}
                            className="flex-1 rounded-md border border-input bg-background px-3 py-2"
                          />
                          <span className="text-muted-foreground">to</span>
                          <input
                            type="time"
                            value={staffForm.workEnd}
                            onChange={e => handleStaffFormChange('workEnd', e.target.value)}
                            className="flex-1 rounded-md border border-input bg-background px-3 py-2"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="mb-1 block text-sm font-medium">Break Hours</label>
                        <div className="flex items-center gap-2">
                          <input
                            type="time"
                            value={staffForm.breakStart}
                            onChange={e => handleStaffFormChange('breakStart', e.target.value)}
                            className="flex-1 rounded-md border border-input bg-background px-3 py-2"
                          />
                          <span className="text-muted-foreground">to</span>
                          <input
                            type="time"
                            value={staffForm.breakEnd}
                            onChange={e => handleStaffFormChange('breakEnd', e.target.value)}
                            className="flex-1 rounded-md border border-input bg-background px-3 py-2"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="flex items-center gap-2 text-sm font-medium">
                          <input
                            type="checkbox"
                            checked={staffForm.available}
                            onChange={e => handleStaffFormChange('available', e.target.checked)}
                            className="size-4 rounded border-input"
                          />
                          Available for bookings
                        </label>
                      </div>
                    </div>

                    <div className="mt-6 flex gap-3">
                      <button
                        onClick={saveStaffForm}
                        className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                      >
                        {editingStaffIndex !== null ? 'Update Staff' : 'Add Staff'}
                      </button>
                      <button
                        onClick={() => setShowStaffForm(false)}
                        className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Staff Leave & Time Off */}
            <div className="rounded-lg border border-border bg-card p-6 md:p-8">
              <h3 className="mb-4 text-base font-semibold text-card-foreground">Staff Leave & Time Off</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-3 py-2 text-left font-medium">Staff</th>
                      <th className="px-3 py-2 text-left font-medium">Start Date</th>
                      <th className="px-3 py-2 text-left font-medium">End Date</th>
                      <th className="px-3 py-2 text-left font-medium">Notes</th>
                      <th className="px-3 py-2 text-left font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {leaves.map((leave, index) => (
                      <tr key={index}>
                        <td className="px-3 py-2 text-card-foreground">{leave.staff}</td>
                        <td className="px-3 py-2 text-card-foreground">{leave.startDate}</td>
                        <td className="px-3 py-2 text-card-foreground">{leave.endDate}</td>
                        <td className="px-3 py-2 text-card-foreground">{leave.notes}</td>
                        <td className="px-3 py-2">
                          <div className="flex gap-2">
                            <button
                              onClick={() => editLeave(index)}
                              className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800"
                            >
                              Edit
                            </button>
                            <button
                              onClick={() => deleteLeave(index)}
                              className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800"
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="mt-6">
                <button
                  onClick={openLeaveForm}
                  className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
                >
                  + Add Leave
                </button>
              </div>

              {/* Leave Form Modal */}
              {showLeaveForm && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50">
                  <div className="mx-4 w-full max-w-md rounded-lg border border-border bg-background p-6">
                    <h3 className="mb-4 text-lg font-semibold">
                      {editingLeaveIndex !== null ? 'Edit Leave' : 'Add New Leave'}
                    </h3>

                    <div className="space-y-4">
                      <div>
                        <label className="mb-1 block text-sm font-medium">Staff Member</label>
                        <select
                          value={leaveForm.staff}
                          onChange={e => handleLeaveFormChange('staff', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2"
                        >
                          <option value="">Select Staff Member</option>
                          {staff.map((member, index) => (
                            <option key={index} value={member.name}>
                              {member.name}
                              {' '}
                              (
                              {member.role}
                              )
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-sm font-medium">Start Date</label>
                          <input
                            type="date"
                            value={leaveForm.startDate}
                            onChange={e => handleLeaveFormChange('startDate', e.target.value)}
                            className="w-full rounded-md border border-input bg-background px-3 py-2"
                          />
                        </div>

                        <div>
                          <label className="mb-1 block text-sm font-medium">End Date</label>
                          <input
                            type="date"
                            value={leaveForm.endDate}
                            onChange={e => handleLeaveFormChange('endDate', e.target.value)}
                            className="w-full rounded-md border border-input bg-background px-3 py-2"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="mb-1 block text-sm font-medium">Notes</label>
                        <textarea
                          value={leaveForm.notes}
                          onChange={e => handleLeaveFormChange('notes', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2"
                          placeholder="Enter leave reason or notes"
                          rows={3}
                        />
                      </div>
                    </div>

                    <div className="mt-6 flex gap-3">
                      <button
                        onClick={saveLeaveForm}
                        className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                      >
                        {editingLeaveIndex !== null ? 'Update Leave' : 'Add Leave'}
                      </button>
                      <button
                        onClick={() => setShowLeaveForm(false)}
                        className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Cancellation Rules */}
            <div className="mb-6 rounded-lg border border-border bg-card p-6 md:p-8">
              <h3 className="mb-2 text-base font-semibold text-card-foreground">📅 Cancellation Rules</h3>
              <p className="mb-4 text-sm text-muted-foreground">Define how and when customers can cancel appointments.</p>
              <div className="space-y-6">
                {/* Policy Type */}
                <div>
                  <label className="mb-3 block text-sm font-medium text-card-foreground">Default Policy</label>
                  <div className="space-y-3">
                    <label className="flex cursor-pointer items-center space-x-3">
                      <input
                        type="radio"
                        name="cancellationPolicy"
                        value="free"
                        checked={cancellationRules?.policy === 'free'}
                        onChange={e => setCancellationRules((prev: any) => ({ ...prev, policy: e.target.value }))}
                        className="size-4 border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="text-sm text-card-foreground">Free cancellation</span>
                    </label>
                    <label className="flex cursor-pointer items-center space-x-3">
                      <input
                        type="radio"
                        name="cancellationPolicy"
                        value="partial"
                        checked={cancellationRules?.policy === 'partial'}
                        onChange={e => setCancellationRules((prev: any) => ({ ...prev, policy: e.target.value }))}
                        className="size-4 border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="text-sm text-card-foreground">Partial refund</span>
                    </label>
                    <label className="flex cursor-pointer items-center space-x-3">
                      <input
                        type="radio"
                        name="cancellationPolicy"
                        value="none"
                        checked={cancellationRules?.policy === 'none'}
                        onChange={e => setCancellationRules((prev: any) => ({ ...prev, policy: e.target.value }))}
                        className="size-4 border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="text-sm text-card-foreground">No refund</span>
                    </label>
                  </div>
                </div>

                {/* Time Limit */}
                <div>
                  <label className="mb-2 block text-sm font-medium text-card-foreground">🕒 Time Limits</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      value={cancellationRules?.timeLimit || 24}
                      min={0}
                      max={168}
                      onChange={e => setCancellationRules((prev: any) => ({ ...prev, timeLimit: Number.parseInt(e.target.value) || 0 }))}
                      className="w-20 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    />
                    <span className="text-sm text-muted-foreground">hours before appointment</span>
                  </div>
                </div>

                {/* Refund Percentage - Only show if partial refund is selected */}
                {cancellationRules?.policy === 'partial' && (
                  <div>
                    <label className="mb-2 block text-sm font-medium text-card-foreground">💸 Refund Amount</label>
                    <div className="flex items-center gap-3">
                      <input
                        type="range"
                        min="0"
                        max="100"
                        value={cancellationRules?.refundPercentage || 50}
                        onChange={e => setCancellationRules((prev: any) => ({ ...prev, refundPercentage: Number.parseInt(e.target.value) }))}
                        className="h-2 flex-1 cursor-pointer appearance-none rounded-lg bg-gray-200"
                      />
                      <span className="min-w-12 text-sm font-medium text-card-foreground">
                        {cancellationRules?.refundPercentage || 50}
                        %
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      of reservation fee will be refunded
                    </p>
                  </div>
                )}

                {/* Rescheduling Rules */}
                <div>
                  <label className="mb-2 block text-sm font-medium text-card-foreground">🔁 Rescheduling Policy</label>
                  <p className="mb-3 text-sm text-muted-foreground">Set how close to the appointment customers can change their time.</p>
                  <div className="space-y-3">
                    <label className="flex cursor-pointer items-center space-x-3">
                      <input
                        type="radio"
                        name="reschedulingPolicy"
                        value="allowed"
                        checked={cancellationRules?.reschedulingPolicy === 'allowed'}
                        onChange={e => setCancellationRules((prev: any) => ({ ...prev, reschedulingPolicy: e.target.value }))}
                        className="size-4 border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="text-sm text-card-foreground">Always allowed</span>
                    </label>
                    <label className="flex cursor-pointer items-center space-x-3">
                      <input
                        type="radio"
                        name="reschedulingPolicy"
                        value="timeLimit"
                        checked={cancellationRules?.reschedulingPolicy === 'timeLimit'}
                        onChange={e => setCancellationRules((prev: any) => ({ ...prev, reschedulingPolicy: e.target.value }))}
                        className="size-4 border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="text-sm text-card-foreground">Allowed until X hours before appointment</span>
                    </label>
                    <label className="flex cursor-pointer items-center space-x-3">
                      <input
                        type="radio"
                        name="reschedulingPolicy"
                        value="notAllowed"
                        checked={cancellationRules?.reschedulingPolicy === 'notAllowed'}
                        onChange={e => setCancellationRules((prev: any) => ({ ...prev, reschedulingPolicy: e.target.value }))}
                        className="size-4 border-gray-300 text-primary focus:ring-primary"
                      />
                      <span className="text-sm text-card-foreground">Disallowed within X hours of appointment</span>
                    </label>
                  </div>

                  {/* Rescheduling Time Limit - Only show if timeLimit or notAllowed is selected */}
                  {(cancellationRules?.reschedulingPolicy === 'timeLimit' || cancellationRules?.reschedulingPolicy === 'notAllowed') && (
                    <div className="mt-4">
                      <label className="mb-2 block text-sm font-medium text-card-foreground">🕒 Time Limits</label>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          value={cancellationRules?.reschedulingTimeLimit || 4}
                          min={1}
                          max={168}
                          onChange={e => setCancellationRules((prev: any) => ({ ...prev, reschedulingTimeLimit: Number.parseInt(e.target.value) || 1 }))}
                          className="w-20 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                        />
                        <span className="text-sm text-muted-foreground">hours before appointment</span>
                      </div>
                    </div>
                  )}
                </div>

                {/* Policy Summary */}
                <div className="rounded-lg bg-muted/50 p-4">
                  <h4 className="mb-2 text-sm font-medium text-card-foreground">Policy Summary</h4>
                  <div className="space-y-2">
                    <p className="text-sm text-muted-foreground">
                      <strong>Cancellation:</strong>
                      {' '}
                      {
                        cancellationRules?.policy === 'free' && `Customers can cancel for free up to ${cancellationRules?.timeLimit || 24} hours before the appointment.`
                      }
                      {cancellationRules?.policy === 'partial' && `Customers will receive ${cancellationRules?.refundPercentage || 50}% refund of their reservation fee if they cancel within ${cancellationRules?.timeLimit || 24} hours of the appointment.`}
                      {cancellationRules?.policy === 'none' && `No refunds will be given for cancellations within ${cancellationRules?.timeLimit || 24} hours of the appointment.`}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      <strong>Rescheduling:</strong>
                      {' '}
                      {
                        cancellationRules?.reschedulingPolicy === 'allowed' && 'Customers can change their appointment time anytime.'
                      }
                      {cancellationRules?.reschedulingPolicy === 'timeLimit' && `Customers can change their appointment time up to ${cancellationRules?.reschedulingTimeLimit || 4} hours before it starts.`}
                      {cancellationRules?.reschedulingPolicy === 'notAllowed' && `Customers cannot change their appointment time within ${cancellationRules?.reschedulingTimeLimit || 4} hours of it starting.`}
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Save & Continue Button for Availability Step */}
            <div className="mt-6">
              <button
                onClick={saveAvailability}
                disabled={isLoading}
                className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
              >
                {isLoading ? 'Saving...' : 'Save & Continue'}
              </button>
              {saveStatus === 'saved' && (
                <div className="mt-2 text-sm text-green-600">✅ Availability saved successfully</div>
              )}
              {saveStatus === 'error' && (
                <div className="mt-2 text-sm text-red-600">❌ Error saving availability</div>
              )}
            </div>
          </section>
        )}

        {/* Payments Section (kept mounted) */}
        <section className={`content max-w-4xl ${currentStep === 'payments' ? '' : 'hidden'}`}>
          <PaymentMethodsForm
            mode="onboarding"
            onPlanChanged={(plan: string) => {
              setSelectedPlan(plan);
              if (plan) {
                setPlanError('');
              }
            }}
          />
          {/* Bottom controls for Billing (payments): Previous + Proceed, outside white card */}
          <div className="mt-6 flex items-center gap-3">
            <button
              onClick={goToPrevStep}
              disabled={
                currentStep === 'payments'
                  ? false
                  : steps.findIndex(s => s.id === currentStep) === 0
                    || (steps.findIndex(s => s.id === currentStep) - 1) < minAllowedIndex
              }
              className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Previous
            </button>
            <button
              onClick={handlePaymentSubmit}
              disabled={isLoading || !selectedPlan}
              className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
              aria-disabled={!selectedPlan}
            >
              {isLoading ? 'Processing…' : 'Proceed to Checkout'}
            </button>
            {planError && (
              <div role="status" aria-live="polite" className="text-sm text-red-600">
                {planError}
              </div>
            )}
          </div>
        </section>

        {/* Onboard Section */}
        {currentStep === 'onboard' && (
          <section className="content max-w-4xl">
            <header className="mb-6">
              <h1 className="text-xl font-semibold text-foreground">Step 5: Complete Account Setup</h1>
              <p className="mt-1 text-muted-foreground">Finish setting up your payment processing to start accepting payments from customers.</p>
            </header>

            {showEmbeddedOnboarding && stripeAccountId && stripePrechecked
              ? (
                  <div className="rounded-lg border border-border bg-card p-6 md:p-8">
                    <div className="mb-4">
                      <h2 className="mb-2 text-xl font-semibold text-foreground">Complete Your Account Setup</h2>
                      <p className="text-muted-foreground">Please fill in your business details to start accepting payments.</p>
                    </div>

                    <StripeEmbeddedOnboarding
                      clientSecret={stripeClientSecret}
                      accountId={stripeAccountId}
                      onComplete={handleOnboardingComplete}
                      onError={handleOnboardingError}
                    />
                  </div>
                )
              : (
                  <div className="rounded-lg border border-border bg-card p-6 md:p-8">
                    <div className="text-center">
                      <div className="mb-6">
                        <div className="mb-4 inline-flex size-16 items-center justify-center rounded-full bg-green-100">
                          <svg className="size-8 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                          </svg>
                        </div>
                        <h2 className="mb-2 text-2xl font-bold text-foreground">Payment Successful 🎉</h2>
                        <p className="text-muted-foreground">Your subscription has been activated. Now let's complete your account setup to start accepting payments.</p>
                      </div>

                      <div className="mb-6 rounded-lg bg-muted/50 p-4">
                        <h3 className="mb-2 font-semibold text-foreground">Next Steps:</h3>
                        <ul className="space-y-1 text-sm text-muted-foreground">
                          <li>• Complete Stripe Connect onboarding</li>
                          <li>• Verify your business information</li>
                          <li>• Set up your payout schedule</li>
                          <li>• Start accepting payments from customers</li>
                        </ul>
                      </div>

                      <button
                        onClick={handleStripeConnect}
                        disabled={isLoading}
                        className="w-full rounded-md bg-primary px-6 py-3 text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 md:w-auto"
                      >
                        {isLoading
                          ? (
                              <div className="flex items-center justify-center space-x-2">
                                <div className="size-4 animate-spin rounded-full border-2 border-primary-foreground border-t-transparent"></div>
                                <span>Starting Setup...</span>
                              </div>
                            )
                          : (
                              'Finish Account Setup'
                            )}
                      </button>
                    </div>
                  </div>
                )}
          </section>
        )}

        {/* Success Section */}
        {currentStep === 'success' && (
          <section className="content max-w-4xl">
            <header className="mb-6">
              <h1 className="text-xl font-semibold text-foreground">Step 6: Account Setup Complete! 🎉</h1>
              <p className="mt-1 text-muted-foreground">Congratulations! Your account is fully set up and ready to start accepting payments.</p>
            </header>

            {/* Check for successful payment */}
            {typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('session_id') && (
              <div className="mb-6 rounded-lg border border-green-200 bg-green-50 p-4">
                <div className="flex items-center">
                  <svg className="mr-2 size-5 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                  <h3 className="font-semibold text-green-800">Payment Successful!</h3>
                </div>
                <p className="mt-1 text-green-700">Your subscription has been activated. You can now start using all premium features.</p>
              </div>
            )}

            <div className="rounded-lg border border-border bg-card p-6 md:p-8">
              <div className="text-center">
                <div className="mb-6">
                  <div className="relative mb-4 inline-flex size-20 items-center justify-center rounded-full bg-green-100">
                    <div className="absolute inset-0 animate-pulse rounded-full bg-green-400 opacity-10"></div>
                    <svg className="relative z-10 size-10 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                    </svg>
                  </div>
                  <h2 className="mb-2 text-3xl font-bold text-foreground">All Set! 🚀</h2>
                  <p className="text-lg text-muted-foreground">Your payment processing is now active and ready to accept customer payments.</p>
                </div>

                <div className="mb-6 rounded-lg border border-border/50 bg-muted/50 p-6">
                  <h3 className="mb-4 font-semibold text-foreground">What's Next?</h3>
                  <div className="grid grid-cols-1 gap-3 text-sm text-muted-foreground md:grid-cols-2">
                    <div className="flex items-center space-x-2 rounded p-2 transition-colors hover:bg-background/50">
                      <div className="size-2 animate-pulse rounded-full bg-green-500"></div>
                      <span>Payment processing enabled</span>
                    </div>
                    <div className="flex items-center space-x-2 rounded p-2 transition-colors hover:bg-background/50">
                      <div className="size-2 animate-pulse rounded-full bg-green-500"></div>
                      <span>Stripe Connect activated</span>
                    </div>
                    <div className="flex items-center space-x-2 rounded p-2 transition-colors hover:bg-background/50">
                      <div className="size-2 animate-pulse rounded-full bg-green-500"></div>
                      <span>Bank account verified</span>
                    </div>
                    <div className="flex items-center space-x-2 rounded p-2 transition-colors hover:bg-background/50">
                      <div className="size-2 animate-pulse rounded-full bg-green-500"></div>
                      <span>Ready to accept payments</span>
                    </div>
                  </div>
                </div>

                <div className="space-y-4">
                  <div className="mb-4 rounded-lg border border-blue-200 bg-blue-50 p-4 shadow-sm">
                    <div className="flex items-start space-x-3">
                      <div className="shrink-0">
                        <div className="flex size-8 items-center justify-center rounded-full bg-blue-100">
                          <svg className="size-5 text-blue-600" fill="currentColor" viewBox="0 0 20 20">
                            <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
                          </svg>
                        </div>
                      </div>
                      <div className="flex-1">
                        <h4 className="mb-1 text-sm font-semibold text-blue-900">One Final Step</h4>
                        <p className="text-sm leading-relaxed text-blue-800">
                          Complete your business profile by setting up your FAQ responses. This helps customers understand your services and policies.
                        </p>
                        {redirectCountdown !== null && redirectCountdown > 0 && !redirecting && (
                          <div className="mt-3 flex items-center space-x-2 rounded-md border border-blue-200 bg-white/70 p-2">
                            <div className="relative flex items-center justify-center">
                              <svg className="size-6 -rotate-90" viewBox="0 0 24 24">
                                <circle
                                  cx="12"
                                  cy="12"
                                  r="10"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2"
                                  strokeDasharray={`${(redirectCountdown / 7) * 62.83} 62.83`}
                                  className="text-blue-300"
                                />
                              </svg>
                              <span className="absolute text-xs font-bold text-blue-700">{redirectCountdown}</span>
                            </div>
                            <p className="text-sm font-medium text-blue-700">
                              Redirecting to FAQ Setup in
                              {' '}
                              {redirectCountdown}
                              {' '}
                              second
                              {redirectCountdown !== 1 ? 's' : ''}
                              ...
                            </p>
                          </div>
                        )}
                        {redirecting && (
                          <div className="mt-3 flex items-center space-x-2 text-blue-700">
                            <div className="size-4 animate-spin rounded-full border-2 border-blue-600 border-t-transparent"></div>
                            <p className="text-sm font-medium">Redirecting...</p>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  <a
                    href="/business-dashboard?section=settings&tab=faqs"
                    onClick={(e) => {
                      e.preventDefault();
                      setRedirecting(true);
                      router.push('/business-dashboard?section=settings&tab=faqs');
                    }}
                    className="group inline-flex w-full items-center justify-center rounded-md bg-primary px-6 py-3 font-medium text-primary-foreground shadow-md transition-all duration-200 hover:bg-primary/90 hover:shadow-lg md:w-auto"
                  >
                    <span>Complete FAQ Setup</span>
                    <svg className="ml-2 size-4 transition-transform group-hover:translate-x-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
                    </svg>
                  </a>

                  <div className="text-center text-sm text-muted-foreground">
                    <p className="flex items-center justify-center space-x-1">
                      <span>✨</span>
                      <span>You can now start accepting payments from your customers!</span>
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* FAQs removed from onboarding; available in Business Dashboard → Settings → FAQ Setup */}
      </main>
    </div>
  );
};

export default DashboardIndexPage;
