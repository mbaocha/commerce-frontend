const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env.local') });

// @ts-nocheck
const request = require('supertest');
const { v4: uuidv4 } = require('uuid');
const { addMinutes, subMinutes } = require('date-fns');
const { Client } = require('pg');

process.on('unhandledRejection', (error) => {
  console.error('Unhandled promise rejection in test suite:', error);
});


/**
 * Integration tests targeting internal REST API workflows.
 * Executes realistic cross-endpoint journeys to verify business rules.
 */

const BASE_URL = process.env.INTERNAL_API_BASE_URL ?? 'http://localhost:3000';
const ORG_ID = 1;
const TEST_CHANNEL = 'integration-tests';

jest.setTimeout(120_000);

/**
 * @typedef {Object} LodgingAvailability
 * @property {string} inventoryId
 * @property {string} roomTypeId
 * @property {number} minNights
 * @property {number} maxOccupancy
 * @property {number} price
 */

/**
 * @typedef {Object} BookingResponse
 * @property {string} bookingCode
 * @property {string} status
 * @property {number} total
 * @property {string} holdExpiresAt
 */

/**
 * Utility: create a PG client for manipulating fixtures when necessary.
 */
const getPgClient = () => {
  const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://testuser:password123@localhost:5432/dcart';
  if (!DATABASE_URL) {
    throw new Error('DATABASE_URL env var required for integration tests');
  }
  return new Client({
    connectionString: DATABASE_URL,
  });
};

const ROOM_TYPE_NAME = 'Integration Extended Stay';
const FALLBACK_ROOM_NAME = 'Delux';
const SERVICE_NAME = 'Integration Spa Treatment';
const EXTRA_NAME = 'Integration Breakfast';

const getCatalogItemId = async (name, type) => {
  const client = getPgClient();
  await client.connect();
  try {
    const result = await client.query(
      'SELECT id FROM catalog_items WHERE organization_id = $1 AND type = $2 AND name = $3 LIMIT 1;',
      [ORG_ID, type, name],
    );
    return result.rows?.[0]?.id ?? null;
  } finally {
    await client.end();
  }
};

/**
 * @param {object} overrides
 */
const createCustomer = async (overrides = {}) => {
  const baseEmail = `${uuidv4()}@example.test`;
  const payload = {
    organization_id: ORG_ID,
    name: 'Testy McTestface',
    email: baseEmail,
    phone: '+15555551234',
    ...overrides,
  };

  const response = await request(BASE_URL)
    .post('/api/internal/customers')
    .send(payload)
    .set('Content-Type', 'application/json');

  if (![200, 201].includes(response.status)) {
    console.error('Customer creation failed', {
      status: response.status,
      body: JSON.stringify(response.body, null, 2),
      payload,
    });
  }

  expect([200, 201]).toContain(response.status);
  const customerRecord = response.body?.data?.customer ?? response.body?.customer ?? response.body;
  const customerId = customerRecord?.id;

  expect(customerRecord).toEqual(
    expect.objectContaining({
      id: expect.any(Number),
      organizationId: ORG_ID,
      email: (payload.email ?? '').toLowerCase(),
    }),
  );

  return { payload, response, customerId, customerRecord };
};

/**
 * @param {string} startDate
 * @param {string} endDate
 * @returns {Promise<LodgingAvailability[]>}
 */
const loadLodgingAvailability = async (startDate, endDate) => {
  console.log('Fetching lodging availability', { startDate, endDate });
  const response = await request(BASE_URL)
    .get('/api/internal/availability/lodging')
    .query({
      organizationId: ORG_ID,
      organization_id: ORG_ID,
      startDate,
      endDate,
      check_in: startDate,
      check_out: endDate,
      channel: TEST_CHANNEL,
    });

  if (response.status !== 200) {
    console.error('Lodging availability request failed', {
      status: response.status,
      body: JSON.stringify(response.body, null, 2),
    });
  }

  expect(response.status).toBe(200);
  const body = response.body ?? {};
  const rooms =
    body.rooms ??
    body.data?.rooms ??
    body.data?.availability?.rooms ??
    body.data?.inventory ??
    [];
  expect(Array.isArray(rooms)).toBe(true);
  if (rooms.length === 0) {
    console.warn('No lodging inventory returned', JSON.stringify(body, null, 2));
  } else {
    console.log('Sample lodging inventory entry', JSON.stringify(rooms[0], null, 2));
  }

  return rooms;
};

