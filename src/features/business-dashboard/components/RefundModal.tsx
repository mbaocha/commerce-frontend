/**
 * Refund Modal
 *
 * Universal refund UI that works for all business types.
 * Calls refund service, not embedded business rules.
 */

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { getDefaultPaymentMethods } from '@/config/defaults';
import type { RefundMethod } from '@/types/policy';

type RefundSubmission = {
  key: string;
  cancellationId: number | null;
  body: {
    refund_amount: number;
    refund_currency: string;
    refund_method: RefundMethod;
    notes: string | null;
  };
};

type PaymentMethodOption = {
  id: string;
  enabled: boolean;
  displayLabel: string;
  fullName: string;
};

export type RefundModalProps = {
  isOpen: boolean;
  cancellationId: number | null;
  bookingType: 'service' | 'room' | 'reservation';
  bookingId: number; // Required - modal will fetch payments if not provided
  organizationId: number; // Required - organization must be resolved at request boundary
  bookingCode?: string;
  payments?: Array<{ // Optional - modal will fetch if not provided
    id: number;
    amount: number;
    currency: string;
    paymentMethod: string;
    stripePaymentIntentId?: string | null;
  }>;
  /** Optional pre-processed refund methods (prevents loading state) */
  initialRefundMethods?: Array<{
    refundMethod: RefundMethod;
    label: string;
  }>;
  onClose: () => void;
  onSuccess: () => void;
};

