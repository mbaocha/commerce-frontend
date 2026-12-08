'use server';

import { and, eq, inArray } from 'drizzle-orm';

import { isTemplateFreeServiceCategory, listFamiliesForBusinessCategory } from '@/config/globalConfig';
import { db } from '@/libs/DB';
import { bookingsSchema, catalogItemsSchema, knowledgeChunksSchema } from '@/models/Schema';
import { embedBatch } from '@/utils/embeddings';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { getOrganization } from '@/utils/organization';

export async function saveServices(services: any[]) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    if (!organization.businessCategoryId) {
      return {
        success: false,
        error: 'Set a business category before saving services.',
      };
    }

    const derivedBusinessType = getBusinessTypeForOrg(organization);
    if (derivedBusinessType && derivedBusinessType !== 'services') {
      return {
        success: false,
        error: 'This organization is not configured for services.',
      };
    }

    const templateFree = isTemplateFreeServiceCategory(organization.businessCategoryId);
    const allowedFamilies = listFamiliesForBusinessCategory(organization.businessCategoryId);
    const allowedFamilyKeys = new Set(allowedFamilies.map(f => f.id));

    if (!templateFree && allowedFamilyKeys.size === 0) {
      return {
        success: false,
        error: 'No service families available for this business category. Please update global config or category.',
      };
    }

    // Get existing services
    const existingServices = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
        ),
      );

    // Get services that are referenced by appointments (cannot be deleted)
    const referencedServiceIds = await db
      .selectDistinct({ catalogItemId: bookingsSchema.catalogItemId })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          eq(bookingsSchema.bookingType, 'service'),
        ),
      );

    const referencedIds = new Set(
      referencedServiceIds.map(r => r.catalogItemId).filter((id): id is number => id !== null),
    );

    // Build lookup for revive (case-insensitive)
    const existingByName = new Map<string, any>();
    existingServices.forEach((s) => {
      existingByName.set((s.name ?? '').toLowerCase(), s);
    });

    // Normalize and filter incoming services
    const existingById = new Map(existingServices.map(service => [service.id, service]));
    const servicesToSave = services
      .map((service: any) => {
        const name = String(service?.name ?? '').trim();
        const priceStr = String(service?.price ?? '').trim();
        const durationStr = String(service?.duration ?? service?.durationMinutes ?? '').trim();
        const details = String(service?.details ?? '').trim();
        const reservationFeeStr = String(service?.reservationFee ?? '').trim();
        const canonicalKeyRaw = typeof service?.canonicalKey === 'string' ? service.canonicalKey : '';
        const canonicalKey = canonicalKeyRaw.trim();
        const id = service?.id ? Number.parseInt(String(service.id), 10) : null;
        // Drop an existing family when the organization switches to custom services.
        const obsoleteFamily = templateFree && id !== null
          && existingById.get(id)?.canonicalKey === canonicalKey;

        // Revive instead of recreate if an inactive service with same name exists
        let reviveId: number | null = null;
        if (!service?.id && name) {
          const match = existingByName.get(name.toLowerCase());
          if (match && match.isActive === false) {
            reviveId = match.id;
          }
        }

        return {
          id,
          reviveId,
          name,
          priceStr,
          durationStr,
          details,
          reservationFeeStr,
          canonicalKey: obsoleteFamily ? '' : canonicalKey,
        };
      })
      // Keep services even if price/duration are empty to avoid unintended deletions;
      // only drop rows with no name.
      .filter(s => s.name !== '');

    // Validate service types against this category's configured families.
    for (const svc of servicesToSave) {
      if (!templateFree && !svc.canonicalKey) {
        return {
          success: false,
          error: 'Select a service type for each service.',
        };
      }
      if (svc.canonicalKey && !allowedFamilyKeys.has(svc.canonicalKey)) {
        return {
          success: false,
          error: `"${svc.name}" has an invalid service type ("${svc.canonicalKey}"). Edit that service and select a valid type.`,
        };
      }
    }

    const servicesToInsert = servicesToSave
      .filter(s => !s.id) // New services without ID
      .map(s => ({
        organizationId: organization.id,
        name: s.name,
        type: 'service' as const,
        config: {
          price: Number.parseFloat(s.priceStr) || 0,
          durationMinutes: Number.parseInt(s.durationStr, 10) || 0,
          details: s.details,
          reservationFee: Number.parseFloat(s.reservationFeeStr) || 0,
          canonical_id: s.canonicalKey || null,
        },
        canonicalKey: s.canonicalKey || null,
        isActive: true,
      }));

    const servicesToUpdate = servicesToSave.filter(s => s.id); // Existing services with ID

    // Update existing services
    for (const service of servicesToUpdate) {
      await db
        .update(catalogItemsSchema)
        .set({
          name: service.name,
          config: {
            price: Number.parseFloat(service.priceStr) || 0,
            durationMinutes: Number.parseInt(service.durationStr, 10) || 0,
            details: service.details,
            reservationFee: Number.parseFloat(service.reservationFeeStr) || 0,
            canonical_id: service.canonicalKey || null,
          },
          canonicalKey: service.canonicalKey || null,
          isActive: true,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(catalogItemsSchema.id, service.id!),
            eq(catalogItemsSchema.organizationId, organization.id),
            eq(catalogItemsSchema.type, 'service'),
          ),
        );
    }

    // Insert new services (or revive existing inactive)
    if (servicesToInsert.length > 0) {
      const toRevive = servicesToInsert.filter(s => (s as any).reviveId);
      for (const revive of toRevive) {
        const reviveId = (revive as any).reviveId as number;
        await db
          .update(catalogItemsSchema)
          .set({
            name: revive.name,
            type: 'service',
            config: revive.config,
            canonicalKey: revive.canonicalKey,
            isActive: true,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(catalogItemsSchema.id, reviveId),
              eq(catalogItemsSchema.organizationId, organization.id),
              eq(catalogItemsSchema.type, 'service'),
            ),
          );
      }

      const toInsert = servicesToInsert.filter(s => !(s as any).reviveId);
      if (toInsert.length > 0) {
        await db.insert(catalogItemsSchema).values(toInsert);
      }
    }

    // Soft-delete services that are no longer in the list, BUT only if they're not referenced by appointments
    const incomingIds = new Set(
      servicesToSave.map(s => s.id).filter((id): id is number => id !== null),
    );
    const servicesToDelete = existingServices
      .filter(existing => !incomingIds.has(existing.id))
      .filter(existing => !referencedIds.has(existing.id));

    if (servicesToDelete.length > 0) {
      const idsToDelete = servicesToDelete.map(s => s.id);
      await db
        .update(catalogItemsSchema)
        .set({
          isActive: false,
          updatedAt: new Date(),
        })
        .where(inArray(catalogItemsSchema.id, idsToDelete));
    }

    // Re-index service descriptions into knowledge_chunks (non-blocking)
    indexServiceChunks(organization.id).catch(err =>
      console.error('[saveServices] Embedding failed (non-blocking):', err),
    );

    return {
      success: true,
      message: 'Services saved successfully',
    };
  } catch (error) {
    console.error('Error saving services:', error);
    return {
      success: false,
      error: 'Failed to save services',
    };
  }
}

