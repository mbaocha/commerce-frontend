import { createHash } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import type Stripe from 'stripe';

import { db } from '@/libs/DB';
import { bookingsSchema, cancellationsSchema, idempotencyRecordsSchema, organizationMembersSchema, organizationsSchema, paymentsSchema, serviceRefundOperationsSchema } from '@/models/Schema';
import type { WebhookTx } from '@/services/bookingPaymentSuccess';
import { claimIdempotencyKey, completeIdempotencyKey, lockBookingRowForUpdate } from '@/services/idempotency';
import { policyEngine } from '@/services/policy/PolicyEngine';
import type { RefundMethod } from '@/types/policy';

import type { ProcessRefundInput, ProcessRefundResult } from './RefundService';

type Booking = typeof bookingsSchema.$inferSelect;
type RefundLedgerBooking = Pick<Booking, 'id' | 'organizationId' | 'paidAmount' | 'refundBalanceVerified'>;
type CancellationPolicyBooking = Pick<Booking, 'id' | 'organizationId' | 'status'> & { meta: Booking['meta'] | null };
type Cancellation = typeof cancellationsSchema.$inferSelect;
type Organization = typeof organizationsSchema.$inferSelect;
type Payment = typeof paymentsSchema.$inferSelect;
type Operation = typeof serviceRefundOperationsSchema.$inferSelect;
const operations = serviceRefundOperationsSchema;
const holdReason = 'Refund balance is on hold because the payment or refund history requires reconciliation.';
export const providerKey = (operation: Operation) => `service-refund-${operation.providerKey}`;
const isProviderRefund = (method: RefundMethod) => method === 'stripe_automatic' || method === 'stripe_manual';

export class ServiceRefundError extends Error {
  constructor(message: string, readonly status: number = 422) {
    super(message);
  }
}

function minorUnits(amount: number) {
  const minor = Math.round(amount * 100);
  return Number.isSafeInteger(minor) && minor / 100 === amount ? minor : NaN;
}

function validCurrency(currency: string) {
  return /^[A-Z]{3}$/.test(currency)
    && Intl.supportedValuesOf('currency').includes(currency)
    && new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits === 2;
}

export function paymentAccount(payment: Payment): string | null | undefined {
  const account = payment.raw.stripe_account;
  return account === null || (typeof account === 'string' && /^acct_\w+$/.test(account)) ? account : undefined;
}

function attributedRefund(operations: Operation[], id: string, amount: unknown) {
  return operations.some(operation => operation.providerRef === id && operation.amountMinor === amount);
}

type ChargeRefundSnapshot = Pick<Stripe.Charge, 'id' | 'amount_refunded' | 'refunds'>;

export async function completeServiceChargeRefundList<T extends ChargeRefundSnapshot>(
  stripe: Stripe, charge: T, account: string | null, cutoff: number,
  matchesAtCutoff: (refund: Stripe.Refund) => boolean,
): Promise<T> {
  const embedded = charge.refunds?.data ?? [];
  const refunds: Stripe.Refund[] = [];
  const params = { charge: charge.id, created: { lte: cutoff }, limit: 100 };
  const page = account ? stripe.refunds.list(params, { stripeAccount: account }) : stripe.refunds.list(params);
  for await (const refund of page) {
    refunds.push(refund);
  }
  if (refunds.reduce((total, refund) => total + refund.amount, 0) === charge.amount_refunded
    && embedded.every(refund => refunds.some(candidate => candidate.id === refund.id && candidate.amount === refund.amount))
    && refunds.every(refund => refund.created < cutoff
      || (refund.created === cutoff && (embedded.some(candidate => candidate.id === refund.id) || matchesAtCutoff(refund))))) {
    return { ...charge, refunds: { object: 'list', url: '/v1/refunds', data: refunds, has_more: false } };
  }
  return charge;
}

