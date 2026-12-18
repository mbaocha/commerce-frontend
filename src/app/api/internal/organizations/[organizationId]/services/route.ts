import { sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { catalogItemsSchema } from '@/models/Schema';
import { getOrganizationServices } from '@/services/organizationServices';

import { serviceImageDelivery } from '@/services/serviceImages';

type RouteContext = {
  params: Promise<{
    organizationId: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  try {
    const params = await context.params;
    const organizationIdRaw = params.organizationId;

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }

    const url = new URL(request.url);
    if (url.searchParams.has('image_services')) {
      const raw = url.searchParams.get('image_services')!;
      const ids = raw.split(',').map(Number);
      if (String(organizationId) !== organizationIdRaw || url.searchParams.size !== 1
        || ids.length > 8 || new Set(ids).size !== ids.length || ids.join(',') !== raw
        || ids.some(id => !Number.isSafeInteger(id) || id < 1 || id > 2147483647)) {
        return fail('Invalid image selection.', 422);
      }
      try {
        const images = process.env.MEDIA_S3_BUCKET ? await serviceImageDelivery(organizationId, ids) : [];
        const response = ok({ images });
        response.headers.set('Cache-Control', 'private, no-store');
        return response;
      } catch {
        return fail('Images unavailable.', 503);
      }
    }
    const category = url.searchParams.get('category') ?? undefined;
    const isActiveRaw = url.searchParams.get('is_active');
    const isActive = isActiveRaw !== null ? isActiveRaw === 'true' : undefined;
    const includeRetired = url.searchParams.get('include_retired') === 'true';
    if (includeRetired && isActive === false) {
      return fail('Retirement evidence requires an active services query.', 422);
    }

    const [result, maxUpdatedRow] = await Promise.all([
      getOrganizationServices(organizationId, {
        category,
        isActive,
        includeRetired,
        includeAppointmentTerms: true,
      }),
      db
        .select({
          maxUpdatedAt: sql<string>`max(${catalogItemsSchema.updatedAt})`,
        })
        .from(catalogItemsSchema)
        .where(sql`${catalogItemsSchema.organizationId} = ${organizationId}`),
    ]);

    const maxUpdatedAtRaw = maxUpdatedRow?.[0]?.maxUpdatedAt ?? null;
    const catalogLastUpdated = maxUpdatedAtRaw ? new Date(maxUpdatedAtRaw).toISOString() : null;

    return ok(
      {
        catalog_last_updated_at: catalogLastUpdated,
        ...result,
      },
      200,
    );
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}