export function RefundModal({
  isOpen,
  cancellationId: initialCancellationId,
  bookingId,
  bookingType,
  organizationId,
  bookingCode,
  payments: initialPayments,
  initialRefundMethods,
  onClose,
  onSuccess,
}: RefundModalProps) {
  const [refundAmount, setRefundAmount] = useState('');
  const [refundCurrency, setRefundCurrency] = useState('USD');
  const [refundMethod, setRefundMethod] = useState<RefundMethod>('cash');
  const [notes, setNotes] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isInitializing, setIsInitializing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const service = bookingType === 'service';
  const storageKey = `refund-submission:${organizationId}:${bookingId}`;
  const [pending, setPending] = useState<RefundSubmission | null>(null);
  const submitting = useRef(false);

  useEffect(() => {
    if (!isOpen || !service) return;
    try {
      const saved = sessionStorage.getItem(storageKey);
      setPending(saved ? JSON.parse(saved) as RefundSubmission : null);
    } catch {
      setPending(null);
    }
  }, [isOpen, service, storageKey]);
  const [payments, setPayments] = useState<Array<{
    id: number;
    amount: number;
    currency: string;
    paymentMethod: string;
    stripePaymentIntentId?: string | null;
  }>>(initialPayments || []);
  const [cancellationId, setCancellationId] = useState<number | null>(initialCancellationId);
  const [enabledRefundMethods, setEnabledRefundMethods] = useState<Array<{
    refundMethod: RefundMethod;
    label: string;
  }>>(initialRefundMethods || []);
  const [quote, setQuote] = useState<{
    canRefund: boolean;
    reason?: string;
    refundableAmount: number;
    maxRefundable: number;
    policyResult?: {
      refundableAmount: number;
      refundPercentage: number;
      message?: string;
    };
  } | null>(null);

  // Refs for request cancellation and debouncing
  const quoteAbortControllerRef = useRef<AbortController | null>(null);
  const quoteDebounceTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastQuoteParamsRef = useRef<{ amount: number; method: RefundMethod; cancellationId: number | null; bookingId: number; currency: string } | null>(null);

  // Map payment method IDs to refund methods
  const mapPaymentMethodToRefundMethod = (paymentMethodId: string, hasStripePayments: boolean): RefundMethod | null => {
    // Stripe methods are special - only show if there are Stripe payments
    if (paymentMethodId === 'stripe' && hasStripePayments) {
      return 'stripe_automatic'; // Default to automatic for Stripe
    }

    // Map other payment methods directly
    const mapping: Record<string, RefundMethod> = {
      cash: 'cash',
      pos: 'pos',
      transfer: 'transfer',
      mobile_money: 'mobile_money',
    };

    return mapping[paymentMethodId] || null;
  };

  // Fetch payments and cancellation ID when modal opens (if not provided)
  useEffect(() => {
    if (isOpen && bookingId) {
      const modalOpenTime = performance.now();
      console.log('[RefundModal] ⏱️ Modal opened, checking if data fetch needed', {
        bookingId,
        hasInitialPayments: !!initialPayments && initialPayments.length > 0,
        hasInitialCancellationId: !!initialCancellationId,
        timestamp: modalOpenTime,
      });

      // Only show loading state if we don't have initial data
      const needsDataFetch = !initialPayments || initialPayments.length === 0 || !initialCancellationId;
      if (needsDataFetch) {
        setIsInitializing(true);
      }

      const fetchData = async () => {
        const fetchStartTime = performance.now();
        try {
          // Fetch payments and cancellation ID in parallel
          const promises: Promise<any>[] = [];

          // Fetch payments if not provided
          if (!initialPayments || initialPayments.length === 0) {
            const paymentsFetchStart = performance.now();
            console.log('[RefundModal] ⏱️ Starting payments fetch', { bookingId, timestamp: paymentsFetchStart });

            promises.push(
              import('@/app/actions/dashboard').then((m) => {
                const importTime = performance.now();
                console.log('[RefundModal] ⏱️ Dashboard module imported', {
                  timeSinceStart: importTime - paymentsFetchStart,
                  timestamp: importTime,
                });
                return m.getBookingPayments(bookingId);
              }).then((result) => {
                const paymentsFetchEnd = performance.now();
                console.log('[RefundModal] ⏱️ Payments fetch completed', {
                  timeSinceStart: paymentsFetchEnd - paymentsFetchStart,
                  totalTime: paymentsFetchEnd - fetchStartTime,
                  paymentCount: result.data?.length || 0,
                  timestamp: paymentsFetchEnd,
                });
                return result;
              }),
            );
          } else {
            console.log('[RefundModal] ⏱️ Using initial payments (skipping fetch)', {
              paymentCount: initialPayments.length,
              timestamp: performance.now(),
            });
            promises.push(Promise.resolve({ success: true, data: initialPayments }));
          }

          // Fetch cancellation ID if not provided
          if (!initialCancellationId) {
            const cancellationFetchStart = performance.now();
            console.log('[RefundModal] ⏱️ Starting cancellation ID fetch', { bookingId, timestamp: cancellationFetchStart });

            promises.push(
              fetch(`/api/internal/bookings/${bookingId}/cancellation`, {
                credentials: 'include',
              }).then(async (r) => {
                const fetchTime = performance.now();
                console.log('[RefundModal] ⏱️ Cancellation API response received', {
                  timeSinceStart: fetchTime - cancellationFetchStart,
                  status: r.status,
                  ok: r.ok,
                  timestamp: fetchTime,
                });
                return r.ok ? r.json() : Promise.resolve({ success: false });
              }).then((data) => {
                const cancellationFetchEnd = performance.now();
                console.log('[RefundModal] ⏱️ Cancellation ID fetch completed', {
                  timeSinceStart: cancellationFetchEnd - cancellationFetchStart,
                  totalTime: cancellationFetchEnd - fetchStartTime,
                  hasCancellationId: !!data.data?.cancellation_id,
                  timestamp: cancellationFetchEnd,
                });
                return data;
              }),
            );
          } else {
            console.log('[RefundModal] ⏱️ Using initial cancellation ID (skipping fetch)', {
              cancellationId: initialCancellationId,
              timestamp: performance.now(),
            });
            promises.push(Promise.resolve({ success: true, data: { cancellation_id: initialCancellationId } }));
          }

          const parallelStart = performance.now();
          console.log('[RefundModal] ⏱️ Starting parallel promise resolution', { timestamp: parallelStart });

          const [paymentsResult, cancellationResult] = await Promise.allSettled(promises);

          const parallelEnd = performance.now();
          console.log('[RefundModal] ⏱️ Parallel promises resolved', {
            timeSinceStart: parallelEnd - parallelStart,
            totalTime: parallelEnd - fetchStartTime,
            paymentsStatus: paymentsResult?.status,
            cancellationStatus: cancellationResult?.status,
            timestamp: parallelEnd,
          });

          // Process payments result
          if (paymentsResult?.status === 'fulfilled' && paymentsResult.value.success && paymentsResult.value.data) {
            const paymentsData = Array.isArray(paymentsResult.value.data)
              ? paymentsResult.value.data.map((p: any) => ({
                id: p.id,
                amount: p.amount,
                currency: p.currency || 'USD',
                paymentMethod: p.paymentMethod || 'unknown',
                stripePaymentIntentId: p.stripePaymentIntentId || null,
              }))
              : paymentsResult.value.data;
            setPayments(paymentsData);
            console.log('[RefundModal] ⏱️ Payments state updated', {
              paymentCount: paymentsData.length,
              timestamp: performance.now(),
            });
          }

          // Process cancellation ID result
          if (cancellationResult?.status === 'fulfilled') {
            const cancellationData = cancellationResult.value;
            if (cancellationData.success && cancellationData.data?.cancellation_id) {
              setCancellationId(cancellationData.data.cancellation_id);
              console.log('[RefundModal] ⏱️ Cancellation ID state updated', {
                cancellationId: cancellationData.data.cancellation_id,
                timestamp: performance.now(),
              });
            }
          }

          const fetchEndTime = performance.now();
          console.log('[RefundModal] ⏱️ Data fetch complete', {
            totalTime: fetchEndTime - fetchStartTime,
            timeSinceModalOpen: fetchEndTime - modalOpenTime,
            timestamp: fetchEndTime,
          });
        } catch (error) {
          const errorTime = performance.now();
          console.error('[RefundModal] ❌ Error fetching data', {
            error,
            totalTime: errorTime - fetchStartTime,
            timeSinceModalOpen: errorTime - modalOpenTime,
            timestamp: errorTime,
          });
          setError('Failed to load payment information');
        } finally {
          setIsInitializing(false);
        }
      };

      // Only fetch if we need data
      if (needsDataFetch) {
        fetchData();
      } else {
        // Data already provided, just set state
        setPayments(initialPayments || []);
        setCancellationId(initialCancellationId);
        setIsInitializing(false);
        // Set refund methods if provided
        if (initialRefundMethods && initialRefundMethods.length > 0) {
          setEnabledRefundMethods(initialRefundMethods);
          if (initialRefundMethods[0]) {
            setRefundMethod(initialRefundMethods[0].refundMethod);
          }
        }
      }
    } else if (!isOpen) {
      // Reset state when modal closes
      setPayments(initialPayments || []);
      setCancellationId(initialCancellationId);
      setRefundAmount('');
      setNotes('');
      setError(null);
      setIsInitializing(false);
      // Reset refund methods to initial if provided, otherwise clear
      setEnabledRefundMethods(initialRefundMethods || []);
      // Cleanup quote fetch refs
      lastQuoteParamsRef.current = null;
      if (quoteAbortControllerRef.current) {
        quoteAbortControllerRef.current.abort();
        quoteAbortControllerRef.current = null;
      }
      if (quoteDebounceTimeoutRef.current) {
        clearTimeout(quoteDebounceTimeoutRef.current);
        quoteDebounceTimeoutRef.current = null;
      }
    }
  }, [isOpen, bookingId, initialPayments, initialCancellationId, initialRefundMethods]);

  // Load enabled payment methods and convert to refund methods
  useEffect(() => {
    // If initialRefundMethods are provided, use them and skip fetching
    if (isOpen && initialRefundMethods && initialRefundMethods.length > 0) {
      console.log('[RefundModal] ⏱️ Using initial refund methods (skipping fetch)', {
        methodCount: initialRefundMethods.length,
        timestamp: performance.now(),
      });
      setEnabledRefundMethods(initialRefundMethods);
      if (initialRefundMethods.length > 0 && initialRefundMethods[0]) {
        setRefundMethod(initialRefundMethods[0].refundMethod);
      }
      return;
    }

    // Otherwise, fetch payment methods if we have payments
    if (isOpen && payments.length > 0 && (!initialRefundMethods || initialRefundMethods.length === 0)) {
      const loadRefundMethods = async () => {
        const methodsLoadStart = performance.now();
        console.log('[RefundModal] ⏱️ Starting payment methods load', {
          paymentCount: payments.length,
          timestamp: methodsLoadStart,
        });
        try {
          const importStart = performance.now();
          const { getPaymentOptionsSettings } = await import('@/app/actions/payment-options');
          const importEnd = performance.now();
          console.log('[RefundModal] ⏱️ Payment options module imported', {
            timeSinceStart: importEnd - importStart,
            timestamp: importEnd,
          });

          const settingsFetchStart = performance.now();
          const result = await getPaymentOptionsSettings();
          const settingsFetchEnd = performance.now();
          console.log('[RefundModal] ⏱️ Payment options settings fetched', {
            timeSinceStart: settingsFetchEnd - settingsFetchStart,
            totalTime: settingsFetchEnd - methodsLoadStart,
            timestamp: settingsFetchEnd,
          });

          const hasStripePayments = payments.some(p => p.stripePaymentIntentId);
          const methods: Array<{ refundMethod: RefundMethod; label: string }> = [];

          if (result.success && result.data?.config?.paymentMethods) {
            const enabled = result.data.config.paymentMethods.filter((m: PaymentMethodOption) => m.enabled);

            for (const method of enabled) {
              const refundMethod = mapPaymentMethodToRefundMethod(method.id, hasStripePayments);
              if (refundMethod) {
                // Special handling for Stripe - show both automatic and manual if Stripe payments exist
                if (method.id === 'stripe' && hasStripePayments) {
                  methods.push(
                    { refundMethod: 'stripe_automatic', label: `${method.fullName} (Automatic)` },
                    { refundMethod: 'stripe_manual', label: `${method.fullName} (Manual)` },
                  );
                } else {
                  methods.push({ refundMethod, label: method.fullName });
                }
              }
            }
          } else {
            // Fallback to default methods
            const defaults = getDefaultPaymentMethods().filter(m => m.enabled);
            for (const method of defaults) {
              const refundMethod = mapPaymentMethodToRefundMethod(method.id, hasStripePayments);
              if (refundMethod) {
                if (method.id === 'stripe' && hasStripePayments) {
                  methods.push(
                    { refundMethod: 'stripe_automatic', label: `${method.fullName} (Automatic)` },
                    { refundMethod: 'stripe_manual', label: `${method.fullName} (Manual)` },
                  );
                } else {
                  methods.push({ refundMethod, label: method.fullName });
                }
              }
            }
          }

          setEnabledRefundMethods(methods);

          // Set default refund method to first enabled method
          if (methods.length > 0 && methods[0]) {
            setRefundMethod(methods[0].refundMethod);
          }

          const methodsLoadEnd = performance.now();
          console.log('[RefundModal] ⏱️ Payment methods load complete', {
            totalTime: methodsLoadEnd - methodsLoadStart,
            methodCount: methods.length,
            timestamp: methodsLoadEnd,
          });
        } catch (error) {
          const errorTime = performance.now();
          console.error('[RefundModal] ❌ Error loading payment options', {
            error,
            totalTime: errorTime - methodsLoadStart,
            timestamp: errorTime,
          });
          // Fallback to defaults on error
          const defaults = getDefaultPaymentMethods().filter(m => m.enabled);
          const hasStripePayments = payments.some(p => p.stripePaymentIntentId);
          const methods: Array<{ refundMethod: RefundMethod; label: string }> = [];

          for (const method of defaults) {
            const refundMethod = mapPaymentMethodToRefundMethod(method.id, hasStripePayments);
            if (refundMethod) {
              if (method.id === 'stripe' && hasStripePayments) {
                methods.push(
                  { refundMethod: 'stripe_automatic', label: `${method.fullName} (Automatic)` },
                  { refundMethod: 'stripe_manual', label: `${method.fullName} (Manual)` },
                );
              } else {
                methods.push({ refundMethod, label: method.fullName });
              }
            }
          }

          setEnabledRefundMethods(methods);
          if (methods.length > 0 && methods[0]) {
            setRefundMethod(methods[0].refundMethod);
          }
        }
      };

      loadRefundMethods();
    }
  }, [isOpen, payments, initialRefundMethods]);

  // Calculate total paid and set default currency
  useEffect(() => {
    if (payments.length > 0) {
      const totalPaid = payments.reduce((sum, p) => sum + p.amount, 0);
      setRefundAmount(totalPaid.toFixed(2));
      setRefundCurrency(payments[0]?.currency || 'USD');
    }
  }, [payments]);

  const fetchRefundQuote = useCallback(async (amount: number, method: RefundMethod, signal?: AbortSignal) => {
    if (!cancellationId) {
      return;
    }

    const quoteStart = performance.now();
    console.log('[RefundModal] ⏱️ fetchRefundQuote called', {
      cancellationId,
      amount,
      method,
      timestamp: quoteStart,
    });

    try {
      const fetchStart = performance.now();
      const response = await fetch(
        `/api/internal/cancellations/${cancellationId}/refund/quote?amount=${amount}&method=${method}&currency=${encodeURIComponent(refundCurrency)}`,
        {
          credentials: 'include',
          signal, // Add abort signal
        },
      );

      if (signal?.aborted) {
        console.log('[RefundModal] ⏱️ Quote fetch aborted');
        return;
      }

      const fetchEnd = performance.now();
      console.log('[RefundModal] ⏱️ Quote API response received', {
        timeSinceStart: fetchEnd - fetchStart,
        status: response.status,
        timestamp: fetchEnd,
      });

      const data = await response.json();

      if (signal?.aborted) {
        console.log('[RefundModal] ⏱️ Quote fetch aborted after parse');
        return;
      }

      const parseEnd = performance.now();
      console.log('[RefundModal] ⏱️ Quote response parsed', {
        timeSinceStart: parseEnd - fetchEnd,
        totalTime: parseEnd - quoteStart,
        timestamp: parseEnd,
      });

      if (response.ok && data.data) {
        // Map snake_case API response to camelCase
        setQuote({
          canRefund: data.data.can_refund ?? false,
          reason: data.data.reason,
          refundableAmount: data.data.refundable_amount ?? 0,
          maxRefundable: data.data.max_refundable ?? 0,
          policyResult: data.data.policy,
        });
      } else {
        setError(data.message || 'Failed to fetch refund quote');
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        console.log('[RefundModal] ⏱️ Quote fetch cancelled');
        return;
      }
      console.error('Failed to fetch refund quote:', err);
    }
  }, [cancellationId, refundCurrency]);

  const fetchRefundQuoteByBooking = useCallback(async (amount: number, method: RefundMethod, signal?: AbortSignal) => {
    if (!bookingId) {
      return;
    }

    const quoteStart = performance.now();
    console.log('[RefundModal] ⏱️ fetchRefundQuoteByBooking called', {
      bookingId,
      amount,
      method,
      timestamp: quoteStart,
    });

    try {
      const fetchStart = performance.now();
      // Use bookingCode route (it handles numeric IDs)
      const response = await fetch(
        `/api/internal/bookings/${bookingId}/refund/quote?amount=${amount}&method=${method}&currency=${encodeURIComponent(refundCurrency)}`,
        {
          credentials: 'include',
          signal, // Add abort signal
        },
      );

      if (signal?.aborted) {
        console.log('[RefundModal] ⏱️ Quote fetch aborted');
        return;
      }

      const fetchEnd = performance.now();
      console.log('[RefundModal] ⏱️ Quote by booking API response received', {
        timeSinceStart: fetchEnd - fetchStart,
        status: response.status,
        timestamp: fetchEnd,
      });

      const data = await response.json();

      if (signal?.aborted) {
        console.log('[RefundModal] ⏱️ Quote fetch aborted after parse');
        return;
      }

      const parseEnd = performance.now();
      console.log('[RefundModal] ⏱️ Quote by booking response parsed', {
        timeSinceStart: parseEnd - fetchEnd,
        totalTime: parseEnd - quoteStart,
        timestamp: parseEnd,
      });

      if (response.ok && data.data) {
        // Map snake_case API response to camelCase
        setQuote({
          canRefund: data.data.can_refund ?? false,
          reason: data.data.reason,
          refundableAmount: data.data.refundable_amount ?? 0,
          maxRefundable: data.data.max_refundable ?? 0,
          policyResult: data.data.policy,
        });
      } else {
        setError(data.message || 'Failed to fetch refund quote');
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        console.log('[RefundModal] ⏱️ Quote fetch cancelled');
        return;
      }
      console.error('Failed to fetch refund quote:', err);
    }
  }, [bookingId, refundCurrency]);

  // Optimized quote fetch effect with debouncing and request cancellation
  useEffect(() => {
    // Clear any pending debounce
    if (quoteDebounceTimeoutRef.current) {
      clearTimeout(quoteDebounceTimeoutRef.current);
      quoteDebounceTimeoutRef.current = null;
    }

    // Cancel any in-flight request
    if (quoteAbortControllerRef.current) {
      quoteAbortControllerRef.current.abort();
      quoteAbortControllerRef.current = null;
    }

    // Check if we have all required data
    if (!isOpen || !refundAmount || !refundMethod || (!cancellationId && !bookingId)) {
      return;
    }

    const amount = Number.parseFloat(refundAmount);
    if (!pending && (!Number.isFinite(amount) || amount <= 0)) {
      return;
    }

    // Check if this is a duplicate request (same parameters)
    const currentParams = { amount, method: refundMethod, cancellationId, bookingId, currency: refundCurrency };
    if (lastQuoteParamsRef.current
      && lastQuoteParamsRef.current.amount === currentParams.amount
      && lastQuoteParamsRef.current.method === currentParams.method
      && lastQuoteParamsRef.current.cancellationId === currentParams.cancellationId
      && lastQuoteParamsRef.current.bookingId === currentParams.bookingId
      && lastQuoteParamsRef.current.currency === currentParams.currency) {
      console.log('[RefundModal] ⏱️ Skipping duplicate quote request', currentParams);
      return;
    }

    // Create new abort controller for this request
    const abortController = new AbortController();
    quoteAbortControllerRef.current = abortController;

    // Debounce: immediate fetch for initial load, delayed for user edits
    const isInitialLoad = !lastQuoteParamsRef.current;
    const debounceDelay = isInitialLoad ? 0 : 500; // 500ms debounce for user edits

    quoteDebounceTimeoutRef.current = setTimeout(() => {
      const quoteFetchStart = performance.now();
      console.log('[RefundModal] ⏱️ Fetching refund quote', {
        amount,
        refundMethod,
        cancellationId,
        bookingId,
        isInitialLoad,
        timestamp: quoteFetchStart,
      });

      // Store params to prevent duplicates
      lastQuoteParamsRef.current = currentParams;

      const quotePromise = cancellationId
        ? fetchRefundQuote(amount, refundMethod, abortController.signal)
        : fetchRefundQuoteByBooking(amount, refundMethod, abortController.signal);

      quotePromise.then(() => {
        if (!abortController.signal.aborted) {
          const quoteFetchEnd = performance.now();
          console.log('[RefundModal] ⏱️ Refund quote fetch complete', {
            totalTime: quoteFetchEnd - quoteFetchStart,
            timestamp: quoteFetchEnd,
          });
        }
      });
    }, debounceDelay);

    // Cleanup function
    return () => {
      if (quoteDebounceTimeoutRef.current) {
        clearTimeout(quoteDebounceTimeoutRef.current);
        quoteDebounceTimeoutRef.current = null;
      }
      if (quoteAbortControllerRef.current) {
        quoteAbortControllerRef.current.abort();
        quoteAbortControllerRef.current = null;
      }
    };
  }, [isOpen, cancellationId, bookingId, refundAmount, refundMethod, refundCurrency, fetchRefundQuote, fetchRefundQuoteByBooking]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (submitting.current) return;

    if (!pending && !cancellationId && !bookingId) {
      setError('Cannot process refund: Booking information is missing.');
      return;
    }

    const amount = Number.parseFloat(refundAmount);
    if (!pending && (isNaN(amount) || amount <= 0)) {
      setError('Refund amount must be greater than zero');
      return;
    }

    submitting.current = true;
    setIsLoading(true);
    setError(null);

    try {
      const submission = pending ?? {
        key: service ? crypto.randomUUID() : '',
        cancellationId,
        body: { refund_amount: amount, refund_currency: refundCurrency, refund_method: refundMethod, notes: notes || null },
      };
      if (service) {
        sessionStorage.setItem(storageKey, JSON.stringify(submission));
        setPending(submission);
      }
      const apiUrl = submission.cancellationId
        ? `/api/internal/cancellations/${submission.cancellationId}/refund`
        : `/api/internal/bookings/${bookingId}/refund`;

      const response = await fetch(apiUrl, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(service ? { 'Idempotency-Key': submission.key } : {}),
        },
        body: JSON.stringify(submission.body),
      });

      const data = await response.json();
      if (data.data?.refund?.operation_id && data.data.refund.status === 'pending') {
        setError(data.data.message || 'Refund is pending confirmation.');
        return;
      }
      if (service && ((response.ok && data.success === true && data.data?.refund)
        || data.data?.retryable === false || data.data?.status === 'failed')) {
        sessionStorage.removeItem(storageKey);
        setPending(null);
      }
      if (response.ok && data.success === true && data.data?.refund) {
        onSuccess();
        onClose();
        // Reset form
        setRefundAmount('');
        setNotes('');
        // Reset to first enabled method
        if (enabledRefundMethods.length > 0 && enabledRefundMethods[0]) {
          setRefundMethod(enabledRefundMethods[0].refundMethod);
        }
      } else {
        setError(data.message || 'Failed to process refund');
      }
    } catch (err) {
      console.error('Failed to process refund:', err);
      setError('Failed to process refund. Please try again.');
    } finally {
      submitting.current = false;
      setIsLoading(false);
    }
  };

  const totalPaid = payments.length > 0 ? payments.reduce((sum, p) => sum + p.amount, 0) : 0;
  const hasStripePayments = payments.length > 0 && payments.some(p => p.stripePaymentIntentId);

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Process Refund</DialogTitle>
          <DialogDescription>
            Process refund for
            {' '}
            {bookingCode ? `booking ${bookingCode}` : `booking #${bookingId}`}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Payment Summary */}
          <div className="rounded-lg border bg-muted/50 p-4">
            <h3 className="mb-2 font-semibold">Payment Summary</h3>
            <div className="space-y-1 text-sm">
              {isInitializing
                ? (
                    <div className="text-muted-foreground">Loading payment information...</div>
                  )
                : payments.length === 0
                  ? (
                      <div className="text-muted-foreground">No payments found</div>
                    )
                  : (
                      <>
                        {payments.map((payment, index) => (
                          <div key={payment.id} className="flex justify-between">
                            <span>
                              Payment
                              {' '}
                              {index + 1}
                              {' '}
                              (
                              {payment.paymentMethod}
                              )
                            </span>
                            <span className="font-medium">
                              {payment.currency}
                              {' '}
                              {payment.amount.toFixed(2)}
                            </span>
                          </div>
                        ))}
                        {payments.length > 0 && (
                          <div className="flex justify-between border-t pt-2 font-semibold">
                            <span>Total Paid</span>
                            <span>
                              {refundCurrency}
                              {' '}
                              {totalPaid.toFixed(2)}
                            </span>
                          </div>
                        )}
                      </>
                    )}
            </div>
          </div>

          {/* Warning if cancellation ID is missing */}
          {!cancellationId && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950/20">
              <h3 className="mb-2 font-semibold text-amber-800 dark:text-amber-200">Notice</h3>
              <div className="text-sm text-amber-700 dark:text-amber-300">
                This refund is not linked to a cancellation record.
              </div>
            </div>
          )}

          {/* Refund Policy Info */}
          {quote && (
            <div className={`rounded-lg border p-4 ${
              quote.canRefund
                ? 'border-green-200 bg-green-50 dark:border-green-800 dark:bg-green-950'
                : 'border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-950'
            }`}
            >
              <h3 className="mb-2 font-semibold">Refund Policy</h3>
              {quote.canRefund
                ? (
                    <div className="space-y-1 text-sm">
                      <div>
                        <span className="font-medium">Maximum Refundable:</span>
                        {' '}
                        {refundCurrency}
                        {' '}
                        {quote.maxRefundable.toFixed(2)}
                      </div>
                      {quote.policyResult && (
                        <>
                          <div>
                            <span className="font-medium">Refundable Amount:</span>
                            {' '}
                            {refundCurrency}
                            {' '}
                            {quote.policyResult.refundableAmount.toFixed(2)}
                            {' '}
                            (
                            {quote.policyResult.refundPercentage.toFixed(0)}
                            %)
                          </div>
                          {quote.policyResult.message && (
                            <div className="text-muted-foreground">{quote.policyResult.message}</div>
                          )}
                        </>
                      )}
                    </div>
                  )
                : (
                    <div className="text-sm text-destructive">{quote.reason || 'Refund is not allowed'}</div>
                  )}
            </div>
          )}

          {pending && (
            <p role="status">
              Retry the saved refund for {pending.body.refund_currency} {pending.body.refund_amount.toFixed(2)}.
            </p>
          )}
          <fieldset disabled={pending !== null || isLoading} className="space-y-4">
            {/* Refund Amount */}
            <div className="space-y-2">
              <label htmlFor="refundAmount" className="text-sm font-medium">
                Refund Amount
              </label>
              <div className="flex gap-2">
                <Input
                  id="refundAmount"
                  type="number"
                  step="0.01"
                  min="0"
                  max={totalPaid}
                  value={refundAmount}
                  onChange={e => setRefundAmount(e.target.value)}
                  placeholder="0.00"
                  required
                  className="flex-1"
                />
                <Input
                  type="text"
                  value={refundCurrency}
                  onChange={e => setRefundCurrency(e.target.value.toUpperCase())}
                  className="w-20"
                  required
                  disabled={isInitializing || isLoading}
                />
              </div>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setRefundAmount(totalPaid.toFixed(2))}
                >
                  Full Refund
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setRefundAmount((totalPaid * 0.5).toFixed(2))}
                >
                  50%
                </Button>
              </div>
            </div>

            {/* Refund Method */}
            <div className="space-y-2">
              <Label className="text-sm font-medium">
                Refund Method
                {' '}
                <span className="text-red-500">*</span>
              </Label>
              {enabledRefundMethods.length === 0
                ? (
                    <div className="flex h-10 w-full items-center rounded-md border border-input bg-muted px-3 py-2 text-sm text-muted-foreground">
                      Loading payment methods...
                    </div>
                  )
                : (
                    <select
                      value={refundMethod}
                      onChange={e => setRefundMethod(e.target.value as RefundMethod)}
                      disabled={isInitializing || isLoading}
                      className="h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
                      required
                    >
                      {enabledRefundMethods.map(method => (
                        <option key={method.refundMethod} value={method.refundMethod}>
                          {method.label}
                        </option>
                      ))}
                    </select>
                  )}
            </div>

            {/* Notes */}
            <div className="space-y-2">
              <label htmlFor="notes" className="text-sm font-medium">
                Notes (Optional)
              </label>
              <Textarea
                id="notes"
                value={notes}
                onChange={e => setNotes(e.target.value)}
                placeholder="Additional notes about this refund"
                rows={3}
              />
            </div>

          </fieldset>

          {/* Error Message */}
          {error && (
            <div className="rounded-lg border border-destructive bg-destructive/10 p-3 text-sm text-destructive">
              {error}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={isInitializing || isLoading}>
              Close
            </Button>
            <Button
              type="submit"
              variant="default"
              disabled={isLoading || (!pending && (isInitializing || payments.length === 0 || (!cancellationId && !bookingId) || (quote !== null && !quote.canRefund)))}
            >
              {isLoading ? 'Processing...' : pending ? 'Retry Refund' : 'Issue Refund'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