// Preserve the identities from the observation itself. Later charge totals and
// equal amounts cannot identify which refund contributed to this snapshot.
export async function observeServiceChargeRefunds(
  tx: WebhookTx, payment: Payment, charge: ChargeRefundSnapshot, processed: Operation[], requiresIdentification = false,
  retrieval?: { cutoff: number; snapshot: ChargeRefundSnapshot },
) {
  const reported = charge.amount_refunded;
  const list = charge.refunds;
  const refunds = (list?.data ?? []).filter(refund =>
    refund.status !== 'failed' && refund.status !== 'canceled');
  const validIdentities = new Set(refunds.map(refund => refund.id)).size === refunds.length
    && refunds.every(refund => refund.id?.startsWith('re_')
      && Number.isSafeInteger(refund.amount) && refund.amount > 0
      && objectId(refund.charge) === payment.stripeChargeId
      && objectId(refund.payment_intent) === payment.stripePaymentIntentId
      && refund.currency?.toUpperCase() === payment.currency?.toUpperCase());
  const identified = validIdentities && list?.has_more === false
    && refunds.reduce((total, refund) => total + refund.amount, 0) === reported;

  const previous = payment.raw.service_refund_observed as Record<string, number> | undefined;
  const unexplained = validIdentities ? refunds.filter(refund =>
    !attributedRefund(processed, refund.id, refund.amount)) : [];
  const accounted = processed.reduce((total, operation) => total + operation.amountMinor, 0);
  const invalid = !Number.isSafeInteger(reported) || reported < 0 || !validIdentities
    || unexplained.some(refund => previous?.[refund.id] !== undefined && previous[refund.id] !== refund.amount);
  const incomplete = (requiresIdentification || reported > accounted || list?.has_more === false)
    && !identified;
  if (!invalid && !incomplete && unexplained.length === 0) return false;

  payment.raw = {
    ...payment.raw,
    ...(invalid || (incomplete && !retrieval) ? { service_refund_unattributed: true } : {}),
    ...(incomplete && retrieval ? { service_refund_retrieval: retrieval } : {}),
    ...(unexplained.length ? {
      service_refund_observed: { ...previous, ...Object.fromEntries(unexplained.map(refund => [refund.id, refund.amount])) },
    } : {}),
  };
  await tx.update(paymentsSchema).set({ raw: payment.raw }).where(eq(paymentsSchema.id, payment.id));
  return invalid || incomplete || unexplained.length > 0;
}

export async function quoteServiceRefund(
  stripe: Stripe, booking: Booking, organization: Organization, cancellation: Cancellation | null,
  requested: number, method: RefundMethod, currency?: string,
) {
  return db.transaction(async (tx) => {
    await lockBookingRowForUpdate(tx, booking.id, organization.id);
    const [current] = await tx.select().from(bookingsSchema).where(and(
      eq(bookingsSchema.id, booking.id), eq(bookingsSchema.organizationId, organization.id),
      eq(bookingsSchema.bookingType, 'service'),
    ));
    if (!current) return { canRefund: false, reason: 'Booking not found', refundableAmount: 0, maxRefundable: 0 };
    return serviceRefundBalance(tx, stripe, current, organization, cancellation, requested, method, currency);
  });
}

async function serviceRefundBalanceRecords(tx: WebhookTx, booking: RefundLedgerBooking) {
  const scope = (table: typeof paymentsSchema | typeof cancellationsSchema) => and(
    eq(table.organizationId, booking.organizationId), eq(table.bookingType, 'service'), eq(table.bookingId, booking.id),
  );
  const payments = await tx.select().from(paymentsSchema).where(scope(paymentsSchema));
  const cancellations = await tx.select().from(cancellationsSchema).where(scope(cancellationsSchema));
  return { payments, cancellations };
}

function hasRecordedBalanceHold(payments: Payment[], cancellations: Cancellation[]) {
  return payments.some(payment => payment.raw.reconciliation_required === true || payment.raw.service_refund_unattributed === true
      || payment.raw.service_refund_retrieval
      || Object.keys(payment.raw.service_refund_pending_events ?? {}).length > 0)
    || cancellations.some(row => row.processorRef || row.processedAt || Number(row.refundAmount) !== 0
      || row.refundAmountMinor !== 0 || row.refundStatus === 'processed' || row.refundStatus === 'failed');
}

function hasUnmatchedRefundObservation(payment: Payment, history: Operation[]) {
  const resolved = history.filter(operation => operation.paymentId === payment.id && operation.status !== 'pending');
  return Object.entries(payment.raw.service_refund_observed ?? {})
    .some(([id, amount]) => !attributedRefund(resolved, id, amount));
}