/**
 * @param {{
 *  customerId: string;
 *  inventoryId: string;
 *  startDate: string;
 *  endDate: string;
 *  services?: Array<{ serviceId: string, quantity: number }>;
 * }} params
 */
const createBooking = async ({
  customerId,
  itemId,
  checkIn,
  checkOut,
  guests = 1,
  extras = [],
}) => {
  console.log('Creating booking payload', {
    customerId,
    itemId,
    checkIn,
    checkOut,
    extras,
  });
  const payload = {
    organization_id: ORG_ID,
    customer_id: Number(customerId),
    booking_type: 'lodging',
    item_id: Number(itemId),
    check_in: checkIn,
    check_out: checkOut,
    guests,
    extras: extras.map((extra) => ({
      id: Number(extra.id),
      quantity: extra.quantity ?? 1,
    })),
  };

  const response = await request(BASE_URL)
    .post('/api/internal/bookings')
    .send(payload)
    .set('Content-Type', 'application/json');

  if (![201, 409].includes(response.status)) {
    console.error('Booking creation failed', {
      status: response.status,
      body: JSON.stringify(response.body, null, 2),
      payload,
    });
  }

  expect([201, 409]).toContain(response.status);

  const booking = response.body?.data?.booking ?? response.body.booking ?? null;

  if (response.status === 201) {
    expect(booking).toEqual(
      expect.objectContaining({
        booking_code: expect.any(String),
        status: expect.any(String),
        hold_expires_at: expect.any(String),
      }),
    );
  }

  return { payload, response, booking };
};

/**
 * @param {string} bookingCode
 * @returns {Promise<BookingResponse>}
 */
const fetchBooking = async (bookingCode) => {
  console.log('Fetching booking', bookingCode);
  const response = await request(BASE_URL)
    .get(`/api/internal/bookings/${bookingCode}`)
    .query({ organization_id: ORG_ID });

  expect(response.status).toBe(200);
  return response.body?.data?.booking ?? response.body.booking ?? response.body;
};

/**
 * @param {string} bookingCode
 * @param {number} amount
 * @param {string} currency
 */
const createPaymentIntent = async (bookingId, amount, currency = 'usd') => {
  console.log('Creating payment intent', { bookingId, amount, currency });
  const payload = {
    booking_id: Number(bookingId),
    payment: {
      amount,
      currency,
      method: 'stripe',
    },
  };

  const response = await request(BASE_URL)
    .post('/api/internal/bookings/intent')
    .send(payload)
    .set('Content-Type', 'application/json');

  return { payload, response };
};

/**
 * @param {{
 *  eventId: string;
 *  type: string;
 *  bookingCode: string;
 *  amount: number;
 *  status?: string;
 * }} params
 */
const buildStripeWebhookPayload = ({
  eventId,
  type,
  bookingId,
  bookingCode,
  bookingType,
  paymentIntentId,
  chargeId,
  amountMinor,
  currency,
  status,
}) => ({
  id: eventId,
  type,
  data: {
    object: {
      id: paymentIntentId,
      status,
      amount_received: amountMinor,
      currency,
      metadata: {
        booking_id: String(bookingId),
        booking_code: bookingCode,
        booking_type: bookingType,
      },
      charges: {
        data: [
          {
            id: chargeId,
            receipt_url: 'https://example.org/receipt',
          },
        ],
      },
    },
  },
});

const postStripeWebhook = async (payload, signature) =>
  request(BASE_URL)
    .post('/api/internal/payments/webhook')
    .set('Stripe-Signature', signature)
    .send(payload);

