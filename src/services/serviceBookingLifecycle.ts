/**
 * Service appointment booking lifecycle — catalogue reservation fee authority.
 *
 * Payment required before confirmation when service config has a positive
 * reservation fee / deposit (reservationFee, reservation_fee, or deposit).
 */

export type ServiceLifecycleStatus =
  | 'confirmed'
  | 'reserved_pending_payment'
  | 'expired';

export type ServicePaymentStatus = 'not_required' | 'pending' | 'paid';

export type ServiceNextActionType = 'none' | 'pay';

export type ServiceBookingPaymentEvidence = {
  required: boolean;
  status: ServicePaymentStatus;
  amount_due: number;
  currency: string | null;
};

export type ServiceBookingNextAction = {
  type: ServiceNextActionType;
  expires_at: string | null;
};

export type ServiceBookingLifecycleEvidence = {
  lifecycle_status: ServiceLifecycleStatus;
  payment: ServiceBookingPaymentEvidence;
  next_action: ServiceBookingNextAction;
};

const ACTIVE_SLOT_BLOCKING_STATUSES = ['pending', 'confirmed', 'upcoming'] as const;

export const DEFAULT_HOLD_MINUTES = 15;

function extractNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  return null;
}

export function readServiceDuration(config: Record<string, unknown>, unconfiguredFallback?: number): number | null {
  const configured = config.durationMinutes ?? config.duration_minutes ?? config.duration ?? config.defaultDuration;
  const duration = configured == null ? unconfiguredFallback : extractNumber(configured);
  return duration != null && Number.isFinite(duration) && duration > 0 ? duration : null;
}

function roundCurrency(value: number) {
  return Number(value.toFixed(2));
}

/**
 * Catalogue reservation fee / deposit (existing fields only).
 */
export function extractServiceReservationFee(serviceConfig: Record<string, unknown>): number {
  const raw = extractNumber(
    serviceConfig.reservationFee
    ?? serviceConfig.reservation_fee
    ?? serviceConfig.deposit
    ?? 0,
  ) ?? 0;
  return roundCurrency(Math.max(0, raw));
}

export function isServicePaymentRequiredBeforeConfirmation(reservationFee: number): boolean {
  return reservationFee > 0;
}

export function extractCatalogCurrency(serviceConfig: Record<string, unknown>): string | null {
  const candidateKeys = ['currency', 'currencyCode', 'currency_code', 'priceCurrency'];
  for (const key of candidateKeys) {
    const value = serviceConfig[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim().toUpperCase();
    }
  }
  return null;
}

export function readApprovedServiceCurrency(meta: Record<string, unknown>): string | null {
  const currency = meta.approved_service_currency;
  return typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? currency : null;
}

export function isServiceCheckoutCurrency(currency: string): boolean {
  const code = currency.toUpperCase();
  return Intl.supportedValuesOf('currency').includes(code)
    && new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits === 2;
}

export function defaultCurrencyForCountry(country: string | null | undefined) {
  switch (country?.toUpperCase()) {
    case 'US': return 'USD';
    case 'NG': return 'NGN';
    case 'EU': return 'EUR';
    default: return 'GBP';
  }
}

export function resolveUnpaidServiceCurrency(
  meta: Record<string, unknown>,
  config: Record<string, unknown> | null,
  country: string | null,
): string {
  return readApprovedServiceCurrency(meta) ?? extractCatalogCurrency(config ?? {}) ?? defaultCurrencyForCountry(country);
}

/** Per-service catalogue amounts, before any extras or exact booking quote. */
export function serviceAppointmentTerms(config: Record<string, unknown>, country: string | null) {
  const price = extractNumber(config.price);
  const fee = extractNumber(config.reservationFee ?? config.reservation_fee ?? config.deposit ?? 0);
  if (price === null || !Number.isFinite(price) || price < 0
    || fee === null || !Number.isFinite(fee) || fee < 0 || fee > price) {
    return undefined;
  }
  const currency = resolveUnpaidServiceCurrency({}, config, country);
  const reservationFee = extractServiceReservationFee(config);
  if (!Intl.supportedValuesOf('currency').includes(currency)
    || (isServicePaymentRequiredBeforeConfirmation(reservationFee) && !isServiceCheckoutCurrency(currency))) {
    return undefined;
  }
  return { price: roundCurrency(price), currency, reservationFee };
}

export function resolveServicePaymentCurrency(
  meta: Record<string, unknown>,
  creditedCurrencies: Array<string | null>,
  paidAmount: string,
  config: Record<string, unknown> | null,
  country: string | null,
  allowProspectiveFallback = true,
): string | null {
  const issuance = meta.checkout_issuance;
  const stored = issuance && typeof issuance === 'object' && 'version' in issuance && issuance.version === 1
    && 'currency' in issuance && typeof issuance.currency === 'string' && /^[a-z]{3}$/i.test(issuance.currency)
    ? issuance.currency.toUpperCase()
    : null;
  const currencies = new Set(creditedCurrencies.map(code => code?.toUpperCase() ?? null));
  if (stored) {
    currencies.add(stored);
  }
  if (currencies.size > 1) {
    return null;
  }
  if (currencies.size === 1) {
    return currencies.values().next().value ?? null;
  }
  if (Number(paidAmount) !== 0 || meta.payment_reference != null || Object.hasOwn(meta, 'checkout_issuance_started')) {
    return null;
  }
  return allowProspectiveFallback ? resolveUnpaidServiceCurrency(meta, config, country) : readApprovedServiceCurrency(meta);
}

