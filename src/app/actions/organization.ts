'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { defaultConfig } from '@/config/defaults';
import { findBusinessCategoryIdByDisplayName } from '@/config/globalConfig';
import { db } from '@/libs/DB';
import { holidaysSchema, organizationEntityPublicationsSchema, organizationMembersSchema, organizationsSchema } from '@/models/Schema';
import { establishStripeConnectAccount, uniqueStripeConnectTenantId } from '@/services/stripeTenantBinding';
import { getOrganization } from '@/utils/organization';
import { validateOrganizationTimezone } from '@/utils/whatsapp-formatting';

// Function to initialize default data for a new organization
async function initializeDefaultData(organizationId: number) {
  try {
    // Note: Business hours and booking rules are now stored in availability_settings table
    // They will be created when the user first saves availability settings

    // Create default holidays
    await db.insert(holidaysSchema).values(
      defaultConfig.holidays.map(holiday => ({
        organizationId,
        date: holiday.date,
        notes: holiday.notes,
      })),
    );

    console.log(`Initialized default data for organization ${organizationId}`);
  } catch (error) {
    console.error('Error initializing default data:', error);
    // Don't throw error here as organization creation should still succeed
  }
}

// Helper function to check if user already has default data
async function checkIfUserHasDefaultData(organizationId: number) {
  try {
    // Check if business hours exist for this organization
    // Note: Business hours are now stored in availability_settings table
    // Check if availability settings exist instead
    const { getAvailabilitySettings } = await import('@/services/availabilitySettings');
    const availabilitySettings = await getAvailabilitySettings(organizationId);
    const hasBusinessHours = availabilitySettings?.config.business_hours && availabilitySettings.config.business_hours.length > 0;

    // Check if holidays exist for this organization
    const holidays = await db
      .select()
      .from(holidaysSchema)
      .where(eq(holidaysSchema.organizationId, organizationId))
      .limit(1);

    // Return true only if both business hours and holidays exist
    return hasBusinessHours && holidays.length > 0;
  } catch (error) {
    console.error('Error checking default data:', error);
    return false; // If error, assume no default data exists
  }
}