async function corroborateServiceRefundPayment(
  tx: WebhookTx, stripe: Stripe, payment: Payment, tied: Operation[], pending?: Operation,
) {
  if (!payment.stripePaymentIntentId && !payment.stripeChargeId) {
    return { held: ['online', 'stripe', 'stripe_checkout'].includes(payment.paymentMethod ?? '')
      || Boolean(payment.raw.stripe_event_id) };
  }
  const account = paymentAccount(payment);
  if (account === undefined || !payment.stripePaymentIntentId || !payment.stripeChargeId) return { held: true };
  const processed = tied.filter(operation => operation.status === 'processed');
  const accounted = processed.reduce((total, operation) => total + operation.amountMinor, 0);
  const completeRetrieval = async (snapshot: ChargeRefundSnapshot, cutoff: number) => {
    try {
      // Stripe timestamps have second precision. At the boundary, require an
      // embedded identity or a match to an operation already reserved then.
      return await completeServiceChargeRefundList(stripe, snapshot, account, cutoff,
        refund => tied.some(operation => operation.createdAt.getTime() < (cutoff + 1) * 1000
          && matchesServiceRefund(operation, refund, account)));
    } catch {
      return snapshot;
    }
  };

  // Corroborate even manual refunds so out-of-band activity cannot consume
  // part of the opening balance without being detected.
  let charge: Stripe.Charge;
  try {
    const params = { expand: ['refunds'] };
    charge = account
      ? await stripe.charges.retrieve(payment.stripeChargeId, params, { stripeAccount: account })
      : await stripe.charges.retrieve(payment.stripeChargeId, params);
  } catch {
    return { held: true };
  }
  const cutoff = Math.floor(Date.now() / 1000);
  if (charge.id !== payment.stripeChargeId || objectId(charge.payment_intent) !== payment.stripePaymentIntentId
    || charge.currency?.toUpperCase() !== payment.currency?.toUpperCase() || !charge.paid || !charge.captured
    || charge.amount_captured !== payment.amountMinor
    || charge.disputed || (typeof payment.raw.livemode === 'boolean' && charge.livemode !== payment.raw.livemode)) {
    return { held: true };
  }

  const snapshot = { id: charge.id, amount_refunded: charge.amount_refunded, refunds: charge.refunds };
  const retrieval = charge.refunds?.has_more !== false && charge.amount_refunded > accounted;
  const observation = retrieval ? await completeRetrieval(snapshot, cutoff) : snapshot;
  // Exact evidence can settle this reservation while other activity still holds the balance.
  const exact = pending?.paymentId === payment.id
    ? observation.refunds?.data.filter(refund => matchesServiceRefund(pending, refund, account))
    : undefined;
  const operation = pending && exact?.length === 1 && exact[0]
    ? await applyServiceRefundEvidence(tx, pending, exact[0]) : undefined;
  if (operation?.status === 'processed') processed.push(operation);

  const held = await observeServiceChargeRefunds(tx, payment, observation, processed, retrieval,
    retrieval ? { cutoff, snapshot } : undefined)
    || charge.amount_refunded !== accounted + (operation?.status === 'processed' ? operation.amountMinor : 0)
    || (exact?.length ?? 0) > 1;
  return { held, operation };
}