const fireStripeWebhook = async ({
  eventId,
  type,
  bookingId,
  bookingCode,
  bookingType,
  paymentIntentId,
  chargeId,
  amountMinor,
  currency,
  status = 'succeeded',
}) => {
  console.log('Firing webhook', { eventId, type, bookingId, bookingCode, bookingType });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error('STRIPE_WEBHOOK_SECRET must be set for webhook tests');
  }

  const payload = buildStripeWebhookPayload({
    eventId,
    type,
    bookingId,
    bookingCode,
    bookingType,
    paymentIntentId,
    chargeId,
    amountMinor,
    currency,
    status,
  });

  const stripeLib = require('stripe');
  const header = stripeLib.webhooks.generateTestHeaderString({
    payload: JSON.stringify(payload),
    secret,
  });

  const response = await postStripeWebhook(payload, header);

  return { payload, response, signature: header };
};

const fireInvalidStripeWebhook = async (params, signature = 't=1,v1=deadbeef') => {
  const payload = buildStripeWebhookPayload({
    ...params,
    status: params.status ?? 'requires_payment_method',
  });
  const response = await postStripeWebhook(payload, signature);
  return { payload, response, signature };
};

/**
 * @param {string} bookingCode
 */
const expireBookingHold = async (bookingCode) => {
  console.log('Expiring booking hold', bookingCode);
  const client = getPgClient();
  await client.connect();
  await client.query(
    `
      UPDATE room_reservations
      SET hold_expires_at = $1, updated_at = NOW() - INTERVAL '16 minutes'
      WHERE booking_code = $2
    `,
    [subMinutes(new Date(), 1), bookingCode],
  );
  await client.end();
};

const buildStayRange = (nights = 2, offsetMinutes = 60 * 24) => {
  const checkIn = addMinutes(new Date(), offsetMinutes);
  const checkOut = addMinutes(checkIn, 60 * 24 * nights);
  const checkInIso = checkIn.toISOString();
  const checkOutIso = checkOut.toISOString();
  return {
    checkInIso,
    checkOutIso,
    checkInDate: checkInIso.slice(0, 10),
    checkOutDate: checkOutIso.slice(0, 10),
  };
};

const resolveInventoryId = (room) =>
  room?.inventoryId ??
  room?.id ??
  room?.roomTypeId ??
  room?.room_type_id ??
  room?.inventory_id ??
  null;

const selectRoomFromAvailability = (rooms) => {
  const preferred = rooms.find((room) => resolveInventoryId(room) === primaryRoomTypeId);
  const fallback = rooms.find((room) => resolveInventoryId(room) === fallbackRoomTypeId);
  const chosen = preferred ?? fallback ?? rooms[0];
  if (!chosen) {
    return null;
  }
  const itemId = resolveInventoryId(chosen);
  if (!itemId) {
    return null;
  }
  const maxGuests =
    chosen?.max_occupancy ??
    chosen?.config?.maxGuests ??
    chosen?.maxGuests ??
    1;
  const guestCount = Math.max(1, Math.min(2, maxGuests || 1));
  return { itemId, guestCount };
};

let primaryRoomTypeId = null;
let fallbackRoomTypeId = null;
let serviceCatalogId = null;
let extraCatalogId = null;

