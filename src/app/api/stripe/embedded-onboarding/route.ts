import Stripe from 'stripe';
import { NextResponse } from 'next/server';
import { auth, currentUser } from '@clerk/nextjs/server';
import { db } from '@/libs/DB';
import { organizationsSchema } from '@/models/Schema';
import { eq } from 'drizzle-orm';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
const DEBUG = process.env.NEXT_PUBLIC_DEBUG_STRIPE === '1' && process.env.NODE_ENV !== 'production';

// Helper function to format phone number to E.164 format
// Stripe requires phone numbers in E.164 format (e.g., +14155552671)
function formatPhoneForStripe(phone: string | null | undefined, country: string = 'GB'): string | undefined {
  if (!phone) return undefined;
  
  // Remove all non-digit characters
  const digitsOnly = phone.replace(/\D/g, '');
  
  // If already starts with +, return as-is (assume it's already E.164)
  if (phone.startsWith('+')) {
    return phone;
  }
  
  // If empty after removing non-digits, return undefined
  if (!digitsOnly || digitsOnly.length < 7) {
    console.warn('⚠️ Phone number too short or invalid:', phone);
    return undefined;
  }
  
  // Map country codes
  const countryCodes: Record<string, string> = {
    'GB': '44',
    'US': '1',
    'CA': '1',
    'AU': '61',
    // Add more as needed
  };
  
  const countryCode = countryCodes[country] || '';
  
  // If phone already starts with country code, don't add it again
  if (countryCode && digitsOnly.startsWith(countryCode)) {
    return `+${digitsOnly}`;
  }
  
  // Add country code if we have one
  if (countryCode) {
    return `+${countryCode}${digitsOnly}`;
  }
  
  // If no country code mapping, return undefined (don't send invalid phone)
  console.warn('⚠️ No country code mapping for:', country, '- skipping phone number');
  return undefined;
}