async function readRefundLedger(
  tx: WebhookTx, booking: RefundLedgerBooking,
  { payments, cancellations }: { payments: Payment[]; cancellations: Cancellation[] },
) {
  const rejected = (reason: string) => ({ kind: 'held' as const, reason });
  if (hasRecordedBalanceHold(payments, cancellations)) return rejected(holdReason);

  const history = await tx.select().from(operations).where(and(
    eq(operations.organizationId, booking.organizationId), eq(operations.bookingId, booking.id),
  ));
  const settled = payments.filter(payment => payment.status === 'succeeded');
  const credits = settled.filter(payment => payment.amountMinor > 0);
  const paymentCurrency = credits[0]?.currency?.toUpperCase();
  if (!settled.length && Number(booking.paidAmount) === 0 && !history.some(row => row.status !== 'failed')) {
    return { kind: 'empty' as const, reason: booking.refundBalanceVerified
      ? 'No refundable payment evidence is available.' : holdReason };
  }
  if (!booking.refundBalanceVerified || !paymentCurrency) return rejected(holdReason);
  if (!validCurrency(paymentCurrency)) {
    return rejected('Refund currency or currency precision does not match the supported payment currency.');
  }

  const reversed = new Set<number>();
  for (const payment of settled) {
    if (minorUnits(Number(payment.amount)) !== payment.amountMinor) return rejected(holdReason);
    if (payment.amountMinor > 0) {
      if (payment.currency?.toUpperCase() !== paymentCurrency) return rejected(holdReason);
      continue;
    }
    const original = credits.find(credit => credit.id === payment.raw.reversed_payment_id);
    if (payment.raw.source !== 'payment_reversal' || !original
      || payment.currency?.toUpperCase() !== paymentCurrency || original.amountMinor !== -payment.amountMinor || reversed.has(original.id)) return rejected(holdReason);
    reversed.add(original.id);
  }
  const netPaid = settled.reduce((sum, payment) => sum + payment.amountMinor, 0);
  if (netPaid !== minorUnits(Number(booking.paidAmount))) return rejected(holdReason);

  const active = history.filter(operation => operation.status !== 'failed');
  if (active.some(operation => operation.currency !== paymentCurrency)) return rejected(holdReason);
  const reserved = active.reduce((sum, operation) => sum + operation.amountMinor, 0);

  return { kind: 'verified' as const, credits, paymentCurrency, reversed, netPaid, history, active, reserved };
}

function hasAmbiguousCancellationLedger(ledger: Extract<Awaited<ReturnType<typeof readRefundLedger>>, { kind: 'verified' }>) {
  const { credits, history, active, reversed, netPaid, reserved } = ledger;
  const invalidTarget = active.some(operation => operation.paymentId === null
    ? operation.method === 'stripe_automatic' || operation.method === 'stripe_manual'
    : !credits.some(credit => credit.id === operation.paymentId && !reversed.has(credit.id)));
  const recordedHold = credits.some(payment => hasUnmatchedRefundObservation(payment, history)
    || active.filter(operation => operation.paymentId === payment.id)
      .reduce((sum, operation) => sum + operation.amountMinor, 0) > payment.amountMinor);
  return reserved > netPaid || invalidTarget || recordedHold;
}

export async function readCancellationPaymentBalance(tx: WebhookTx, booking: RefundLedgerBooking) {
  const ledger = await readRefundLedger(tx, booking, await serviceRefundBalanceRecords(tx, booking));
  if (ledger.kind !== 'verified') return { kind: ledger.kind };
  if (hasAmbiguousCancellationLedger(ledger)) return { kind: 'held' as const };
  return { kind: 'verified' as const, currency: ledger.paymentCurrency,
    paidMinor: ledger.netPaid, reservedMinor: ledger.reserved };
}

function cancellationPolicyLimit(
  booking: CancellationPolicyBooking, cancellations: Cancellation[],
) {
  const terms = booking.meta?.customer_cancellation_terms;
  if (terms === undefined) return { kind: 'legacy' as const };
  if (!terms || typeof terms !== 'object') return { kind: 'held' as const };
  const value = terms as Record<string, unknown>;
  const ceiling = value.ceiling_minor;
  const currency = value.currency;
  if (
    value.booking_id !== booking.id || value.organization_id !== booking.organizationId
    || booking.status !== 'cancelled' || value.balance_status !== 'verified'
    || !cancellations.some(row => row.id === value.cancellation_id && row.cancellationType === 'cancelled')
    || typeof ceiling !== 'number' || !Number.isSafeInteger(ceiling) || ceiling < 0
    || (currency !== null && (typeof currency !== 'string' || !validCurrency(currency)))
    || (ceiling > 0 && typeof currency !== 'string')
  ) return { kind: 'held' as const };
  return { kind: 'canonical' as const, ceiling, currency };
}