export async function saveOrganization(formData: FormData) {
  // saveOrganization
  try {
    const { userId, orgId, orgRole } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    const businessType = formData.get('businessType') as string;
    const businessName = formData.get('businessName') as string;
    const firstName = formData.get('firstName') as string;
    const lastName = formData.get('lastName') as string;
    const businessCategoryId = formData.get('businessCategoryId') as string | null;
    const businessCategoryDisplayName = formData.get('businessCategory') as string | null;
    const businessAddress = formData.get('businessAddress') as string;
    const businessPhone = formData.get('businessPhone') as string;
    const businessAbout = formData.get('businessAbout') as string;
    const country = formData.get('country') as string | null;
    const requestedTimezone = formData.get('timezone');
    let timezone: string | undefined;
    if (typeof requestedTimezone === 'string' && requestedTimezone.trim()) {
      try {
        timezone = validateOrganizationTimezone(requestedTimezone);
      } catch {
        return { success: false, error: 'Enter a valid IANA timezone such as America/New_York.' };
      }
    }

    // Debug logging for country field
    console.log('[saveOrganization] Country from formData:', country);
    console.log('[saveOrganization] Country type:', typeof country, 'is null?', country === null, 'is empty?', country === '');

    // Normalize country: treat empty string as null, so we can preserve existing value
    const normalizedCountry = (country && country.trim() !== '') ? country : null;
    // Resolve category ID: prefer explicit businessCategoryId, fall back to translating display name
    const resolvedCategoryId = (businessCategoryId && businessCategoryId.trim() !== '')
      ? businessCategoryId
      : findBusinessCategoryIdByDisplayName(businessCategoryDisplayName);
    const normalizedBusinessCategoryId = resolvedCategoryId || null;

    /* debug: received org data */
    /*
    console.log('Received organization data:', {
      businessType,
      businessName,
      firstName,
      lastName,
      businessCategory,
      businessAddress,
      businessPhone,
      businessAbout,
    });
    */

    // Clear fields based on business type selection
    // If individual/sole trader: clear company/business name
    // If company/business: clear first name and last name
    let clearedBusinessName = businessName;
    let clearedFirstName = firstName;
    let clearedLastName = lastName;

    if (businessType === 'individual') {
      // Clear business name when switching to individual
      clearedBusinessName = '';
      // clearing name for individual
    } else if (businessType === 'company') {
      // Clear first and last name when switching to company
      clearedFirstName = '';
      clearedLastName = '';
      // clearing names for company
    }

    let existingOrg: (typeof organizationsSchema.$inferSelect)[];
    if (orgId) {
      const [linked] = await db.select().from(organizationsSchema)
        .where(eq(organizationsSchema.clerkOrgId, orgId)).limit(1);
      if (linked) {
        const authorized = await getOrganization();
        if (authorized?.id !== linked.id || authorized.userId !== userId) {
          throw new Error('Unauthorized organization');
        }
        existingOrg = [authorized];
      } else {
        const [owned] = await db.select({ id: organizationsSchema.id }).from(organizationsSchema)
          .where(eq(organizationsSchema.userId, userId)).limit(1);
        if (owned || orgRole !== 'org:admin') throw new Error('Unauthorized organization');
        existingOrg = [];
      }
    } else {
      existingOrg = await db.select().from(organizationsSchema)
        .where(eq(organizationsSchema.userId, userId)).limit(2);
      if (existingOrg.length > 1 || existingOrg[0]?.clerkOrgId) {
        throw new Error('An active organization is required');
      }
    }

    if (existingOrg.length > 0 && existingOrg[0]) {
      // Preserve existing country if not provided in form data
      const existingCountry = existingOrg[0].country;
      const finalCountry = normalizedCountry || existingCountry || 'GB';

      console.log('[saveOrganization] Existing country:', existingCountry);
      console.log('[saveOrganization] Normalized country from form:', normalizedCountry);
      console.log('[saveOrganization] Final country to save:', finalCountry);

      // Update existing organization — always target by numeric primary key for reliability
      const targetOrgId = existingOrg[0].id as number;
      const whereById = eq(organizationsSchema.id, targetOrgId);

      await db.transaction(async (tx) => {
        const [current] = await tx.select({ category: organizationsSchema.businessCategoryId })
          .from(organizationsSchema).where(whereById).for('update');
        if (!current) {
          throw new Error('Organization not found');
        }
        const category = normalizedBusinessCategoryId ?? current.category;
        if (category !== current.category) {
          const [assignment] = await tx.select({ domain: organizationEntityPublicationsSchema.bookingDomain })
            .from(organizationEntityPublicationsSchema)
            .where(eq(organizationEntityPublicationsSchema.organizationId, targetOrgId));
          if (assignment?.domain) {
            throw new Error('The assigned booking template must be changed by a platform operator');
          }
        }
        await tx.update(organizationsSchema).set({
          businessType,
          businessName: clearedBusinessName,
          firstName: clearedFirstName,
          lastName: clearedLastName,
          businessCategoryId: category,
          businessAddress,
          businessPhone,
          businessAbout,
          country: finalCountry,
          timezone,
          updatedAt: new Date(),
        }).where(whereById);
      });

      // Verify persisted value
      const [postUpdate] = await db
        .select()
        .from(organizationsSchema)
        .where(whereById)
        .limit(1);
      console.log('[saveOrganization] Post-update businessCategoryId in DB:', postUpdate?.businessCategoryId);

      // Check if this existing user needs default data initialization
      if (existingOrg.length > 0 && existingOrg[0]) {
        const hasDefaultData = await checkIfUserHasDefaultData(existingOrg[0].id);
        if (!hasDefaultData) {
          // init default data for existing user
          await initializeDefaultData(existingOrg[0].id);
        }
      }
    } else {
      // Create new organization - use provided country or default to GB
      const finalCountry = normalizedCountry || 'GB';

      if (!normalizedBusinessCategoryId) {
        return {
          success: false,
          error: 'Business category is required to create an organization.',
        };
      }

      console.log('[saveOrganization] CategoryId to persist (insert):', normalizedBusinessCategoryId);

      await db
        .insert(organizationsSchema)
        .values({
          clerkOrgId: orgId || undefined, // Store Clerk org ID if available
          userId,
          businessType,
          businessName: clearedBusinessName,
          firstName: clearedFirstName,
          lastName: clearedLastName,
          businessCategoryId: normalizedBusinessCategoryId,
          businessAddress,
          businessPhone,
          businessAbout,
          country: finalCountry,
          timezone,
        });

      // created org

      // Get the created organization to initialize default data
      // Use INSERT result or query by userId
      const [newOrg] = await db
        .select()
        .from(organizationsSchema)
        .where(orgId
          ? eq(organizationsSchema.clerkOrgId, orgId)
          : eq(organizationsSchema.userId, userId))
        .limit(1);

      // Initialize default data for new organization
      if (newOrg) {
        await initializeDefaultData(newOrg.id);

        // If we have a Clerk orgId, also create the membership record
        if (orgId && userId) {
          await db.insert(organizationMembersSchema).values({
            organizationId: newOrg.id,
            clerkUserId: userId,
            role: 'owner',
          });
        }
      }
    }

    // Get the final country value (preserved from existing or newly set)
    const finalCountry = (existingOrg.length > 0 && existingOrg[0])
      ? (normalizedCountry || existingOrg[0].country || 'GB')
      : (normalizedCountry || 'GB');
    // Fetch final org to return accurate category
    const finalOrg = await getOrganization();

    return {
      success: true,
      message: 'Organization data saved successfully',
      data: {
        businessType,
        businessName: clearedBusinessName,
        firstName: clearedFirstName,
        lastName: clearedLastName,
        businessCategoryId: finalOrg?.businessCategoryId ?? normalizedBusinessCategoryId ?? null,
        businessAddress,
        businessPhone,
        businessAbout,
        country: finalCountry,
        timezone: finalOrg?.timezone ?? null,
      },
    };
  } catch (error) {
    console.error('Error saving organization:', error);
    return {
      success: false,
      error: 'Failed to save organization data',
    };
  }
}

