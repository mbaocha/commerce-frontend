import { z } from 'zod';

import { toNamecase } from '@/utils/namecase';

export const CUSTOMER_NAME_MAX_LENGTH = 255;

/** Exact-match placeholders after trim/collapse/casefold. Includes existing Guest/Unknown equivalents. */
const PLACEHOLDER_CUSTOMER_NAMES = new Set([
  'guest',
  'anonymous',
  'unknown',
  'none',
  'n/a',
]);

const baseOrganizationId = z.coerce.number({
  invalid_type_error: 'organization_id must be a number',
  required_error: 'organization_id is required',
}).int('organization_id must be an integer').positive('organization_id must be positive');

const baseCustomerId = z.coerce.number({
  invalid_type_error: 'customer_id must be a number',
  required_error: 'customer_id is required',
}).int('customer_id must be an integer').positive('customer_id must be positive');

const optionalPhone = z
  .string()
  .trim()
  .min(1, 'phone cannot be empty')
  .optional()
  .transform(value => (value && value.length > 0 ? value : undefined));

const optionalEmail = z
  .string()
  .trim()
  .email('email must be valid')
  .optional()
  .transform(value => (value && value.length > 0 ? value.toLowerCase() : undefined));

const customerRegistrationSchema = z
  .object({
    organization_id: baseOrganizationId,
    name: z.string().trim().min(1, 'name is required'),
    phone: optionalPhone,
    email: optionalEmail,
  })
  .superRefine((data, ctx) => {
    if (!data.phone && !data.email) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either phone or email is required.',
        path: ['phone'],
      });
    }
  })
  .transform(data => ({
    organizationId: data.organization_id,
    name: data.name.trim(),
    phone: data.phone,
    email: data.email,
  }));

const customerLookupSchema = z
  .object({
    organization_id: baseOrganizationId,
    phone: optionalPhone,
    email: optionalEmail,
  })
  .superRefine((data, ctx) => {
    if (!data.phone && !data.email) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either phone or email is required.',
        path: ['phone'],
      });
    }
  })
  .transform(data => ({
    organizationId: data.organization_id,
    phone: data.phone,
    email: data.email,
  }));

const customerNameSchema = z
  .string({
    required_error: 'name is required',
    invalid_type_error: 'name must be a string',
  })
  .transform((value, ctx) => {
    const name = toNamecase(value);
    if (!name) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'name cannot be empty',
      });
      return z.NEVER;
    }
    if (name.length > CUSTOMER_NAME_MAX_LENGTH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `name must be at most ${CUSTOMER_NAME_MAX_LENGTH} characters`,
      });
      return z.NEVER;
    }
    if (PLACEHOLDER_CUSTOMER_NAMES.has(name.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'name cannot be a placeholder',
      });
      return z.NEVER;
    }
    return name;
  });

// Match the existing lowercase email lookup without changing the authorized name.
const createOnlySchema = z.object({
  create_only: z.object({
    organization_id: z.number().int().positive().max(2147483647),
    name: z.string().max(CUSTOMER_NAME_MAX_LENGTH)
      .refine(value => value === value.trim() && !/\p{Cc}/u.test(value) && customerNameSchema.safeParse(value).success),
    phone: z.string().regex(/^\+[1-9]\d{1,14}$/).optional(),
    email: z.string().max(255).email().toLowerCase().optional(),
    contactless: z.literal(true).optional(),
  }).strict().refine(data => [data.phone, data.email, data.contactless].filter(Boolean).length === 1),
}).strict();

export function validateCustomerCreation(data: unknown) {
  return createOnlySchema.safeParse(data);
}

export type CustomerCreationInput = z.infer<typeof createOnlySchema>['create_only'];

const customerNameUpdateBodySchema = z.object(
  {
    name: customerNameSchema,
  },
  {
    required_error: 'Request body must be an object',
    invalid_type_error: 'Request body must be an object',
  },
).transform(data => ({
  name: data.name,
}));

const customerScopedIdsSchema = z
  .object({
    organization_id: baseOrganizationId,
    customer_id: baseCustomerId,
  })
  .transform(data => ({
    organizationId: data.organization_id,
    customerId: data.customer_id,
  }));

export type CustomerRegistrationInput = z.infer<typeof customerRegistrationSchema>;
export type CustomerLookupInput = z.infer<typeof customerLookupSchema>;
export type CustomerNameUpdateInput = z.infer<typeof customerNameUpdateBodySchema>;
export type CustomerScopedIdsInput = z.infer<typeof customerScopedIdsSchema>;

export function validateCustomerRegistration(data: unknown) {
  return customerRegistrationSchema.safeParse(data);
}

export function validateCustomerLookup(data: unknown) {
  return customerLookupSchema.safeParse(data);
}

export function validateCustomerNameUpdate(data: unknown) {
  return customerNameUpdateBodySchema.safeParse(data);
}

export function validateCustomerScopedIds(data: unknown) {
  return customerScopedIdsSchema.safeParse(data);
}