export async function POST(req: Request) {
  try {
    if (DEBUG) console.log('Stripe embedded onboarding API called');
    const { accountId, country } = await req.json();
    if (DEBUG) console.log('Request data:', { accountId, country });

    // Load organization profile information and user email
    let organizationData = null;
    let userEmail: string | null = null;
    try {
      const { userId } = await auth();
      if (DEBUG) console.log('Auth userId:', userId);
      if (userId) {
        // Get organization data
        const [org] = await db
          .select()
          .from(organizationsSchema)
          .where(eq(organizationsSchema.userId, userId))
          .limit(1);
        if (org) {
          organizationData = org;
          const formattedPhone = formatPhoneForStripe(org.businessPhone, country || 'GB');
          if (DEBUG) console.log('✅ Loaded organization data for Stripe:', {
            businessName: org.businessName,
            businessType: org.businessType,
            businessPhone: org.businessPhone || '(empty)',
            formattedPhone: formattedPhone || '(invalid/too short)',
            firstName: org.firstName || '(empty)',
            lastName: org.lastName || '(empty)',
            businessAddress: org.businessAddress || '(empty)',
          });
        } else {
          console.warn('⚠️ No organization found for userId:', userId);
        }

        // Get user email from Clerk
        const user = await currentUser();
        if (user?.emailAddresses && user.emailAddresses.length > 0) {
          userEmail = user.emailAddresses[0]?.emailAddress || null;
          if (userEmail) {
          if (DEBUG) console.log('✅ Loaded user email from Clerk:', userEmail);
          }
        } else {
          console.warn('⚠️ No email found in Clerk user:', user?.id);
        }
      } else {
        console.warn('⚠️ No userId from auth()');
      }
    } catch (error) {
      if (DEBUG) console.warn('❌ Could not load organization data or user');
      // Continue without profile data - not critical
    }

    let finalAccountId = accountId;

    // If no accountId provided, create a NEW account with profile information
    // This is the first-time onboarding flow
    if (!finalAccountId) {
      if (!country) {
        console.log('No country provided');
        return NextResponse.json(
          { error: 'Country is required when creating a new account' },
          { status: 400 }
        );
      }

      if (DEBUG) console.log('🆕 Creating NEW Stripe account for onboarding (first time)');
      
      // Build account creation params with profile information
      const accountParams: Stripe.AccountCreateParams = {
        type: 'express',
        country: country,
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
      };

      // Add profile information if available
      if (organizationData) {
        // Set business_type when providing individual or company data
        if (organizationData.businessType === 'company') {
          accountParams.business_type = 'company';
        } else {
          accountParams.business_type = 'individual';
        }
        // Business profile information
        if (organizationData.businessName) {
          accountParams.business_profile = {
            name: organizationData.businessName,
          };
          const formattedSupportPhone = formatPhoneForStripe(organizationData.businessPhone, country);
          if (formattedSupportPhone) {
            accountParams.business_profile.support_phone = formattedSupportPhone;
            if (DEBUG) console.log('Setting business_profile.support_phone');
          }
          if (organizationData.businessCategory) {
            // Map business category to Stripe MCC if needed (optional)
            // accountParams.business_profile.mcc = mapCategoryToMCC(organizationData.businessCategory);
          }
        }

        // Company or Individual information
        if (organizationData.businessType === 'company') {
          accountParams.company = {
            name: organizationData.businessName,
          };
          const formattedCompanyPhone = formatPhoneForStripe(organizationData.businessPhone, country);
          if (formattedCompanyPhone) {
            accountParams.company.phone = formattedCompanyPhone;
            if (DEBUG) console.log('Setting company.phone');
          }
          if (organizationData.businessAddress) {
            // Parse address if needed - Stripe expects structured address
            // For now, just set the first line
            const addressLines = organizationData.businessAddress.split('\n');
            accountParams.company.address = {
              line1: addressLines[0] || organizationData.businessAddress,
              city: addressLines[1] || '',
              postal_code: addressLines[2] || '',
              country: country,
            };
          }
        } else {
          // Individual account
          accountParams.individual = {};
          
          // Set first name - check for non-empty string
          const firstName = organizationData.firstName?.trim();
          if (firstName && firstName.length > 0) {
            accountParams.individual.first_name = firstName;
            if (DEBUG) console.log('Setting individual first_name');
          }
          
          // Set last name - check for non-empty string
          const lastName = organizationData.lastName?.trim();
          if (lastName && lastName.length > 0) {
            accountParams.individual.last_name = lastName;
            if (DEBUG) console.log('Setting individual last_name');
          }
          
          // Set email from Clerk if available
          if (userEmail) {
            accountParams.individual.email = userEmail;
            if (DEBUG) console.log('Setting individual email');
          }
          
          const formattedIndividualPhone = formatPhoneForStripe(organizationData.businessPhone, country);
          if (formattedIndividualPhone) {
            accountParams.individual.phone = formattedIndividualPhone;
            if (DEBUG) console.log('Setting individual.phone');
          }
          if (organizationData.businessAddress) {
            const addressLines = organizationData.businessAddress.split('\n');
            accountParams.individual.address = {
              line1: addressLines[0] || organizationData.businessAddress,
              city: addressLines[1] || '',
              postal_code: addressLines[2] || '',
              country: country,
            };
          }

          if (DEBUG) console.log('Individual account params:', {
            first_name: accountParams.individual.first_name,
            last_name: accountParams.individual.last_name,
            email: accountParams.individual.email,
            phone: accountParams.individual.phone ? 'set' : 'not set',
            address: accountParams.individual.address ? 'set' : 'not set',
          });
        }
      }

      const newAccount = await stripe.accounts.create(accountParams);

      finalAccountId = newAccount.id;
      if (DEBUG) console.log('✅ Created NEW account:', finalAccountId);
      
      // Verify the account was created with individual data
      if (organizationData && organizationData.businessType !== 'company') {
        const firstName = organizationData.firstName?.trim();
        const lastName = organizationData.lastName?.trim();
        const formattedPhone = formatPhoneForStripe(organizationData.businessPhone, country);
        if (DEBUG) console.log('📋 Account created with individual data:', {
          first_name: firstName || '(not provided)',
          last_name: lastName || '(not provided)',
          email: userEmail || '(not provided)',
          phone: formattedPhone || '(not provided/invalid)',
          raw_phone_from_db: organizationData.businessPhone || '(empty)',
        });
      }
    } else {
      // Account already exists - this happens when the embedded form requests a fresh session
      // The account should already have been created with individual data on the first call
      // We just need to create a new session, no updates needed
      if (DEBUG) {
        console.log('🔄 Account already exists:', finalAccountId);
        console.log('📋 Creating new session for existing account');
        console.log('⚠️ Note: If phone number was updated in DB, it will NOT update in Stripe for existing accounts');
      }
      
      // For EXISTING accounts, we may safely update business_profile and company.* only
      if (organizationData) {
        try {
          const updateParams: Stripe.AccountUpdateParams = {};
          // Always safe to update business_profile fields
          if (organizationData.businessName || organizationData.businessPhone) {
            updateParams.business_profile = {} as any;
            if (organizationData.businessName) {
              (updateParams.business_profile as any).name = organizationData.businessName;
            }
            const formattedSupportPhone = formatPhoneForStripe(organizationData.businessPhone, country || 'GB');
            if (formattedSupportPhone) {
              (updateParams.business_profile as any).support_phone = formattedSupportPhone;
            }
          }

          // Only update company fields for company accounts
          if (organizationData.businessType === 'company') {
            updateParams.company = {} as any;
            if (organizationData.businessName) {
              (updateParams.company as any).name = organizationData.businessName;
            }
            const formattedCompanyPhone = formatPhoneForStripe(organizationData.businessPhone, country || 'GB');
            if (formattedCompanyPhone) {
              (updateParams.company as any).phone = formattedCompanyPhone;
            }
            if (organizationData.businessAddress) {
              const addressLines = organizationData.businessAddress.split('\n');
              (updateParams.company as any).address = {
                line1: addressLines[0] || organizationData.businessAddress,
                city: addressLines[1] || '',
                postal_code: addressLines[2] || '',
                country: (country || 'GB'),
              };
            }
          }

          // Do not attempt to update individual.* on existing Express accounts
          if (Object.keys(updateParams).length > 0) {
            await stripe.accounts.update(finalAccountId, updateParams);
            if (DEBUG) console.log('✅ Updated existing account with business_profile/company where applicable');
          }
        } catch (updateErr) {
          if (DEBUG) console.warn('⚠️ Skipped updating existing account fields');
        }
      }

      // Retrieve and log what Stripe currently has
      try {
        const existingAccount = await stripe.accounts.retrieve(finalAccountId);
        if (DEBUG && existingAccount.individual?.phone) {
          console.log('📋 Stripe account has phone (masked)');
        }
      } catch (err) {
        if (DEBUG) console.warn('Could not retrieve account to check phone');
      }
    }

    if (DEBUG) console.log('Creating fresh account session for account:', finalAccountId);
    
    // First, let's check the account status
    const retrievedAccount = await stripe.accounts.retrieve(finalAccountId);
    if (DEBUG) console.log('Account status:', retrievedAccount.details_submitted, retrievedAccount.charges_enabled, retrievedAccount.payouts_enabled);
    
    // Log current account data for debugging
    if (DEBUG && retrievedAccount.individual) {
      console.log('📋 Current account individual data:', {
        first_name: retrievedAccount.individual.first_name || '(empty)',
        last_name: retrievedAccount.individual.last_name || '(empty)',
        email: retrievedAccount.individual.email || '(empty)',
      });
    }
    
    const accountSession = await stripe.accountSessions.create({
      account: finalAccountId,
      components: { account_onboarding: { enabled: true } }
    });

    if (DEBUG) {
      console.log('Fresh account session created successfully');
      console.log('Session client secret:', accountSession.client_secret.substring(0, 20) + '...');
    }
    
    return NextResponse.json({ 
      accountId: finalAccountId,
      clientSecret: accountSession.client_secret,
      accountStatus: {
        details_submitted: retrievedAccount.details_submitted,
        charges_enabled: retrievedAccount.charges_enabled,
        payouts_enabled: retrievedAccount.payouts_enabled
      }
    });
  } catch (error) {
    console.error('Stripe embedded onboarding error:', error instanceof Error ? error.message : error);
    
    // Provide more specific error information
    let errorMessage = 'Failed to create embedded onboarding session';
    if (error instanceof Error) {
      if (error.message.includes('Invalid API Key')) {
        errorMessage = 'Invalid Stripe API key. Please check your environment variables.';
      } else if (error.message.includes('connect_not_enabled')) {
        errorMessage = 'Stripe Connect is not enabled on your account.';
      } else {
        errorMessage = error.message;
      }
    }
    
    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    );
  }
}