export async function readCustomerCancellationRefund(booking: RefundLedgerBooking & CancellationPolicyBooking) {
  return db.transaction(async tx => {
    const records = await serviceRefundBalanceRecords(tx, booking);
    const limit = cancellationPolicyLimit(booking, records.cancellations);
    if (limit.kind === 'legacy') return undefined;
    const ledger = await readRefundLedger(tx, booking, records);
    if (limit.kind === 'held' || ledger.kind === 'held'
      || (ledger.kind === 'verified' && (
        limit.currency !== ledger.paymentCurrency || hasAmbiguousCancellationLedger(ledger)
      ))) return { status: 'reconciliation_hold' as const };

    const active = ledger.kind === 'verified' ? ledger.active : [];
    const refunded = active.filter(row => row.status === 'processed' && row.processedAt
      && (row.method !== 'stripe_automatic' && row.method !== 'stripe_manual' || row.providerRef))
      .reduce((sum, row) => sum + row.amountMinor, 0);
    const submitted = active.filter(row => row.status === 'pending' && row.providerRef)
      .reduce((sum, row) => sum + row.amountMinor, 0);
    const awaiting = ledger.kind === 'verified'
      ? Math.max(0, Math.min(limit.ceiling, ledger.netPaid) - ledger.reserved) : 0;
    return {
      status: submitted ? 'submitted' as const : refunded ? 'completed' as const
        : awaiting ? 'awaiting_operator' as const : active.length ? 'pending' as const : 'not_eligible' as const,
      currency: limit.currency,
      refundable_amount: awaiting / 100,
      submitted_amount: submitted / 100,
      completed_amount: refunded / 100,
    };
  });
}

async function refundOperator(tx: WebhookTx, organization: Organization, userId: string | undefined) {
  if (!userId) return false;
  if (!organization.clerkOrgId && userId === organization.userId) return true;
  const [member] = await tx.select({ role: organizationMembersSchema.role }).from(organizationMembersSchema)
    .where(and(eq(organizationMembersSchema.organizationId, organization.id), eq(organizationMembersSchema.clerkUserId, userId)))
    .limit(1);
  return member?.role === 'owner' || member?.role === 'admin';
}

async function serviceRefundBalance(
  tx: WebhookTx, stripe: Stripe, booking: Booking, organization: Organization, cancellation: Cancellation | null,
  requested: number, method: RefundMethod, currency?: string, overridePolicy = false,
) {
  const rejected = (reason: string) => ({ canRefund: false, reason, refundableAmount: 0, maxRefundable: 0 });
  const requestedMinor = minorUnits(requested);
  if (!(requestedMinor > 0 && requestedMinor <= 9999999999)) {
    return rejected('Refund amount must be positive and use supported minor units.');
  }

  const { payments, cancellations } = await serviceRefundBalanceRecords(tx, booking);
  const limit = cancellationPolicyLimit(booking, cancellations);
  if (limit.kind === 'held') return rejected(holdReason);
  const cancellationRecord = cancellation ? cancellations.find(row => row.id === cancellation.id) : undefined;
  if (cancellation && !cancellationRecord) return rejected('Cancellation not found.');
  if (!booking.refundBalanceVerified) return rejected(holdReason);
  const ledger = await readRefundLedger(tx, booking, { payments, cancellations });
  if (ledger.kind !== 'verified') return rejected(ledger.reason);
  const { credits, paymentCurrency, reversed, netPaid, history, active, reserved } = ledger;
  if (limit.kind === 'canonical' && (
    limit.currency !== paymentCurrency || hasAmbiguousCancellationLedger(ledger)
  )) return rejected(holdReason);
  if (currency !== undefined && currency !== paymentCurrency) {
    return rejected('Refund currency or currency precision does not match the supported payment currency.');
  }

  let paymentTarget: Payment | undefined;
  let targetCapacity = 0;
  for (const payment of credits) {
    const tied = active.filter(operation => operation.paymentId === payment.id);
    // A definitive failure resolves its observed identity only. The current
    // charge must still agree with the processed total before releasing funds.
    if (hasUnmatchedRefundObservation(payment, history)
      || (await corroborateServiceRefundPayment(tx, stripe, payment, tied)).held) return rejected(holdReason);
    if (!payment.stripeChargeId) continue;

    const capacity = payment.amountMinor - tied.reduce((sum, operation) => sum + operation.amountMinor, 0);
    if (!reversed.has(payment.id) && capacity > targetCapacity) {
      paymentTarget = payment;
      targetCapacity = capacity;
    }
  }

  const policy = policyEngine.evaluateRefundPolicy({
    organizationId: organization.id,
    businessCategory: organization.businessCategoryId ?? null,
    bookingType: 'service',
    payments: credits.filter(payment => !reversed.has(payment.id)).map(payment => ({
      id: payment.id, amount: payment.amountMinor / 100, amountMinor: payment.amountMinor, currency: paymentCurrency,
      paymentMethod: payment.paymentMethod || 'unknown', status: 'succeeded',
      stripePaymentIntentId: payment.stripePaymentIntentId ?? undefined, stripeChargeId: payment.stripeChargeId ?? undefined,
    })),
    cancellationDate: (cancellationRecord ?? cancellations.find(row => row.cancellationType !== 'rescheduled'))?.cancelledAt ?? null,
    requestedRefundAmount: (requestedMinor + reserved) / 100,
    refundMethod: method,
  });
  // The policy plugins sum validated payments in major units, which can
  // introduce floating-point error in an otherwise exact cent total.
  const genericCap = Math.round(policy.refundableAmount * 100);
  const policyMinor = limit.kind !== 'canonical' ? genericCap
    : overridePolicy ? netPaid : Math.min(genericCap, limit.ceiling);
  const policyAllows = limit.kind === 'canonical' && overridePolicy ? true : policy.canRefund;
  const maxMinor = Math.max(0, Math.min(
    netPaid - reserved, (Number.isSafeInteger(policyMinor) ? policyMinor : 0) - reserved,
    isProviderRefund(method) ? targetCapacity : Infinity,
  ));
  return {
    canRefund: policyAllows && requestedMinor <= maxMinor,
    reason: !policyAllows ? policy.reason
      : requestedMinor > maxMinor ? `Refund amount exceeds the remaining refundable amount of ${(maxMinor / 100).toFixed(2)}.` : undefined,
    refundableAmount: Math.min(requestedMinor, maxMinor) / 100,
    maxRefundable: maxMinor / 100,
    policyResult: { refundableAmount: policyMinor / 100, refundPercentage: policy.refundPercentage, message: policy.message },
    overrideAudit: limit.kind === 'canonical' && overridePolicy
      ? { frozen_policy_ceiling_minor: limit.ceiling, applied_ceiling_minor: policyMinor, max_available_minor: maxMinor }
      : undefined,
    paymentTarget,
  };
}

