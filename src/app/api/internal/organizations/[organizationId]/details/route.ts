import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { sql } from 'drizzle-orm';

import { isTemplateFreeServiceCategory } from '@/config/globalConfig';
import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { catalogItemsSchema } from '@/models/Schema';
import { getOrganizationDetails } from '@/services/organizationDetails';
import { getBusinessTypeForOrg } from '@/utils/businessType';

function parseOrganizationId(raw: string) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

type RouteContext = {
  params: Promise<{
    organizationId: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  const authError = assertInternalServiceAuth(request);
  if (authError) return authError;

  try {
    const params = await context.params;
    const organizationId = parseOrganizationId(params.organizationId);

    if (!organizationId) {
      return fail('organization_id must be a positive integer', 422);
    }

    const details = await getOrganizationDetails(organizationId, true);

    if (!details) {
      return fail('Organization not found', 404);
    }

    const derivedBusinessType = getBusinessTypeForOrg(details.organization);
    const [maxUpdatedRow] = await db
      .select({
        maxUpdatedAt: sql<string>`max(${catalogItemsSchema.updatedAt})`,
      })
      .from(catalogItemsSchema)
      .where(sql`${catalogItemsSchema.organizationId} = ${organizationId}`);
    const catalogLastUpdated = maxUpdatedRow?.maxUpdatedAt
      ? new Date(maxUpdatedRow.maxUpdatedAt).toISOString()
      : null;

    const categoryId = details.organization.businessCategoryId ?? null;
    return ok({
      organization: {
        ...details.organization,
        // Core reads this legacy field as a template identifier.
        businessCategoryId: isTemplateFreeServiceCategory(categoryId) ? null : categoryId,
      },
      business_category_id: categoryId,
      business_type: derivedBusinessType,
      catalog_last_updated_at: catalogLastUpdated,
      catalog: details.catalog,
      availability: details.availability,
    });
  } catch (err) {
    console.error('[GET /api/internal/organizations/[id]/details] Error:', err);
    if (err instanceof Error) {
      console.error('Error message:', err.message);
      console.error('Error stack:', err.stack);
    }
    return errorResponse(err);
  }
}