const ensureCatalogData = async () => {
  const client = getPgClient();
  await client.connect();
  try {
    const ensureItem = async (type, name, config) => {
      const existing = await client.query(
        `SELECT id FROM catalog_items WHERE organization_id = $1 AND type = $2 AND name = $3 LIMIT 1`,
        [ORG_ID, type, name],
      );
      if (existing.rowCount === 0) {
        await client.query(
          `INSERT INTO catalog_items (organization_id, type, name, config, is_active)
           VALUES ($1, $2, $3, $4::jsonb, true)`,
          [ORG_ID, type, name, JSON.stringify(config)],
        );
      }
    };

    await ensureItem('room_type', ROOM_TYPE_NAME, {
      pricePerNight: 150,
      minStayNights: 1,
      maxGuests: 2,
      currency: 'USD',
      inventoryCount: 5,
      images: [],
    });

    await ensureItem('room_type', FALLBACK_ROOM_NAME, {
      pricePerNight: 120,
      minStayNights: 1,
      maxGuests: 1,
      currency: 'USD',
      inventoryCount: 3,
      images: [],
    });

    await ensureItem('service', SERVICE_NAME, {
      durationMinutes: 60,
      price: 80,
      currency: 'USD',
    });

    await ensureItem('extra', EXTRA_NAME, {
      price: 15,
      appliesToAll: true,
    });
  } finally {
    await client.end();
  }
};

const clearRoomReservations = async () => {
  const client = getPgClient();
  await client.connect();
  try {
    await client.query(`DELETE FROM room_reservations WHERE organization_id = $1`, [ORG_ID]);
  } finally {
    await client.end();
  }
};

const runScenario = async (label, fn) => {
  try {
    console.log(`Starting scenario: ${label}`);
    await fn();
    console.log(`Completed scenario: ${label}`);
  } catch (error) {
    console.error(`Scenario ${label} failed`, error);
    if (error && error.errors) {
      console.error('AggregateError details:', error.errors);
    }
    throw error;
  }
};