export async function reserveServiceRefund(
  tx: WebhookTx, stripe: Stripe, input: ProcessRefundInput, bookingId: number, organization: Organization,
  cancellation: Cancellation | null,
) {
  await lockBookingRowForUpdate(tx, bookingId, organization.id);
  const [booking] = await tx.select().from(bookingsSchema).where(and(
    eq(bookingsSchema.id, bookingId), eq(bookingsSchema.organizationId, organization.id), eq(bookingsSchema.bookingType, 'service'),
  ));
  if (!booking) throw new ServiceRefundError('Booking not found.');
  if (!await refundOperator(tx, organization, input.userId)) {
    throw new ServiceRefundError('An authorized business operator is required.', 403);
  }
  if (input.invalidServiceAmountType) throw new ServiceRefundError('Refund amount must be numeric.');
  const overrideReason = input.policyOverrideReason?.trim();
  const canonical = booking.meta?.customer_cancellation_terms !== undefined;
  if (input.policyOverrideReason !== undefined && (!overrideReason || overrideReason.length > 500 || !canonical)) {
    throw new ServiceRefundError('A reason and canonical cancellation are required for a policy override.');
  }
  const key = input.idempotencyKey?.trim();
  if (!key || key.length > 255) throw new ServiceRefundError('A valid Idempotency-Key header is required.');
  const currency = input.refundCurrency.toUpperCase();
  const amountMinor = minorUnits(input.refundAmount);
  const claim = await claimIdempotencyKey(tx, {
    organizationId: organization.id, operation: 'booking.service_refund', idempotencyKey: key,
    requestFingerprint: createHash('sha256').update(JSON.stringify([
      bookingId, cancellation?.id ?? null, input.refundAmount, currency, input.refundMethod,
      input.notes ?? null, input.skipBookingStatusCheck === true, input.userId ?? null,
      ...(overrideReason ? [overrideReason] : []),
    ])).digest('hex'),
  });
  if (claim.kind === 'conflict') {
    throw new ServiceRefundError('Idempotency-Key was reused with a different request payload.', 409);
  }
  if (claim.kind !== 'claimed') {
    const [existing] = await tx.select().from(operations).where(eq(operations.receiptId, claim.record.id));
    if (!existing) throw new Error('Missing durable service refund operation.');
    return { serviceOperation: existing };
  }
  if (!cancellation && !input.skipBookingStatusCheck && ['completed', 'checked_out'].includes(booking.status.toLowerCase())) {
    throw new ServiceRefundError(`Cannot refund booking with status '${booking.status}'. Use skipBookingStatusCheck to override.`);
  }
  const balance = await serviceRefundBalance(tx, stripe, booking, organization, cancellation, input.refundAmount, input.refundMethod, currency, !!overrideReason);
  if (!balance.canRefund) {
    // Commit observations without retaining a claim for a rejected submission.
    await tx.delete(idempotencyRecordsSchema).where(eq(idempotencyRecordsSchema.id, claim.record.id));
    return { serviceError: new ServiceRefundError(balance.reason || 'Refund is not allowed.') };
  }

  const provider = isProviderRefund(input.refundMethod);
  const payment = provider && 'paymentTarget' in balance ? balance.paymentTarget : undefined;
  if (provider && !payment) throw new ServiceRefundError('No eligible Stripe payment is available.');
  const [operation] = await tx.insert(operations).values({
    receiptId: claim.record.id, organizationId: organization.id, bookingId, cancellationId: cancellation?.id,
    amountMinor, currency, method: input.refundMethod, notes: input.notes, updatedBy: input.userId,
    paymentId: payment?.id, stripeAccount: payment && paymentAccount(payment),
    stripePaymentIntentId: payment?.stripePaymentIntentId, stripeChargeId: payment?.stripeChargeId,
    status: provider ? 'pending' : 'processed',
    processedAt: provider ? null : new Date(),
  }).returning();
  if (!operation) throw new Error('Service refund reservation was not recorded.');
  await completeIdempotencyKey(tx, claim.record.id, {
    operationId: operation.id,
    ...(overrideReason && 'overrideAudit' in balance && balance.overrideAudit ? {
      policy_override: { actor: input.userId, reason: overrideReason, currency, amount_minor: amountMinor,
        ...balance.overrideAudit },
    } : {}),
  });
  return { serviceOperation: operation };
}

