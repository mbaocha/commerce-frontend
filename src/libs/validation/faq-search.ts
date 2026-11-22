import { z } from 'zod';

const faqSearchSchema = z
  .object({
    query: z
      .string({
        required_error: 'query is required',
      })
      .min(1, 'query must not be empty')
      .max(500, 'query must not exceed 500 characters')
      .trim(),
    limit: z.coerce
      .number({
        invalid_type_error: 'limit must be a number',
      })
      .int('limit must be an integer')
      .min(1, 'limit must be at least 1')
      .max(20, 'limit must not exceed 20')
      .optional()
      .default(5),
    threshold: z.coerce
      .number({
        invalid_type_error: 'threshold must be a number',
      })
      .min(0, 'threshold must be between 0 and 1')
      .max(1, 'threshold must be between 0 and 1')
      .optional()
      .default(0.7),
    vector_candidates: z.coerce
      .number({
        invalid_type_error: 'vector_candidates must be a number',
      })
      .int('vector_candidates must be an integer')
      .min(1, 'vector_candidates must be at least 1')
      .max(10, 'vector_candidates must not exceed 10')
      .optional()
      .default(3),
    tone: z
      .string()
      .max(50, 'tone must not exceed 50 characters')
      .optional(),
    category: z
      .string()
      .max(100, 'category must not exceed 100 characters')
      .optional(),
  })
  .transform(data => ({
    query: data.query,
    limit: data.limit,
    threshold: data.threshold,
    vectorCandidates: data.vector_candidates,
    tone: data.tone || undefined,
    category: data.category || undefined,
  }));

export type FAQSearchInput = z.infer<typeof faqSearchSchema>;

export function validateFAQSearchParams(data: unknown) {
  return faqSearchSchema.safeParse(data);
}