export function checkoutBlocksManualPayment(meta: Record<string, unknown> | null, paidAmount: string) {
  if (!meta || (!Object.hasOwn(meta, 'checkout_issuance_started') && meta.payment_reference == null)) {
    return false;
  }
  const last = meta.last_payment_event;
  const reference = meta.payment_reference;
  return !(Number(paidAmount) > 0 && last && typeof last === 'object' && reference && typeof reference === 'object'
    && 'status' in last && last.status === 'succeeded' && 'intent_id' in last && typeof last.intent_id === 'string'
    && 'checkout_session_id' in last && 'checkout_session_id' in reference
    && typeof reference.checkout_session_id === 'string' && last.checkout_session_id === reference.checkout_session_id
    && 'stripe_account' in last && 'stripe_account' in reference && last.stripe_account === reference.stripe_account);
}

export function linkedServiceSettlementCurrency(meta: Record<string, unknown>, paidAmount: string) {
  const settled = meta.last_payment_event;
  const reference = meta.payment_reference;
  if (settled && typeof settled === 'object' && reference && typeof reference === 'object'
    && 'intent_id' in settled && typeof settled.intent_id === 'string' && settled.intent_id.trim()
    && 'checkout_session_id' in reference && typeof reference.checkout_session_id === 'string' && reference.checkout_session_id.trim()
    && 'stripe_account' in reference && typeof reference.stripe_account === 'string' && reference.stripe_account.trim()
    && !checkoutBlocksManualPayment(meta, paidAmount)) {
    return 'currency' in settled && typeof settled.currency === 'string' ? settled.currency : null;
  }
  return undefined;
}

export function serviceDisplayCurrency(meta: Record<string, unknown>, credits: Array<string | null>, paidAmount: string) {
  const settlement = linkedServiceSettlementCurrency(meta, paidAmount);
  const currencies = settlement === undefined ? credits : [...credits, settlement];
  const currency = resolveServicePaymentCurrency(meta, currencies, paidAmount, null, null, false);
  return currency && isServiceCheckoutCurrency(currency) ? currency : null;
}

