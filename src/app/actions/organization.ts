'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema, businessHoursSchema, bookingRulesSchema, holidaysSchema, organizationMembersSchema } from '@/models/Schema';
import { defaultConfig } from '@/config/defaults';
import { getOrganization } from '@/utils/organization';

// Function to initialize default data for a new organization
async function initializeDefaultData(organizationId: number, businessCategory: string) {
  try {
    // Create default business hours
    await db.insert(businessHoursSchema).values(
      defaultConfig.businessHours.map(hours => ({
        organizationId,
        dayOfWeek: hours.dayOfWeek,
        isOpen: hours.isOpen,
        startTime: hours.startTime,
        endTime: hours.endTime,
      }))
    );

    // Create default booking rules
    await db.insert(bookingRulesSchema).values({
      organizationId,
      earliestBookingValue: defaultConfig.bookingRules.earliestBookingValue,
      earliestBookingUnit: defaultConfig.bookingRules.earliestBookingUnit,
      latestBookingValue: defaultConfig.bookingRules.latestBookingValue,
      latestBookingUnit: defaultConfig.bookingRules.latestBookingUnit,
    });

    // Create default holidays
    await db.insert(holidaysSchema).values(
      defaultConfig.holidays.map(holiday => ({
        organizationId,
        date: holiday.date,
        notes: holiday.notes,
      }))
    );

    console.log(`Initialized default data for organization ${organizationId} with business type: ${businessCategory}`);
  } catch (error) {
    console.error('Error initializing default data:', error);
    // Don't throw error here as organization creation should still succeed
  }
}

// Helper function to check if user already has default data
async function checkIfUserHasDefaultData(organizationId: number) {
  try {
    // Check if business hours exist for this organization
    const businessHours = await db
      .select()
      .from(businessHoursSchema)
      .where(eq(businessHoursSchema.organizationId, organizationId))
      .limit(1);
    
    // Check if holidays exist for this organization
    const holidays = await db
      .select()
      .from(holidaysSchema)
      .where(eq(holidaysSchema.organizationId, organizationId))
      .limit(1);
    
    // Return true only if both business hours and holidays exist
    return businessHours.length > 0 && holidays.length > 0;
  } catch (error) {
    console.error('Error checking default data:', error);
    return false; // If error, assume no default data exists
  }
}