export function objectId(object: string | { id: string } | null | undefined) {
  return typeof object === 'string' ? object : object?.id;
}

export function matchesServiceRefund(operation: Operation, refund: Stripe.Refund, account: string | null) {
  return Boolean(operation.paymentId && refund.id?.startsWith('re_')
    && refund.metadata?.service_refund_operation === String(operation.id)
    && refund.metadata?.service_refund_reference === operation.providerKey
    && operation.stripeAccount === account
    && operation.stripePaymentIntentId === objectId(refund.payment_intent)
    && operation.stripeChargeId === objectId(refund.charge)
    && operation.amountMinor === refund.amount && operation.currency === refund.currency?.toUpperCase()
    && (!operation.providerRef || operation.providerRef === refund.id));
}

export async function applyServiceRefundEvidence(tx: WebhookTx, operation: Operation, refund: Stripe.Refund) {
  if (operation.status !== 'pending') return operation;
  const status = refund.status === 'succeeded' ? 'processed'
    : refund.status === 'failed' || refund.status === 'canceled' ? 'failed' : 'pending';
  const [updated] = await tx.update(operations).set({
    status, providerRef: refund.id, processedAt: status === 'processed' ? new Date() : null,
  }).where(eq(operations.id, operation.id)).returning();
  if (!updated) throw new Error('Service refund operation disappeared during reconciliation.');
  return updated;
}

