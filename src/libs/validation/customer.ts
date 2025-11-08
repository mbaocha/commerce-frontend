import { z } from 'zod';

const baseOrganizationId = z.coerce.number({
  invalid_type_error: 'organization_id must be a number',
  required_error: 'organization_id is required',
}).int('organization_id must be an integer').positive('organization_id must be positive');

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

export type CustomerRegistrationInput = z.infer<typeof customerRegistrationSchema>;
export type CustomerLookupInput = z.infer<typeof customerLookupSchema>;

export function validateCustomerRegistration(data: unknown) {
  return customerRegistrationSchema.safeParse(data);
}

export function validateCustomerLookup(data: unknown) {
  return customerLookupSchema.safeParse(data);
}