describe('Internal API integration workflows', () => {
  beforeAll(async () => {
    await ensureCatalogData();
    primaryRoomTypeId = await getCatalogItemId(ROOM_TYPE_NAME, 'room_type');
    fallbackRoomTypeId = await getCatalogItemId(FALLBACK_ROOM_NAME, 'room_type');
    serviceCatalogId = await getCatalogItemId(SERVICE_NAME, 'service');
    extraCatalogId = await getCatalogItemId(EXTRA_NAME, 'extra');
    if (!primaryRoomTypeId && !fallbackRoomTypeId) {
      throw new Error('Required room types were not seeded correctly');
    }
    if (!primaryRoomTypeId) {
      primaryRoomTypeId = fallbackRoomTypeId;
    }
    if (!fallbackRoomTypeId) {
      fallbackRoomTypeId = primaryRoomTypeId;
    }
  });

  beforeEach(async () => {
    await clearRoomReservations();
  });

  it('Happy path: lodging booking through payment confirmation', async () => {
    await runScenario('happy path', async () => {
      // Validate organization details before booking flow
    const orgDetails = await request(BASE_URL).get(
      `/api/internal/organizations/${ORG_ID}/details`,
    );
    expect(orgDetails.status).toBe(200);
    expect(orgDetails.body).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          organization: expect.objectContaining({
            id: ORG_ID,
            businessName: expect.any(String),
          }),
        }),
      }),
    );

    const { customerId } = await createCustomer();

    const { checkInIso, checkOutIso } = buildStayRange(2);
    const lodgingInventory = await loadLodgingAvailability(checkInIso, checkOutIso);
    expect(lodgingInventory.length).toBeGreaterThan(0);

    const selection = selectRoomFromAvailability(lodgingInventory);
    if (!selection) {
      throw new Error('No suitable room type available for booking');
    }

    const { response: bookingResponse, booking } = await createBooking({
      customerId,
      itemId: selection.itemId,
      checkIn: checkInIso,
      checkOut: checkOutIso,
      guests: selection.guestCount,
    });

    expect(bookingResponse.status).toBe(201);
    expect(booking).toEqual(
      expect.objectContaining({
        booking_code: expect.any(String),
        status: 'pending',
        hold_expires_at: expect.any(String),
        total_amount: expect.any(Number),
        id: expect.any(Number),
      }),
    );

    const bookingCode = booking.booking_code;
    const bookingId = booking.id;
    const totalAmount = Number(booking.total_amount);

    const { response: intentResponse } = await createPaymentIntent(
      bookingId,
      totalAmount,
    );
    expect(intentResponse.status).toBe(200);
    expect(intentResponse.body).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          payment_url: expect.any(String),
        }),
      }),
    );

    const paymentIntentId = `pi_${uuidv4().replace(/-/g, '').slice(0, 24)}`;
    const chargeId = `ch_${uuidv4().replace(/-/g, '').slice(0, 24)}`;
    const amountMinor = Math.round(totalAmount * 100);

    const { response: webhookResponse } = await fireStripeWebhook({
      eventId: `evt_${uuidv4()}`,
      type: 'payment_intent.succeeded',
      bookingId,
      bookingCode,
      bookingType: 'lodging',
      paymentIntentId,
      chargeId,
      amountMinor,
      currency: 'usd',
    });

    expect(webhookResponse.status).toBe(200);
    expect(webhookResponse.body).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({ received: true }),
      }),
    );

    const bookingAfterPayment = await fetchBooking(bookingCode);
    expect(bookingAfterPayment).toEqual(
      expect.objectContaining({
        booking_type: 'room',
        booking_code: bookingCode,
        status: 'confirmed',
      }),
    );
  });
  });

  it('Booking creation fails when earliest booking window is violated (422)', async () => {
    await runScenario('booking earliest rule validation', async () => {
      const { customerId } = await createCustomer();

      const checkIn = addMinutes(new Date(), 60).toISOString();
      const checkOut = addMinutes(new Date(), 60 * 24).toISOString();
      const itemId = primaryRoomTypeId ?? fallbackRoomTypeId;
      if (!itemId) {
        throw new Error('No room type available to trigger earliest booking rule');
      }

      const payload = {
        organization_id: ORG_ID,
        customer_id: Number(customerId),
        booking_type: 'lodging',
        item_id: Number(itemId),
        check_in: checkIn,
        check_out: checkOut,
        guests: 1,
      };

      const response = await request(BASE_URL)
        .post('/api/internal/bookings')
        .send(payload)
        .set('Content-Type', 'application/json');

      expect(response.status).toBe(422);
      expect(response.body).toEqual(
        expect.objectContaining({
          success: false,
          message: expect.stringContaining('hours in advance'),
        }),
      );
    });
  });

  it('Payment intent is rejected when booking hold expired (409)', async () => {
    await runScenario('expired booking prevents payment intent', async () => {
      const { customerId } = await createCustomer();

      const { checkInIso, checkOutIso } = buildStayRange(2);
      const lodgingInventory = await loadLodgingAvailability(checkInIso, checkOutIso);
      expect(lodgingInventory.length).toBeGreaterThan(0);

      const selection = selectRoomFromAvailability(lodgingInventory);
      if (!selection) {
        throw new Error('Failed to select room for booking');
      }

      const { response: bookingResponse, booking } = await createBooking({
        customerId,
        itemId: selection.itemId,
        checkIn: checkInIso,
        checkOut: checkOutIso,
        guests: selection.guestCount,
        extras: selection.extras ?? [],
      });
      expect(bookingResponse.status).toBe(201);

      const bookingCode = booking.booking_code;
      const bookingId = booking.id;
      const totalAmount = Number(booking.total_amount);

      await expireBookingHold(bookingCode);

      const { response: intentResponse } = await createPaymentIntent(
        bookingId,
        totalAmount,
      );

      expect(intentResponse.status).toBe(409);
      expect(intentResponse.body).toEqual(
        expect.objectContaining({
          success: false,
          message: expect.stringContaining('Booking hold has expired'),
        }),
      );
    });
  });

  it('Duplicate Stripe webhook event is ignored gracefully (200)', async () => {
    await runScenario('duplicate webhook', async () => {
      const { customerId } = await createCustomer();

      const { checkInIso, checkOutIso } = buildStayRange(2);
      const lodgingInventory = await loadLodgingAvailability(checkInIso, checkOutIso);
      expect(lodgingInventory.length).toBeGreaterThan(0);

      const selection = selectRoomFromAvailability(lodgingInventory);
      if (!selection) {
        throw new Error('Failed to select room for booking');
      }

      const { response: bookingResponse, booking } = await createBooking({
        customerId,
        itemId: selection.itemId,
        checkIn: checkInIso,
        checkOut: checkOutIso,
        guests: selection.guestCount,
      });
      expect(bookingResponse.status).toBe(201);

      const bookingCode = booking.booking_code;
      const bookingId = booking.id;
      const totalAmount = Number(booking.total_amount);

      const { response: intentResponse } = await createPaymentIntent(
        bookingId,
        totalAmount,
      );
      expect(intentResponse.status).toBe(200);

      const eventId = `evt_${uuidv4()}`;
      const paymentIntentId = `pi_${uuidv4().replace(/-/g, '').slice(0, 24)}`;
      const chargeId = `ch_${uuidv4().replace(/-/g, '').slice(0, 24)}`;
      const amountMinor = Math.round(totalAmount * 100);

      const firstWebhook = await fireStripeWebhook({
        eventId,
        type: 'payment_intent.succeeded',
        bookingId,
        bookingCode,
        bookingType: 'lodging',
        paymentIntentId,
        chargeId,
        amountMinor,
        currency: 'usd',
      });
      expect(firstWebhook.response.status).toBe(200);

      const secondWebhook = await fireStripeWebhook({
        eventId,
        type: 'payment_intent.succeeded',
        bookingId,
        bookingCode,
        bookingType: 'lodging',
        paymentIntentId,
        chargeId,
        amountMinor,
        currency: 'usd',
      });
      expect(secondWebhook.response.status).toBe(200);
      expect(secondWebhook.response.body).toEqual(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            received: true,
            duplicate: expect.any(Boolean),
          }),
        }),
      );
    });
  });

  it('Stripe webhook with invalid signature is rejected (400/401)', async () => {
    await runScenario('invalid webhook signature', async () => {
      const { customerId } = await createCustomer();

      const { checkInIso, checkOutIso } = buildStayRange(2);
      const lodgingInventory = await loadLodgingAvailability(checkInIso, checkOutIso);
      expect(lodgingInventory.length).toBeGreaterThan(0);

      const selection = selectRoomFromAvailability(lodgingInventory);
      if (!selection) {
        throw new Error('Failed to select room for booking');
      }

      const { response: bookingResponse, booking } = await createBooking({
        customerId,
        itemId: selection.itemId,
        checkIn: checkInIso,
        checkOut: checkOutIso,
        guests: selection.guestCount,
      });
      expect(bookingResponse.status).toBe(201);

      const bookingCode = booking.booking_code;
      const bookingId = booking.id;
      const totalAmount = Number(booking.total_amount);

      const { response: intentResponse } = await createPaymentIntent(
        bookingId,
        totalAmount,
      );
      expect(intentResponse.status).toBe(200);

      const eventId = `evt_${uuidv4()}`;
      const paymentIntentId = `pi_${uuidv4().replace(/-/g, '').slice(0, 24)}`;
      const chargeId = `ch_${uuidv4().replace(/-/g, '').slice(0, 24)}`;
      const amountMinor = Math.round(totalAmount * 100);

      const invalidWebhook = await fireInvalidStripeWebhook({
        eventId,
        type: 'payment_intent.succeeded',
        bookingId,
        bookingCode,
        bookingType: 'lodging',
        paymentIntentId,
        chargeId,
        amountMinor,
        currency: 'usd',
      });

      expect([400, 401]).toContain(invalidWebhook.response.status);
      expect(invalidWebhook.response.body).toEqual(
        expect.objectContaining({
          success: false,
        }),
      );
      const bookingAfterInvalidWebhook = await fetchBooking(bookingCode);
      expect(bookingAfterInvalidWebhook).toEqual(
        expect.objectContaining({
          booking_code: bookingCode,
          status: 'pending',
        }),
      );
    });
  });

  it('Stripe payment failure webhook preserves booking hold and records failure state', async () => {
    await runScenario('payment failure webhook', async () => {
      const { customerId } = await createCustomer();

      const { checkInIso, checkOutIso } = buildStayRange(2);
      const lodgingInventory = await loadLodgingAvailability(checkInIso, checkOutIso);
      expect(lodgingInventory.length).toBeGreaterThan(0);

      const selection = selectRoomFromAvailability(lodgingInventory);
      if (!selection) {
        throw new Error('Failed to select room for booking');
      }

      const { response: bookingResponse, booking } = await createBooking({
        customerId,
        itemId: selection.itemId,
        checkIn: checkInIso,
        checkOut: checkOutIso,
        guests: selection.guestCount,
      });
      expect(bookingResponse.status).toBe(201);

      const bookingCode = booking.booking_code;
      const bookingId = booking.id;
      const totalAmount = Number(booking.total_amount);

      const { response: intentResponse } = await createPaymentIntent(
        bookingId,
        totalAmount,
      );
      expect(intentResponse.status).toBe(200);

      const eventId = `evt_${uuidv4()}`;
      const paymentIntentId = `pi_${uuidv4().replace(/-/g, '').slice(0, 24)}`;
      const chargeId = `ch_${uuidv4().replace(/-/g, '').slice(0, 24)}`;
      const amountMinor = Math.round(totalAmount * 100);

      const failureWebhook = await fireStripeWebhook({
        eventId,
        type: 'payment_intent.payment_failed',
        bookingId,
        bookingCode,
        bookingType: 'lodging',
        paymentIntentId,
        chargeId,
        amountMinor,
        currency: 'usd',
        status: 'requires_payment_method',
      });

      expect([200, 202]).toContain(failureWebhook.response.status);
      expect(failureWebhook.response.body).toEqual(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            received: true,
          }),
        }),
      );

      const bookingAfterFailure = await fetchBooking(bookingCode);
      expect(typeof bookingAfterFailure.status).toBe('string');
      expect(['pending', 'payment_failed', 'hold_expired']).toContain(
        bookingAfterFailure.status,
      );
    });
  });

  it('Customer upsert supports dedupe and listing within organization', async () => {
    await runScenario('customer upsert and list', async () => {
      const email = `${uuidv4()}@example.test`;

      const payload = {
        organization_id: ORG_ID,
        name: 'Jess Tester',
        email,
        phone: '+15553334444',
      };

      const firstCreate = await request(BASE_URL)
        .post('/api/internal/customers')
        .send(payload)
        .set('Content-Type', 'application/json');
      expect(firstCreate.status).toBe(201);
      const firstCustomer = firstCreate.body?.data?.customer ?? firstCreate.body.customer;
      expect(firstCustomer).toEqual(
        expect.objectContaining({
          id: expect.any(Number),
          email: email.toLowerCase(),
        }),
      );

      const secondCreate = await request(BASE_URL)
        .post('/api/internal/customers')
        .send({
          ...payload,
          name: 'Jessica Tester',
        })
        .set('Content-Type', 'application/json');
      expect([200, 201]).toContain(secondCreate.status);
      const secondCustomer = secondCreate.body?.data?.customer ?? secondCreate.body.customer;
      expect(secondCustomer).toEqual(
        expect.objectContaining({
          id: firstCustomer.id,
          email: email.toLowerCase(),
        }),
      );

      const lookup = await request(BASE_URL)
        .get(`/api/internal/organizations/${ORG_ID}/customers`)
        .query({ email });
      expect(lookup.status).toBe(200);
      const lookupCustomer = lookup.body?.data?.customer ?? lookup.body.customer;
      expect(lookupCustomer).toEqual(
        expect.objectContaining({
          id: firstCustomer.id,
          email: email.toLowerCase(),
        }),
      );
    });
  });

  it('Cancellation endpoint rejects invalid payload (400)', async () => {
    await runScenario('cancellation validation', async () => {
      const { customerId } = await createCustomer();

      const { checkInIso, checkOutIso } = buildStayRange(2);
      const lodgingInventory = await loadLodgingAvailability(checkInIso, checkOutIso);
      expect(lodgingInventory.length).toBeGreaterThan(0);

      const selection = selectRoomFromAvailability(lodgingInventory);
      if (!selection) {
        throw new Error('Failed to select room for booking');
      }

      const { response: bookingResponse, booking } = await createBooking({
        customerId,
        itemId: selection.itemId,
        checkIn: checkInIso,
        checkOut: checkOutIso,
        guests: selection.guestCount,
      });
      expect(bookingResponse.status).toBe(201);
      const bookingCode = booking.booking_code;

      const quoteResponse = await request(BASE_URL)
        .get(`/api/internal/bookings/${bookingCode}/cancellation-quote`)
        .query({ organization_id: ORG_ID });
      expect(quoteResponse.status).toBe(200);

      const cancelResponse = await request(BASE_URL)
        .post(`/api/internal/bookings/${bookingCode}/cancel`)
        .set('Content-Type', 'application/json')
        .send({
          // Missing organization_id and reason to trigger validation error
          refundMethod: 'original',
        });

      expect([400, 422]).toContain(cancelResponse.status);
      expect(cancelResponse.body).toEqual(
        expect.objectContaining({
          success: false,
          message: expect.stringContaining('organization_id'),
        }),
      );
    });
  });

  it('Cancellation endpoint processes valid request and updates booking state (200)', async () => {
    await runScenario('successful cancellation', async () => {
      const { customerId } = await createCustomer();

      const { checkInIso, checkOutIso } = buildStayRange(2);
      const lodgingInventory = await loadLodgingAvailability(checkInIso, checkOutIso);
      expect(lodgingInventory.length).toBeGreaterThan(0);

      const selection = selectRoomFromAvailability(lodgingInventory);
      if (!selection) {
        throw new Error('Failed to select room for booking');
      }

      const { response: bookingResponse, booking } = await createBooking({
        customerId,
        itemId: selection.itemId,
        checkIn: checkInIso,
        checkOut: checkOutIso,
        guests: selection.guestCount,
      });
      expect(bookingResponse.status).toBe(201);
      const bookingCode = booking.booking_code;

      const cancelResponse = await request(BASE_URL)
        .post(`/api/internal/bookings/${bookingCode}/cancel`)
        .set('Content-Type', 'application/json')
        .send({
          organization_id: ORG_ID,
          cancellation_type: 'user_initiated',
          reason: 'guest_request',
          refundMethod: 'original',
          notifyCustomer: false,
        });

      if (cancelResponse.status !== 200) {
        console.error(
          'Cancellation response (unexpected status)',
          cancelResponse.status,
          JSON.stringify(cancelResponse.body, null, 2),
        );
      }

      expect(cancelResponse.status).toBe(200);
      expect(cancelResponse.body).toEqual(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            cancellation: expect.objectContaining({
              booking_code: bookingCode,
              cancellation_type: 'user_initiated',
            }),
          }),
        }),
      );

      const cancelledBooking = cancelResponse.body.data.cancellation;
      expect(typeof cancelledBooking.cancelled_at).toBe('string');

      const bookingAfterCancellation = await fetchBooking(bookingCode);
      expect(typeof bookingAfterCancellation.status).toBe('string');
      expect(bookingAfterCancellation.status.toLowerCase()).toContain('cancel');
    });
  });

  it('Organization lookup returns validation error for invalid ID', async () => {
    await runScenario('organization invalid id lookup', async () => {
      const response = await request(BASE_URL).get(
        `/api/internal/organizations/-999/details`,
      );

      expect([404, 422]).toContain(response.status);
      if (response.status === 422) {
        expect(response.body).toEqual(
          expect.objectContaining({
            success: false,
            message: expect.stringContaining('organization_id must be a positive integer'),
          }),
        );
      }
    });
  });
});

