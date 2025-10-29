'use client';
import { useEffect, useRef } from 'react';
import { loadConnectAndInitialize } from '@stripe/connect-js';

interface Props {
  clientSecret: string;
  accountId?: string;
  onComplete?: () => void;
  onError?: (error: string) => void;
}

export default function StripeEmbeddedOnboarding({ 
  clientSecret, 
  accountId,
  onComplete, 
  onError 
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!clientSecret) {
      console.error('No client secret provided');
      onError?.('No client secret provided');
      return;
    }

    let isMounted = true;

    (async () => {
      try {
        // Check if publishable key is available
        const publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
        console.log('Publishable key available:', !!publishableKey);
        console.log('Publishable key starts with:', publishableKey?.substring(0, 10) + '...');
        
        if (!publishableKey) {
          throw new Error('Stripe publishable key not found. Please check your environment variables.');
        }

        console.log('Initializing Stripe Connect with client secret:', clientSecret.substring(0, 20) + '...');

        const stripeConnect = await loadConnectAndInitialize({
          publishableKey: publishableKey,
          fetchClientSecret: async () => {
            console.log('Creating fresh account session...');
            // Create a new account session each time to avoid reuse issues
            try {
              const response = await fetch('/api/stripe/embedded-onboarding', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  accountId: accountId, // Pass the account ID if available
                  country: 'GB' // Use the same country as before
                }),
              });
              
              if (!response.ok) {
                const errorData = await response.json();
                throw new Error(errorData.error || 'Failed to create new account session');
              }
              
              const data = await response.json();
              console.log('Created fresh account session:', data.clientSecret.substring(0, 20) + '...');
              return data.clientSecret;
            } catch (error) {
              console.error('Failed to create fresh account session:', error);
              // Fallback to the original client secret as last resort
              console.log('Falling back to original client secret');
              return clientSecret;
            }
          },
          appearance: { 
            overlays: 'dialog',
            variables: {
              colorPrimary: '#0070f3',
            }
          },
          // Add locale and other options
          locale: 'en',
        });

        if (!isMounted) return;

        console.log('Stripe Connect initialized successfully');

        const onboardingComponent = stripeConnect.create('account-onboarding');
        console.log('Onboarding component created:', onboardingComponent);
        console.log('Component is a web component:', onboardingComponent instanceof HTMLElement);
        
                // Add event listeners for completion and errors
                onboardingComponent.addEventListener('complete', () => {
                  console.log('Onboarding completed successfully via event listener!');
                  // Clear the container to hide any completion message
                  if (containerRef.current) {
                    containerRef.current.innerHTML = '';
                  }
                  onComplete?.();
                });
                
                onboardingComponent.addEventListener('error', (event: any) => {
                  console.error('Onboarding error:', event);
                  onError?.(event.detail?.message || 'Onboarding failed');
                });
                
                // Also listen for other completion events
                onboardingComponent.addEventListener('ready', () => {
                  console.log('Onboarding component is ready');
                });
                
                onboardingComponent.addEventListener('load', () => {
                  console.log('Onboarding component loaded');
                });
        
        if (containerRef.current && isMounted) {
          console.log('Container element found, attempting to mount...');
          
          // Clear any existing content
          containerRef.current.innerHTML = '';
          
          try {
            // Since it's a web component, we need to append it directly to the container
            console.log('Appending web component to container...');
            containerRef.current.appendChild(onboardingComponent);
            console.log('Onboarding component mounted successfully');
            
            // Add a loading indicator
            const loadingDiv = document.createElement('div');
            loadingDiv.innerHTML = '<div style="padding: 20px; text-align: center; color: #666;">Loading Stripe onboarding form...</div>';
            containerRef.current.appendChild(loadingDiv);
            
            // Check if content is visible after a delay
            setTimeout(() => {
              console.log('Container content after mount:', containerRef.current?.innerHTML);
              console.log('Container children count:', containerRef.current?.children.length);
              
              // Check if Stripe content is actually visible
              const stripeElement = containerRef.current?.querySelector('stripe-connect-account-onboarding');
              const hasStripeContent = containerRef.current && 
                stripeElement &&
                stripeElement.children.length > 0;
              
              console.log('Stripe element found:', !!stripeElement);
              console.log('Stripe element children:', stripeElement?.children.length);
              console.log('Stripe element innerHTML:', stripeElement?.innerHTML);
              
              if (hasStripeContent) {
                loadingDiv.remove();
                console.log('Stripe content loaded successfully');
                
                // Start monitoring for completion message
                startCompletionMonitoring();
              } else {
                console.log('Stripe content not visible, checking if account is already completed...');
                
                // Check if the message indicates the account is already set up
                const containerText = containerRef.current?.innerText || '';
                if (containerText.includes('Information submitted') || containerText.includes('Thanks for adding information')) {
                  console.log('Account onboarding completed (under review), redirecting immediately');
                  // Clear the container to hide the message
                  if (containerRef.current) {
                    containerRef.current.innerHTML = '';
                  }
                  // Trigger completion immediately without showing the message
                  onComplete?.();
                  return;
                }
                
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
            
            // Function to monitor for completion message
            const startCompletionMonitoring = () => {
              let checkCount = 0;
              const maxChecks = 60; // Check for 30 seconds (60 * 500ms)
              
              const checkForCompletion = () => {
                if (!isMounted) return;
                
                checkCount++;
                const containerText = containerRef.current?.innerText || '';
                console.log(`Checking for completion message (${checkCount}/${maxChecks}):`, containerText);
                
                if (containerText.includes('Information submitted') || 
                    containerText.includes('Thanks for adding information') ||
                    containerText.includes('We will review the information') ||
                    containerText.includes('account is under review')) {
                  console.log('Account onboarding completed (under review), redirecting immediately');
                  // Clear the container to hide the message
                  if (containerRef.current) {
                    containerRef.current.innerHTML = '';
                  }
                  // Trigger completion immediately without showing the message
                  onComplete?.();
                  return;
                }
                
                // Continue checking every 500ms, but stop after maxChecks
                if (checkCount < maxChecks) {
                  setTimeout(checkForCompletion, 500);
                } else {
                  console.log('Completion monitoring timeout - user may need to complete manually');
                }
              };
              
              // Start monitoring after a short delay
              setTimeout(checkForCompletion, 1000);
            };
            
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
            name: error instanceof Error ? error.name : undefined
          });
          onError?.(error instanceof Error ? error.message : 'Failed to initialize Stripe Connect');
        }
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [clientSecret, onComplete, onError]);

  return (
    <div className="w-full">
      <div ref={containerRef} className="min-h-[600px] w-full border border-gray-200 rounded-lg p-4" />
      {/* Debug info */}
      <div className="mt-4 p-2 bg-gray-100 rounded text-sm text-gray-600">
        <p>Container mounted: {containerRef.current ? 'Yes' : 'No'}</p>
        <p>Client secret: {clientSecret ? 'Present' : 'Missing'}</p>
        <p>Account ID: {accountId || 'Not provided'}</p>
      </div>
    </div>
  );
}
