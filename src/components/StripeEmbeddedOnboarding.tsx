/**
 * Stripe Embedded Onboarding Component
 *
 * ⚠️ CRITICAL CODE WARNING:
 * This component uses server-side status polling (pollServerStatus function) as the PRIMARY
 * method to detect completion. This is necessary because:
 * - Stripe's completion message is in shadow DOM/iframe (not accessible via DOM queries)
 * - Stripe's 'complete' event may not fire consistently
 *
 * The server-side polling MUST NOT be removed or disabled - it's the only reliable way to
 * detect completion and auto-redirect to the success step.
 *
 * Last verified working: 2025-10-31
 */
'use client';
import { loadConnectAndInitialize } from '@stripe/connect-js';
import { useEffect, useRef } from 'react';

type Props = {
  clientSecret: string;
  accountId?: string;
  onComplete?: () => void;
  onError?: (error: string) => void;
};

export default function StripeEmbeddedOnboarding({
  clientSecret,
  accountId,
  onComplete,
  onError,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Completion flag that survives remounts and prevents duplicate calls
  const completionHandledRef = useRef(false);
  // Timeout ID for polling - accessible in cleanup
  const pollTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const DEBUG = process.env.NEXT_PUBLIC_DEBUG_STRIPE === '1' && process.env.NODE_ENV !== 'production';

  // Centralized function to hide container and handle completion
  const handleCompletion = () => {
    // Prevent duplicate calls
    if (completionHandledRef.current) {
      if (DEBUG) {
        console.log('⚠️ Completion already handled, skipping duplicate call');
      }
      return;
    }

    completionHandledRef.current = true;

    // Stop polling immediately
    if (pollTimeoutRef.current) {
      clearTimeout(pollTimeoutRef.current);
      pollTimeoutRef.current = null;
    }
    // Clean up global poller flag
    if (typeof window !== 'undefined' && accountId) {
      const globalPollKey = `stripe_poll_${accountId}`;
      delete (window as any)[globalPollKey];
    }

    // Aggressively hide container immediately (synchronous DOM manipulation)
    if (containerRef.current) {
      const container = containerRef.current;
      container.innerHTML = '';
      container.style.cssText = 'display: none !important; visibility: hidden !important; opacity: 0 !important; position: absolute !important; left: -9999px !important; pointer-events: none !important; height: 0 !important; width: 0 !important; overflow: hidden !important;';

      // Also hide parent if possible
      if (container.parentElement) {
        container.parentElement.style.cssText = 'display: none !important; visibility: hidden !important;';
      }
    }

    if (DEBUG) {
      console.log('✅ Completion handled, calling onComplete callback');
    }
    // Call onComplete immediately (no delays, no async operations)
    onComplete?.();
  };

  useEffect(() => {
    if (!clientSecret) {
      console.error('No client secret provided');
      onError?.('No client secret provided');
      return;
    }

    // Reset completion flag when component remounts with new clientSecret
    // But don't reset if accountId is the same (prevents false resets during normal remounts)
    const currentAccountId = accountId;
    const previousAccountId = containerRef.current?.dataset.accountId;
    if (currentAccountId && currentAccountId !== previousAccountId) {
      if (DEBUG) {
        console.log('🔄 New account ID detected, resetting completion flag');
      }
      completionHandledRef.current = false;
    }

    let isMounted = true;
    let statusPollingStopped = false;

    (async () => {
      try {
        // Check if publishable key is available
        const publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
        if (DEBUG) {
          console.log('Publishable key available:', !!publishableKey);
          console.log('Publishable key starts with:', `${publishableKey?.substring(0, 10)}...`);
        }

        if (!publishableKey) {
          throw new Error('Stripe publishable key not found. Please check your environment variables.');
        }

        if (DEBUG) {
          console.log('Initializing Stripe Connect with client secret:', `${clientSecret.substring(0, 20)}...`);
        }

        const stripeConnect = await loadConnectAndInitialize({
          publishableKey,
          fetchClientSecret: async () => {
            if (DEBUG) {
              console.log('Creating fresh account session...');
            }
            // Create a new account session each time to avoid reuse issues
            try {
              const response = await fetch('/api/stripe/embedded-onboarding', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  accountId, // Pass the account ID if available
                  country: 'GB', // Use the same country as before
                }),
              });

              if (!response.ok) {
                const errorData = await response.json();
                throw new Error(errorData.error || 'Failed to create new account session');
              }

              const data = await response.json();
              if (DEBUG) {
                console.log('Created fresh account session:', `${data.clientSecret.substring(0, 20)}...`);
              }
              return data.clientSecret;
            } catch (error) {
              console.error('Failed to create fresh account session:', error);
              // Fallback to the original client secret as last resort
              if (DEBUG) {
                console.log('Falling back to original client secret');
              }
              return clientSecret;
            }
          },
          appearance: {
            overlays: 'dialog',
            variables: {
              colorPrimary: '#0070f3',
            },
          },
          // Add locale and other options
          locale: 'en',
        });

        if (!isMounted) {
          return;
        }

        if (DEBUG) {
          console.log('Stripe Connect initialized successfully');
        }

        const onboardingComponent = stripeConnect.create('account-onboarding');
        if (DEBUG) {
          console.log('Onboarding component created:', onboardingComponent);
          console.log('Component is a web component:', onboardingComponent instanceof HTMLElement);
        }

        /**
         * Event listener for Stripe's 'complete' event.
         * NOTE: This may not fire consistently. Server-side status polling (below) is the primary detection method.
         * This is kept as a fallback but should not be relied upon.
         */
        onboardingComponent.addEventListener('complete', () => {
          if (DEBUG) {
            console.log('🎉✅ Onboarding completed via Stripe event listener (fallback method)');
          }
          // Use centralized completion handler
          handleCompletion();
        });

        onboardingComponent.addEventListener('error', (event: any) => {
          console.error('❌ Onboarding error:', event);
          onError?.(event.detail?.message || 'Onboarding failed');
        });

        // Also listen for other completion events
        onboardingComponent.addEventListener('ready', () => {
          if (DEBUG) {
            console.log('✅ Onboarding component is ready');
          }
        });

        onboardingComponent.addEventListener('load', () => {
          if (DEBUG) {
            console.log('✅ Onboarding component loaded');
          }
        });

        // Listen for all events to see what Stripe is emitting
        if (DEBUG) {
          const eventTypes = ['complete', 'error', 'ready', 'load', 'change', 'focus', 'blur'];
          eventTypes.forEach((eventType) => {
            onboardingComponent.addEventListener(eventType, (e: any) => {
              console.log(`📢 Stripe event fired: ${eventType}`, e);
            });
          });
        }

        if (containerRef.current && isMounted) {
          if (DEBUG) {
            console.log('Container element found, attempting to mount...');
          }

          // Clear any existing content and store accountId for tracking
          containerRef.current.innerHTML = '';
          if (accountId) {
            containerRef.current.dataset.accountId = accountId;
          }

          try {
            // Since it's a web component, we need to append it directly to the container
            if (DEBUG) {
              console.log('Appending web component to container...');
            }
            containerRef.current.appendChild(onboardingComponent);
            if (DEBUG) {
              console.log('Onboarding component mounted successfully');
            }

            // Add a loading indicator
            const loadingDiv = document.createElement('div');
            loadingDiv.innerHTML = '<div style="padding: 20px; text-align: center; color: #666;">Loading Stripe onboarding form...</div>';
            containerRef.current.appendChild(loadingDiv);

            /**
             * Client-side text monitoring (FALLBACK ONLY)
             * NOTE: This is unreliable because Stripe's completion message is in shadow DOM/iframe.
             * Server-side status polling (pollServerStatus) is the PRIMARY method that actually works.
             * This is kept as a secondary fallback but should not be relied upon.
             */
            const startCompletionMonitoring = () => {
              if (DEBUG) {
                console.log('🔍 Starting client-side completion monitoring (fallback method)...');
              }
              let checkCount = 0;
              const maxChecks = 300; // Check for 2.5 minutes (300 * 500ms)

              const checkForCompletion = () => {
                if (!isMounted) {
                  if (DEBUG) {
                    console.log('⚠️ Component unmounted, stopping monitoring');
                  }
                  return;
                }

                checkCount++;
                const container = containerRef.current;
                if (!container) {
                  if (DEBUG) {
                    console.log('⚠️ Container not found, stopping monitoring');
                  }
                  return;
                }

                const containerText = container.innerText || container.textContent || '';
                const containerHTML = container.innerHTML || '';

                // Log what we're seeing
                if (DEBUG && checkCount === 1) {
                  console.log('📋 First check - Container text length:', containerText.length);
                  console.log('📋 First check - Container HTML length:', containerHTML.length);
                  console.log('📋 First check - Container text preview:', containerText.substring(0, 200));
                }

                // Check for completion messages (case-insensitive)
                const lowerText = containerText.toLowerCase();
                const lowerHTML = containerHTML.toLowerCase();

                const completionIndicators = [
                  'information submitted',
                  'thanks for adding information',
                  'we will review the information',
                  'review the information you submitted',
                  'account is under review',
                ];

                // Check each indicator
                for (const indicator of completionIndicators) {
                  if (lowerText.includes(indicator) || lowerHTML.includes(indicator)) {
                    if (DEBUG) {
                      console.log('✅✅✅ COMPLETION DETECTED via text monitoring (fallback)! Indicator:', indicator);
                    }

                    // Use centralized completion handler (prevents duplicate calls)
                    handleCompletion();
                    return;
                  }
                }

                // Log progress every 10 checks (5 seconds)
                if (DEBUG && checkCount % 10 === 0) {
                  console.log(`🔍 Checking for completion (${checkCount}/${maxChecks})`);
                  console.log(`📋 Container text preview (${containerText.length} chars):`, containerText.substring(0, 150));
                  console.log(`📋 Container has children:`, container.children.length);

                  // Check if there's a Stripe element
                  const stripeElement = container.querySelector('stripe-connect-account-onboarding');
                  if (stripeElement) {
                    console.log(`📋 Stripe element found, children:`, stripeElement.children.length);
                  }
                }

                // Continue checking every 500ms
                if (checkCount < maxChecks) {
                  setTimeout(checkForCompletion, 500);
                } else {
                  console.log('⚠️ Completion monitoring timeout after', maxChecks, 'checks');
                  console.log('📋 Final container text:', containerText);
                  console.log('📋 Final container HTML:', containerHTML.substring(0, 500));
                }
              };

              // Start monitoring after a short delay
              console.log('⏰ Will start monitoring in 1 second...');
              setTimeout(checkForCompletion, 1000);
            };

            // Check if content is visible after a delay
            setTimeout(() => {
              console.log('Container content after mount:', containerRef.current?.innerHTML);
              console.log('Container children count:', containerRef.current?.children.length);

              // Check if Stripe content is actually visible
              const stripeElement = containerRef.current?.querySelector('stripe-connect-account-onboarding');
              const hasStripeContent = containerRef.current
                && stripeElement
                && stripeElement.children.length > 0;

              console.log('Stripe element found:', !!stripeElement);
              console.log('Stripe element children:', stripeElement?.children.length);

              if (hasStripeContent) {
                loadingDiv.remove();
                console.log('Stripe content loaded successfully');

                // Start monitoring for completion message
                startCompletionMonitoring();
              } else {
                console.log('Stripe content not visible, checking if account is already completed...');

                // Check if the message indicates the account is already set up
                const containerText = containerRef.current?.innerText || containerRef.current?.textContent || '';
                const lowerText = containerText.toLowerCase();
                if (lowerText.includes('information submitted') || lowerText.includes('thanks for adding information')) {
                  if (DEBUG) {
                    console.log('Account onboarding already completed (under review), redirecting immediately');
                  }
                  // Use centralized completion handler
                  handleCompletion();
                  return;
                }

                // Still start monitoring in case content appears later
                startCompletionMonitoring();

                loadingDiv.innerHTML = `
                  <div style="padding: 20px; text-align: center; color: #666;">
                    <p>Loading Stripe onboarding form...</p>
                    <p style="font-size: 12px; margin-top: 10px;">
                      If this takes too long, the form will redirect to Stripe's website.
                    </p>
                  </div>
                `;
              }
            }, 3000);

            /**
             * ⚠️ CRITICAL: Server-Side Status Polling - PRIMARY COMPLETION DETECTION METHOD
             *
             * This is the SINGLE SOURCE OF TRUTH for completion detection.
             *
             * Why this approach works:
             * 1. Stripe's embedded component completion message appears in shadow DOM or iframe
             *    which is not accessible via standard DOM queries (innerText, textContent fail)
             * 2. Stripe's 'complete' event listener may not fire consistently
             * 3. Server-side status check directly queries Stripe API for account.details_submitted
             *    which is the authoritative source of truth
             *
             * How it works:
             * - Polls /api/stripe/embedded-onboarding every 500ms for fast detection
             * - Checks accountStatus.details_submitted or charges_enabled from Stripe
             * - When true, uses centralized handleCompletion() which prevents duplicate calls
             *
             * IMPORTANT: This is the PRIMARY method. All other detection methods are fallbacks only.
             *
             * Last verified working: 2025-10-31
             */
            let statusPollCount = 0;
            const maxStatusPolls = 60; // ~2 minutes at 2000ms interval
            const pollInterval = 2000; // 2 seconds instead of 500ms

            // Global singleton to prevent multiple pollers for the same account
            const globalPollKey = `stripe_poll_${accountId || 'unknown'}`;
            if (typeof window !== 'undefined' && (window as any)[globalPollKey]) {
              if (DEBUG) {
                console.log('🛑 Polling already active for this account, skipping duplicate');
              }
              return;
            }
            if (typeof window !== 'undefined') {
              (window as any)[globalPollKey] = true;
            }

            const stopStatusPolling = () => {
              statusPollingStopped = true;
              if (pollTimeoutRef.current) {
                clearTimeout(pollTimeoutRef.current);
                pollTimeoutRef.current = null;
              }
              if (typeof window !== 'undefined') {
                delete (window as any)[globalPollKey];
              }
            };

            const pollServerStatus = async () => {
              // Check completion flag first - prevents unnecessary polling after completion
              if (!isMounted || statusPollingStopped || completionHandledRef.current) {
                if (DEBUG && completionHandledRef.current) {
                  console.log('🛑 Server polling stopped - completion already handled');
                }
                stopStatusPolling();
                return;
              }

              statusPollCount++;
              try {
                if (!accountId) {
                  // No account ID yet, continue polling (account might be created soon)
                  if (statusPollCount < maxStatusPolls) {
                    pollTimeoutRef.current = setTimeout(pollServerStatus, pollInterval);
                  } else {
                    stopStatusPolling();
                  }
                  return;
                }

                const params = new URLSearchParams({
                  accountId,
                  country: 'GB',
                  _: Date.now().toString(),
                });
                const res = await fetch(`/api/stripe/embedded-onboarding?${params.toString()}`, {
                  method: 'GET',
                  headers: { 'Cache-Control': 'no-store' },
                });

                if (res.ok) {
                  const data = await res.json();
                  const detailsSubmitted = !!data?.accountStatus?.details_submitted;
                  const chargesEnabled = !!data?.accountStatus?.charges_enabled;

                  if (detailsSubmitted || chargesEnabled) {
                    if (DEBUG) {
                      console.log('✅✅✅ PRIMARY METHOD: Server-side status indicates completion.');
                      console.log('   details_submitted:', detailsSubmitted, 'charges_enabled:', chargesEnabled);
                    }

                    stopStatusPolling();
                    // Use centralized completion handler (prevents duplicates, handles hiding)
                    handleCompletion();
                  }
                } else {
                  const err = await res.text();
                  if (DEBUG) {
                    console.log('Status poll response not OK:', res.status, err);
                  }
                }
              } catch (e) {
                if (DEBUG) {
                  console.log('Status poll error:', e);
                }
              } finally {
                // Continue polling unless stopped or completion handled
                if (!statusPollingStopped && !completionHandledRef.current && statusPollCount < maxStatusPolls) {
                  pollTimeoutRef.current = setTimeout(pollServerStatus, pollInterval);
                } else {
                  stopStatusPolling();
                  if (statusPollCount >= maxStatusPolls) {
                    if (DEBUG) {
                      console.log('⚠️ Server-side status polling timeout after', maxStatusPolls, 'checks');
                    }
                  }
                }
              }
            };

            // Start server-side status polling immediately - PRIMARY completion detection method
            if (DEBUG) {
              console.log('🔄 PRIMARY: Starting server-side status polling for account:', accountId);
            }
            pollServerStatus();
          } catch (mountError) {
            console.error('Mount error:', mountError);
            const errorMessage = mountError instanceof Error ? mountError.message : 'Unknown mount error';

            // Show error message in container
            if (containerRef.current) {
              containerRef.current.innerHTML = `
                <div style="padding: 20px; text-align: center; color: #e74c3c; border: 1px solid #e74c3c; border-radius: 4px; background: #fdf2f2;">
                  <h3>Error Loading Stripe Onboarding</h3>
                  <p>${errorMessage}</p>
                  <p>Please try refreshing the page.</p>
                </div>
              `;
            }

            throw new Error(`Failed to mount component: ${errorMessage}`);
          }
        } else {
          throw new Error('Container element not found');
        }
      } catch (error) {
        if (isMounted) {
          console.error('Failed to initialize Stripe Connect:', error);
          console.error('Error details:', {
            message: error instanceof Error ? error.message : 'Unknown error',
            stack: error instanceof Error ? error.stack : undefined,
            name: error instanceof Error ? error.name : undefined,
          });
          onError?.(error instanceof Error ? error.message : 'Failed to initialize Stripe Connect');
        }
      }
    })();

    return () => {
      isMounted = false;
      statusPollingStopped = true;
      // Clear polling timeout on unmount
      if (pollTimeoutRef.current) {
        clearTimeout(pollTimeoutRef.current);
        pollTimeoutRef.current = null;
      }
      // Clean up global poller flag
      if (typeof window !== 'undefined' && accountId) {
        const globalPollKey = `stripe_poll_${accountId}`;
        delete (window as any)[globalPollKey];
      }
      // Don't reset completionHandledRef here - it should persist across remounts
      // to prevent duplicate completion handling
    };
    // Note: We intentionally do NOT include onComplete and onError in dependencies
    // to prevent unnecessary remounts. The functions are stable references.
    // Only remount when clientSecret or accountId actually changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientSecret, accountId]);

  return (
    <div className="w-full">
      <div ref={containerRef} className="min-h-[600px] w-full rounded-lg border border-gray-200 p-4" />
    </div>
  );
}