export async function loadOrganization() {
  try {
    const organization = await getOrganization();

    return {
      success: true,
      data: organization || null,
    };
  } catch (error) {
    console.error('Error loading organization:', error);
    return {
      success: false,
      error: 'Failed to load organization data',
    };
  }
}

// Provision a Stripe Connect account if the org has completed onboarding but has none yet
export async function ensureStripeConnectAccount() {
  'use server';
  try {
    const { getOrganization } = await import('@/utils/organization');
    const org = await getOrganization();
    if (!org) return { success: false };

    if (org.stripeConnectAccountId) {
      if (await uniqueStripeConnectTenantId(org.stripeConnectAccountId) !== org.id) return { success: false };
      return { success: true, accountId: org.stripeConnectAccountId };
    }

    if (org.userId !== (await auth()).userId) return { success: false };

    const completedSteps = new Set(['success', 'onboard']);
    if (!completedSteps.has(org.currentOnboardingStep as string)) {
      return { success: true, accountId: null };
    }

    const Stripe = (await import('stripe')).default;
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

    const accountId = await establishStripeConnectAccount(org.id, () => stripe.accounts.create({
      type: 'express',
      country: org.country || 'GB',
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
    }));
    return { success: true, accountId };
  } catch (error) {
    console.error('[ensureStripeConnectAccount] failed:', error);
    return { success: false };
  }
}

// Save Stripe Connect account ID and status after onboarding completion
export async function saveStripeConnectAccount(accountId: string, status: string = 'pending') {
  'use server';
  try {
    const { getOrganization } = await import('@/utils/organization');
    const org = await getOrganization();
    if (!org || org.userId !== (await auth()).userId || org.stripeConnectAccountId !== accountId
      || await uniqueStripeConnectTenantId(accountId) !== org.id) {
      throw new Error('Unauthorized Stripe account');
    }

    await db
      .update(organizationsSchema)
      .set({
        stripeConnectAccountStatus: status,
        updatedAt: new Date(),
      })
      .where(eq(organizationsSchema.id, org.id));

    console.log(`[saveStripeConnectAccount] Saved account ID: ${accountId} with status: ${status} for org ${org.id}`);

    return { success: true };
  } catch (error) {
    console.error('Error saving Stripe Connect account:', error);
    return { success: false, error: 'Failed to save Stripe Connect account' };
  }
}

// Save current onboarding step; if success, also stamp completion time and provision Stripe account
export async function saveOnboardingStep(step: string) {
  'use server';
  try {
    const { getOrganization } = await import('@/utils/organization');
    const org = await getOrganization();
    if (!org) throw new Error('Organization not found');

    if (org.userId !== (await auth()).userId) throw new Error('Unauthorized organization');

    const update: any = { currentOnboardingStep: step, updatedAt: new Date() };
    if (step === 'success') {
      update.onboardingCompletedAt = new Date();
    }

    await db
      .update(organizationsSchema)
      .set(update)
      .where(eq(organizationsSchema.id, org.id));

    // When reaching success, auto-provision a Stripe Connect account if not already created
    if (step === 'success' && !org.stripeConnectAccountId) {
      try {
        const Stripe = (await import('stripe')).default;
        const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

        await establishStripeConnectAccount(org.id, () => stripe.accounts.create({
          type: 'express',
          country: org.country || 'GB',
          capabilities: {
            card_payments: { requested: true },
            transfers: { requested: true },
          },
        }));
      } catch (stripeError) {
        console.error('[saveOnboardingStep] Stripe provisioning failed:', stripeError);
      }
    }

    return { success: true };
  } catch (error) {
    console.error('Error saving onboarding step:', error);
    return { success: false, error: 'Failed to save onboarding step' };
  }
}