export async function saveOrganization(formData: FormData) {
  // saveOrganization
  try {
    const { userId, orgId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    const businessType = formData.get('businessType') as string;
    const businessName = formData.get('businessName') as string;
    const firstName = formData.get('firstName') as string;
    const lastName = formData.get('lastName') as string;
    const businessCategory = formData.get('businessCategory') as string;
    const businessAddress = formData.get('businessAddress') as string;
    const businessPhone = formData.get('businessPhone') as string;
    const businessAbout = formData.get('businessAbout') as string;
    const country = formData.get('country') as string | null;

    // Debug logging for country field
    console.log('[saveOrganization] Country from formData:', country);
    console.log('[saveOrganization] Country type:', typeof country, 'is null?', country === null, 'is empty?', country === '');
    
    // Normalize country: treat empty string as null, so we can preserve existing value
    const normalizedCountry = (country && country.trim() !== '') ? country : null;
    const normalizedBusinessCategory = (businessCategory && businessCategory.trim() !== '') ? businessCategory : null;

    // Debug logs for category investigation
    console.log('[saveOrganization] Incoming businessCategory:', businessCategory);
    console.log('[saveOrganization] Normalized businessCategory:', normalizedBusinessCategory);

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

    // Check if organization already exists
    let existingOrg: any[] = [];
    if (orgId) {
      // Try to find by Clerk orgId first (multi-tenant)
      existingOrg = await db
        .select()
        .from(organizationsSchema)
        .where(eq(organizationsSchema.clerkOrgId, orgId))
        .limit(1);
    }
    
    // Fallback to userId if not found by orgId
    if (existingOrg.length === 0) {
      existingOrg = await db
        .select()
        .from(organizationsSchema)
        .where(eq(organizationsSchema.userId, userId))
        .limit(1);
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
      
      const categoryToPersist = normalizedBusinessCategory ?? existingOrg[0].businessCategory ?? '';
      console.log('[saveOrganization] Existing org businessCategory:', existingOrg[0].businessCategory);
      console.log('[saveOrganization] Category to persist (update):', categoryToPersist);

      await db
        .update(organizationsSchema)
        .set({
          businessType,
          businessName: clearedBusinessName,
          firstName: clearedFirstName,
          lastName: clearedLastName,
          businessCategory: categoryToPersist,
          businessAddress,
          businessPhone,
          businessAbout,
          country: finalCountry,
          updatedAt: new Date(),
        })
        .where(whereById);

      // Verify persisted value
      const [postUpdate] = await db
        .select()
        .from(organizationsSchema)
        .where(whereById)
        .limit(1);
      console.log('[saveOrganization] Post-update businessCategory in DB:', postUpdate?.businessCategory);

      // Check if this existing user needs default data initialization
      if (existingOrg.length > 0 && existingOrg[0]) {
        const hasDefaultData = await checkIfUserHasDefaultData(existingOrg[0].id);
        if (!hasDefaultData) {
          // init default data for existing user
          await initializeDefaultData(existingOrg[0].id, businessCategory);
        }
      }
    } else {
      // Create new organization - use provided country or default to GB
      const finalCountry = normalizedCountry || 'GB';
      
      const categoryToInsert = normalizedBusinessCategory || '';
      console.log('[saveOrganization] Category to persist (insert):', categoryToInsert);

      await db
        .insert(organizationsSchema)
        .values({
          clerkOrgId: orgId || undefined, // Store Clerk org ID if available
          userId,
          businessType,
          businessName: clearedBusinessName,
          firstName: clearedFirstName,
          lastName: clearedLastName,
          businessCategory: categoryToInsert,
          businessAddress,
          businessPhone,
          businessAbout,
          country: finalCountry,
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
        await initializeDefaultData(newOrg.id, businessCategory);
        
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
        businessCategory: finalOrg?.businessCategory || businessCategory,
        businessAddress,
        businessPhone,
        businessAbout,
        country: finalCountry,
      }
    };
  } catch (error) {
    console.error('Error saving organization:', error);
    return {
      success: false,
      error: 'Failed to save organization data'
    };
  }
}

export async function loadOrganization() {
  try {
    const organization = await getOrganization();

    return {
      success: true,
      data: organization || null
    };
  } catch (error) {
    console.error('Error loading organization:', error);
    return {
      success: false,
      error: 'Failed to load organization data'
    };
  }
}

// Save Stripe Connect account ID and status after onboarding completion
export async function saveStripeConnectAccount(accountId: string, status: string = 'pending') {
  'use server';
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    await db
      .update(organizationsSchema)
      .set({
        stripeConnectAccountId: accountId,
        stripeConnectAccountStatus: status,
        updatedAt: new Date(),
      })
      .where(eq(organizationsSchema.userId, userId));

    console.log(`[saveStripeConnectAccount] Saved account ID: ${accountId} with status: ${status}`);
    
    return {
      success: true,
      message: 'Stripe Connect account saved successfully'
    };
  } catch (error) {
    console.error('Error saving Stripe Connect account:', error);
    return {
      success: false,
      error: 'Failed to save Stripe Connect account'
    };
  }
}

// Save current onboarding step; if success, also stamp completion time
export async function saveOnboardingStep(step: string) {
  'use server';
  try {
    const { userId } = await auth();
    if (!userId) throw new Error('Unauthorized');

    const update: Partial<typeof organizationsSchema.$inferInsert> = {
      // cast to any to satisfy partial mapping without importing Infer
      currentOnboardingStep: step as any,
      updatedAt: new Date(),
    } as any;

    if (step === 'success') {
      (update as any).onboardingCompletedAt = new Date();
    }

    await db
      .update(organizationsSchema)
      .set(update as any)
      .where(eq(organizationsSchema.userId, userId));

    return { success: true };
  } catch (error) {
    console.error('Error saving onboarding step:', error);
    return { success: false, error: 'Failed to save onboarding step' };
  }
}