async function indexServiceChunks(orgId: number) {
  const activeServices = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.organizationId, orgId),
        eq(catalogItemsSchema.isActive, true),
        eq(catalogItemsSchema.type, 'service'),
      ),
    );

  const withDetails = activeServices.filter((s) => {
    const details = ((s.config ?? {}) as Record<string, any>).details;
    return typeof details === 'string' && details.trim().length > 0;
  });

  // Clear existing service chunks for this org
  await db
    .delete(knowledgeChunksSchema)
    .where(
      and(
        eq(knowledgeChunksSchema.orgId, orgId),
        eq(knowledgeChunksSchema.sourceType, 'service'),
      ),
    );

  if (withDetails.length === 0) return;

  const rows = withDetails.map((service) => {
    const cfg = (service.config ?? {}) as Record<string, any>;
    const details = (cfg.details as string).trim();
    const parts: string[] = [`Service: ${service.name}`];
    if (cfg.category) parts.push(`Category: ${cfg.category}`);
    if (cfg.price) parts.push(`Price: ${cfg.price}`);
    return { service, details, embedText: `[${parts.join(' | ')}]\n${details}` };
  });

  try {
    const embeddings = await embedBatch(rows.map(r => r.embedText));
    const valid = rows.map((r, i) => ({
      orgId,
      sourceType: 'service' as const,
      sourceId: r.service.id,
      content: r.details,
      embedding: embeddings[i]!,
    }));
    if (valid.length > 0) await db.insert(knowledgeChunksSchema).values(valid);
  } catch (err) {
    console.error('[indexServiceChunks] Batch embedding failed:', err);
  }
}

export async function loadServices() {
  try {
    // Get organization
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }
    const services = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
        ),
      );
    return {
      success: true,
      data: services.map((service) => {
        const config = (service.config ?? {}) as Record<string, any>;
        return {
          id: service.id,
          name: service.name,
          price: config.price ?? '',
          durationMinutes: config.durationMinutes ?? '',
          duration: config.durationMinutes ?? '',
          details: config.details ?? '',
          reservationFee: config.reservationFee ?? '',
          canonicalKey: (service.canonicalKey ?? config.canonical_id ?? ''),
        };
      }),
    };
  } catch (error) {
    console.error('Error loading services:', error);
    return {
      success: false,
      error: 'Failed to load services',
    };
  }
}