export async function dispatchServiceRefund(stripe: Stripe, reserved: Operation): Promise<ProcessRefundResult> {
  const dispatch = await db.transaction(async (tx) => {
    await lockBookingRowForUpdate(tx, reserved.bookingId, reserved.organizationId);
    const scope = and(eq(operations.bookingId, reserved.bookingId), eq(operations.organizationId, reserved.organizationId));
    const history = await tx.select().from(operations).where(scope);
    const operation = history.find(row => row.id === reserved.id);
    if (!operation) throw new Error('Missing durable service refund operation.');
    const charge = operation.stripeChargeId;
    if (operation.status !== 'pending' || !charge) return { operation };

    const [booking] = await tx.select().from(bookingsSchema).where(and(
      eq(bookingsSchema.id, reserved.bookingId), eq(bookingsSchema.organizationId, reserved.organizationId),
      eq(bookingsSchema.bookingType, 'service'),
    ));
    if (!booking) throw new Error('Missing booking for durable service refund operation.');
    const { payments, cancellations } = await serviceRefundBalanceRecords(tx, booking);
    if (operation.providerRef) {
      const target = payments.find(payment => payment.id === operation.paymentId);
      if (!target || paymentAccount(target) !== operation.stripeAccount
        || target.stripeChargeId !== charge || target.stripePaymentIntentId !== operation.stripePaymentIntentId) {
        return { operation };
      }
      const params = { expand: ['charge'] };
      const request = operation.stripeAccount
        ? stripe.refunds.retrieve(operation.providerRef, params, { stripeAccount: operation.stripeAccount })
        : stripe.refunds.retrieve(operation.providerRef, params);
      const response = request.then((refund) => {
        const expanded = refund.charge;
        if (!expanded || typeof expanded === 'string'
          || (typeof target.raw.livemode === 'boolean' && expanded.livemode !== target.raw.livemode)) return undefined;
        return refund;
      }).catch(() => undefined);
      return { operation, response };
    }
    if (!booking.refundBalanceVerified || hasRecordedBalanceHold(payments, cancellations)
      || payments.some(payment => hasUnmatchedRefundObservation(payment, history))) return { operation };

    const active = history.filter(row => row.status !== 'failed');
    const reservedMinor = active.reduce((sum, row) => sum + row.amountMinor, 0);
    const settled = payments.filter(payment => payment.status === 'succeeded');
    const netPaid = settled.reduce((sum, payment) => sum + payment.amountMinor, 0);
    const reversedTargets = settled.some(payment => payment.amountMinor < 0
      && payment.raw.source === 'payment_reversal'
      && active.some(row => row.paymentId === payment.raw.reversed_payment_id));
    if (netPaid < reservedMinor || reversedTargets) return { operation };

    const credits = settled.filter(payment => payment.amountMinor > 0);
    const target = credits.find(payment => payment.id === operation.paymentId);
    if (!target || target.stripeChargeId !== charge || target.stripePaymentIntentId !== operation.stripePaymentIntentId
      || paymentAccount(target) !== operation.stripeAccount || target.currency?.toUpperCase() !== operation.currency) {
      return { operation };
    }

    let held = false;
    let recovered: Operation | undefined;
    for (const payment of credits) {
      const tied = active.filter(row => row.paymentId === payment.id);
      const result = await corroborateServiceRefundPayment(tx, stripe, payment, tied, operation);
      held ||= result.held;
      recovered ??= result.operation;
    }
    if (held || recovered) return { operation: recovered ?? operation };

    // Stripe retains keys for at least 24 hours. Reserve margin for transport.
    const age = Date.now() - operation.createdAt.getTime();
    if (age < 0 || age >= 23 * 60 * 60 * 1000) return { operation };

    // Start under the booking lock, then release it without awaiting Stripe.
    // A transport or request error alone cannot establish the provider outcome.
    const response = Promise.resolve().then(() => stripe.refunds.create({
      charge,
      amount: operation.amountMinor,
      reason: 'requested_by_customer',
      metadata: {
        service_refund_operation: String(operation.id),
        service_refund_reference: operation.providerKey,
      },
    }, {
      idempotencyKey: providerKey(operation),
      ...(operation.stripeAccount ? { stripeAccount: operation.stripeAccount } : {}),
    })).catch(() => undefined);
    return { operation, response };
  });
  let { operation } = dispatch;
  const refund = await dispatch.response;
  if (refund && matchesServiceRefund(operation, refund, operation.stripeAccount)) {
    operation = await db.transaction(async (tx) => {
      await lockBookingRowForUpdate(tx, reserved.bookingId, reserved.organizationId);
      const [current] = await tx.select().from(operations).where(eq(operations.id, reserved.id));
      if (!current) throw new Error('Missing durable service refund operation.');
      return matchesServiceRefund(current, refund, current.stripeAccount)
        ? applyServiceRefundEvidence(tx, current, refund) : current;
    });
  }
  return {
    success: operation.status !== 'failed',
    refundId: operation.providerRef ?? providerKey(operation),
    operationId: operation.id,
    refundStatus: operation.status,
    error: operation.status === 'failed' ? 'Stripe definitively failed the refund.'
      : operation.status === 'pending' ? 'Refund is pending confirmation. Retry with the same submission.' : undefined,
  };
}