export function parseServiceHoldExpiresAt(meta: Record<string, unknown>): Date | null {
  const raw = meta?.hold_expires_at;
  if (typeof raw === 'string') {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return null;
}

export function readStoredConfirmationReservationFee(meta: Record<string, unknown>): number | null {
  const stored = extractNumber(meta.confirmation_reservation_fee);
  if (stored !== null && stored >= 0) {
    return roundCurrency(stored);
  }
  return null;
}

export function readPaymentRequiredBeforeConfirmation(meta: Record<string, unknown>): boolean {
  if (meta.payment_required_before_confirmation === true) {
    return true;
  }
  if (meta.payment_required_before_confirmation === false) {
    return false;
  }
  const fee = readStoredConfirmationReservationFee(meta);
  return fee !== null && fee > 0;
}

/**
 * Pending service hold expired — used for availability and payment intent gates.
 */
export function isServicePendingHoldExpired(
  status: string,
  holdExpiresAt: Date | null,
  createdAt?: Date | null,
  defaultHoldMinutes = DEFAULT_HOLD_MINUTES,
): boolean {
  if (status !== 'pending') {
    return false;
  }
  if (holdExpiresAt) {
    return Date.now() > holdExpiresAt.getTime();
  }
  if (createdAt) {
    const fallbackExpiry = createdAt.getTime() + defaultHoldMinutes * 60 * 1000;
    return Date.now() > fallbackExpiry;
  }
  return false;
}

/**
 * Whether an existing service booking row should block slot availability.
 */
export function serviceBookingBlocksAvailability(
  status: string,
  holdExpiresAt: Date | null,
  createdAt?: Date | null,
): boolean {
  if (!ACTIVE_SLOT_BLOCKING_STATUSES.includes(status as typeof ACTIVE_SLOT_BLOCKING_STATUSES[number])) {
    return false;
  }
  if (status === 'pending') {
    return !isServicePendingHoldExpired(status, holdExpiresAt, createdAt);
  }
  return true;
}

export function deriveServiceLifecycleStatus(
  status: string,
  paymentRequiredBeforeConfirmation: boolean,
  holdExpiresAt: Date | null,
  createdAt?: Date | null,
): ServiceLifecycleStatus {
  if (status === 'expired') {
    return 'expired';
  }
  if (status === 'confirmed' || status === 'upcoming' || status === 'completed') {
    return 'confirmed';
  }
  if (status === 'pending' && paymentRequiredBeforeConfirmation) {
    if (isServicePendingHoldExpired(status, holdExpiresAt, createdAt)) {
      return 'expired';
    }
    return 'reserved_pending_payment';
  }
  if (status === 'pending') {
    return 'confirmed';
  }
  return 'confirmed';
}

export function deriveServicePaymentStatus(
  status: string,
  paymentRequiredBeforeConfirmation: boolean,
): ServicePaymentStatus {
  if (!paymentRequiredBeforeConfirmation) {
    return 'not_required';
  }
  if (status === 'confirmed' || status === 'completed' || status === 'upcoming') {
    return 'paid';
  }
  return 'pending';
}

export function deriveServicePaymentAmountDue(
  paymentRequiredBeforeConfirmation: boolean,
  confirmationReservationFee: number,
  lifecycleStatus: ServiceLifecycleStatus,
): number {
  if (!paymentRequiredBeforeConfirmation) {
    return 0;
  }
  if (lifecycleStatus === 'expired') {
    return 0;
  }
  if (lifecycleStatus === 'confirmed') {
    return 0;
  }
  return roundCurrency(confirmationReservationFee);
}

export function deriveServiceNextAction(
  lifecycleStatus: ServiceLifecycleStatus,
  holdExpiresAt: Date | null,
): ServiceBookingNextAction {
  if (lifecycleStatus === 'reserved_pending_payment' && holdExpiresAt) {
    return {
      type: 'pay',
      expires_at: holdExpiresAt.toISOString(),
    };
  }
  return {
    type: 'none',
    expires_at: null,
  };
}

export function buildServiceBookingLifecycleEvidence(params: {
  status: string;
  meta: Record<string, unknown>;
  holdExpiresAt: Date | null;
  createdAt?: Date | null;
  confirmationReservationFee: number;
  paymentRequiredBeforeConfirmation: boolean;
  currency: string | null;
}): ServiceBookingLifecycleEvidence {
  const lifecycleStatus = deriveServiceLifecycleStatus(
    params.status,
    params.paymentRequiredBeforeConfirmation,
    params.holdExpiresAt,
    params.createdAt,
  );
  const paymentStatus = deriveServicePaymentStatus(
    params.status,
    params.paymentRequiredBeforeConfirmation,
  );
  const amountDue = deriveServicePaymentAmountDue(
    params.paymentRequiredBeforeConfirmation,
    params.confirmationReservationFee,
    lifecycleStatus,
  );

  return {
    lifecycle_status: lifecycleStatus,
    payment: {
      required: params.paymentRequiredBeforeConfirmation,
      status: paymentStatus,
      amount_due: amountDue,
      currency: params.currency,
    },
    next_action: deriveServiceNextAction(lifecycleStatus, params.holdExpiresAt),
  };
}

export type CreateServiceBookingResponseBooking = {
  id: number;
  booking_code: string;
  status: string;
  total_amount: number;
  hold_expires_at: string | null;
  starts_at: string;
  ends_at: string;
  reservation_fee: number;
  type: 'service';
  lifecycle_status: ServiceLifecycleStatus;
  payment: ServiceBookingPaymentEvidence;
  next_action: ServiceBookingNextAction;
};

export function buildCreateServiceBookingResponse(params: {
  id: number;
  bookingCode: string;
  status: string;
  totalAmount: number;
  holdExpiresAt: Date | null;
  startsAt: string;
  endsAt: string;
  reservationFee: number;
  paymentRequiredBeforeConfirmation: boolean;
  currency: string | null;
  createdAt?: Date | null;
}): { booking: CreateServiceBookingResponseBooking } {
  const lifecycle = buildServiceBookingLifecycleEvidence({
    status: params.status,
    meta: {
      confirmation_reservation_fee: params.reservationFee,
      payment_required_before_confirmation: params.paymentRequiredBeforeConfirmation,
      ...(params.holdExpiresAt ? { hold_expires_at: params.holdExpiresAt.toISOString() } : {}),
    },
    holdExpiresAt: params.holdExpiresAt,
    createdAt: params.createdAt,
    confirmationReservationFee: params.reservationFee,
    paymentRequiredBeforeConfirmation: params.paymentRequiredBeforeConfirmation,
    currency: params.currency,
  });

  return {
    booking: {
      id: params.id,
      booking_code: params.bookingCode,
      status: params.status,
      total_amount: params.totalAmount,
      hold_expires_at: params.holdExpiresAt?.toISOString() ?? null,
      starts_at: params.startsAt,
      ends_at: params.endsAt,
      reservation_fee: params.reservationFee,
      type: 'service',
      lifecycle_status: lifecycle.lifecycle_status,
      payment: lifecycle.payment,
      next_action: lifecycle.next_action,
    },
  };
}

/**
 * Authoritative charge amount for service booking payment intents (reservation fee).
 */
export function resolveServiceConfirmationPaymentAmount(
  meta: Record<string, unknown>,
  serviceConfig: Record<string, unknown>,
): number {
  const fromMeta = readStoredConfirmationReservationFee(meta);
  if (fromMeta !== null && fromMeta > 0) {
    return fromMeta;
  }
  return extractServiceReservationFee(serviceConfig);
}
