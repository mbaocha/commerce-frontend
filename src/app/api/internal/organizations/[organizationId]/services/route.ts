import { sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { catalogItemsSchema } from '@/models/Schema';
import { getOrganizationServices } from '@/services/organizationServices';
import { optionImageDelivery, serviceImageDelivery } from '@/services/serviceImages';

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
    const option = url.searchParams.has('image_field') || url.searchParams.has('image_revision');
    if (option || url.searchParams.has('image_services')) {
      const field = url.searchParams.get('image_field') ?? '';
      const revision = url.searchParams.get('image_revision') ?? '';
      const raw = url.searchParams.get('image_services') ?? '';
      const ids = raw.split(',').map(Number);
      if (String(organizationId) !== organizationIdRaw || url.searchParams.size !== (option ? 3 : 1)
        || (option && (ids.length !== 1 || !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(field)
          || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(revision)))
          || ids.length > 8 || new Set(ids).size !== ids.length || ids.join(',') !== raw
          || ids.some(id => !Number.isSafeInteger(id) || id < 1 || id > 2147483647)) {
        return fail('Invalid image selection.', 422);
      }
      try {
        const data = !process.env.MEDIA_S3_BUCKET
          ? { images: [] }
          : option
            ? await optionImageDelivery(organizationId, ids[0]!, field, revision)
            : { images: await serviceImageDelivery(organizationId, ids) };
        const response = ok(data);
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
