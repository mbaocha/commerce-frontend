import { assertInternalServiceAuth } from '@/libs/internalAuth';
import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateFAQSearchParams } from '@/libs/validation/faq-search';
import { searchFAQs } from '@/services/faqSearch';

function parseOrganizationId(raw: string) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

function formatValidationMessage(error: ZodError) {
  return error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join(', ');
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

    // Parse query parameters
    const url = new URL(request.url);
    const rawParams = Object.fromEntries(url.searchParams.entries());

    // Validate query parameters
    const parsed = validateFAQSearchParams({
      ...rawParams,
      query: rawParams.query || '', // Will fail validation if empty
    });

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    // Search FAQs
    const result = await searchFAQs({
      organizationId,
      ...parsed.data,
    });

    return ok({
      faqs: result.faqs.map(faq => ({
        id: faq.id,
        question: faq.question,
        answer: faq.answer,
        answer_variant: faq.answerVariant,
        category: faq.category,
        tone: faq.tone,
        similarity_score: faq.similarityScore,
      })),
      total_matches: result.totalMatches,
      query: parsed.data.query,
    });
  } catch (err) {
    console.error('[GET /api/internal/organizations/[id]/faqs] Error:', err);
    if (err instanceof Error) {
      console.error('Error message:', err.message);
      console.error('Error stack:', err.stack);
    }
    return errorResponse(err);
  }
}

