'use server';

import { auth, clerkClient } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { defaultConfig } from '@/config/defaults';
import { findBusinessCategoryIdByDisplayName } from '@/config/globalConfig';
import { db } from '@/libs/DB';
import { stripeKey } from '@/libs/stripeMode.mjs';
import { holidaysSchema, organizationEntityPublicationsSchema, organizationMembersSchema, organizationsSchema } from '@/models/Schema';
import { customerAccountForBusiness } from '@/services/customerBinding';
import { establishStripeConnectAccount, uniqueStripeConnectTenantId } from '@/services/stripeTenantBinding';
import { getOrganization } from '@/utils/organization';
import { validateOrganizationTimezone } from '@/utils/whatsapp-formatting';

// The provider's customer restriction, read under the account lock (ADR-012 V7 §3.5); 4 s at most.
async function providerCustomer(userId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const user = await Promise.race([
      (async () => (await clerkClient()).users.getUser(userId))(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(reject, 4_000, new Error('Customer restriction lookup timed out'));
      }),
    ]);
    return user.publicMetadata.dialogcartAccount === 'customer';
  } finally {
    clearTimeout(timer);
  }
}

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

export async function saveOrganization(formData: FormData, settingsOrganizationId?: number) {
  // saveOrganization
  try {
    const { userId, orgId, orgRole } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    const fromSettings = settingsOrganizationId !== undefined;
    const readText = (field: string) => {
      const value = formData.get(field);
      return typeof value === 'string' ? value : undefined;
    };
    const businessType = fromSettings ? undefined : readText('businessType');
    const businessName = fromSettings ? undefined : readText('businessName');
    const firstName = fromSettings ? undefined : readText('firstName');
    const lastName = fromSettings ? undefined : readText('lastName');
    const businessCategoryId = fromSettings ? undefined : readText('businessCategoryId');
    const businessCategoryDisplayName = fromSettings ? null : readText('businessCategory') ?? null;
    const businessAddress = fromSettings ? undefined : readText('businessAddress');
    const businessPhone = readText('businessPhone');
    const businessAbout = readText('businessAbout');
    const country = fromSettings ? undefined : readText('country');
    const requestedTimezone = formData.get('timezone');
    let timezone: string | undefined;
    if (typeof requestedTimezone === 'string' && requestedTimezone.trim()) {
      try {
        timezone = validateOrganizationTimezone(requestedTimezone);
      } catch {
        return { success: false, error: 'Enter a valid IANA timezone such as America/New_York.' };
      }
    }

    // Normalize country: treat empty string as null, so we can preserve existing value
    const normalizedCountry = (country && country.trim() !== '') ? country : null;
    // Resolve category ID: prefer explicit businessCategoryId, fall back to translating display name
    const resolvedCategoryId = (businessCategoryId && businessCategoryId.trim() !== '')
      ? businessCategoryId
      : findBusinessCategoryIdByDisplayName(businessCategoryDisplayName);
    const normalizedBusinessCategoryId = resolvedCategoryId || null;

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
        if (owned || orgRole !== 'org:admin') {
          throw new Error('Unauthorized organization');
        }
        existingOrg = [];
      }
    } else {
      existingOrg = await db.select().from(organizationsSchema)
        .where(eq(organizationsSchema.userId, userId)).limit(2);
      if (existingOrg.length === 0) {
        return { success: false, error: 'Select an organization before starting onboarding.' };
      }
      if (existingOrg.length > 1 || existingOrg[0]?.clerkOrgId) {
        throw new Error('An active organization is required');
      }
    }

    const existing = existingOrg[0];
    if (fromSettings && existing?.id !== settingsOrganizationId) {
      return { success: false, error: 'The active organization has changed. Reload the profile before saving.' };
    }

    let savedOrganization: typeof organizationsSchema.$inferSelect;
    if (existing) {
      const targetOrgId = existing.id;
      const whereById = eq(organizationsSchema.id, targetOrgId);

      savedOrganization = await db.transaction(async (tx) => {
        const [current] = await tx.select()
          .from(organizationsSchema).where(whereById).for('update');
        if (!current) {
          throw new Error('Organization not found');
        }
        if (!fromSettings && current.onboardingCompletedAt) {
          throw new Error('Use Settings to edit a completed organization profile');
        }
        const category = normalizedBusinessCategoryId ?? current.businessCategoryId;
        if (category !== current.businessCategoryId) {
          const [publication] = await tx.select({ document: organizationEntityPublicationsSchema.entityConfiguration })
            .from(organizationEntityPublicationsSchema)
            .where(eq(organizationEntityPublicationsSchema.organizationId, targetOrgId));
          if (publication?.document) {
            throw new Error('Remove the published booking configuration before changing the business category');
          }
        }
        const [saved] = await tx.update(organizationsSchema).set({
          businessType,
          businessName: clearedBusinessName,
          firstName: clearedFirstName,
          lastName: clearedLastName,
          businessCategoryId: category,
          businessAddress,
          businessPhone,
          businessAbout,
          country: normalizedCountry ?? undefined,
          timezone,
          updatedAt: new Date(),
        }).where(whereById).returning();
        if (!saved) {
          throw new Error('Organization not found');
        }
        return saved;
      });

      if (!fromSettings && !await checkIfUserHasDefaultData(targetOrgId)) {
        await initializeDefaultData(targetOrgId);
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

      if (clearedBusinessName === undefined) {
        return { success: false, error: 'Submit the organization profile before continuing.' };
      }

      // ADR-011 D05-A.1: a customer account never becomes a business. The check and the insert share the
      // customer-establishment lock; a refusal commits, keeping any marker it restored.
      const created = await db.transaction(async (tx) => {
        if (await customerAccountForBusiness(tx, 'clerk', userId, () => providerCustomer(userId))) {
          return null;
        }
        const [row] = await tx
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
          }).returning();
        return row;
      });
      if (!created) {
        throw new Error('Customer accounts cannot create a business');
      }
      savedOrganization = created;

      await initializeDefaultData(created.id);
      if (orgId) {
        await db.insert(organizationMembersSchema).values({
          organizationId: created.id,
          clerkUserId: userId,
          role: 'owner',
        });
      }
    }

    return {
      success: true,
      message: 'Organization data saved successfully',
      data: {
        id: savedOrganization.id,
        businessType: savedOrganization.businessType,
        businessName: savedOrganization.businessName,
        firstName: savedOrganization.firstName,
        lastName: savedOrganization.lastName,
        businessCategoryId: savedOrganization.businessCategoryId,
        businessAddress: savedOrganization.businessAddress,
        businessPhone: savedOrganization.businessPhone,
        businessAbout: savedOrganization.businessAbout,
        country: savedOrganization.country,
        timezone: savedOrganization.timezone,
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
    if (!org) {
      return { success: false };
    }

    if (org.stripeConnectAccountId) {
      if (await uniqueStripeConnectTenantId(org.stripeConnectAccountId) !== org.id) {
        return { success: false };
      }
      return { success: true, accountId: org.stripeConnectAccountId };
    }

    if (org.userId !== (await auth()).userId) {
      return { success: false };
    }

    const completedSteps = new Set(['success', 'onboard']);
    if (!completedSteps.has(org.currentOnboardingStep as string)) {
      return { success: true, accountId: null };
    }

    const Stripe = (await import('stripe')).default;
    const stripe = new Stripe(stripeKey());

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

    return { success: true };
  } catch (error) {
    console.error('Error saving Stripe Connect account:', error);
    return { success: false, error: 'Failed to save Stripe Connect account' };
  }
}

// Save current onboarding step; if success, also stamp completion time and provision Stripe account
export async function saveOnboardingStep(step: string, expectedOrganizationId?: number) {
  'use server';
  try {
    const { getOrganization } = await import('@/utils/organization');
    const org = await getOrganization();
    if (!org) {
      throw new Error('Organization not found');
    }

    if (expectedOrganizationId !== undefined && org.id !== expectedOrganizationId) {
      throw new Error('The active organization changed');
    }
    if (org.userId !== (await auth()).userId) {
      throw new Error('Unauthorized organization');
    }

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
        const stripe = new Stripe(stripeKey());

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
