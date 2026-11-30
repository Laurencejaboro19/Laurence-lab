/**
 * A delivery partner that lives in memory: for tests and for trying the whole
 * flow locally without an account anywhere. Prices by straight-line distance
 * from the kitchen, hands out tracking links, can be told to fail bookings,
 * and accepts webhooks authenticated with a shared secret header.
 */
import { kobo, type Kobo } from '../../core/domain/money.js';
import type { GeoPoint } from '../../core/channel/types.js';
import type {
  DeliveryProvider,
  DeliveryQuote,
  DeliveryStatus,
  DeliveryUpdate,
} from '../../core/ports/index.js';

import { distanceKm, secretMatches } from './shared.js';

const STATUSES: readonly DeliveryStatus[] = [
  'requested',
  'no_rider',
  'assigned',
  'picked_up',
  'in_transit',
  'delivered',
  'failed',
  'cancelled',
];

export const MOCK_DELIVERY_SECRET_HEADER = 'x-mock-delivery-secret';

export class MockDeliveryProvider implements DeliveryProvider {
  readonly name = 'mock';
  readonly quotesLive = true;
  /** Every booking made, newest last. */
  readonly created: { externalId: string; orderRef: string; customerPhone: string }[] = [];
  readonly cancelled: string[] = [];
  /** The next N createTask calls throw (partner down). */
  failNextCreates = 0;
  failQuotes = false;
  failCancel = false;
  private readonly statuses = new Map<string, Omit<DeliveryUpdate, 'externalId' | 'eventId'>>();
  private seq = 0;

  constructor(
    private readonly kitchen: GeoPoint,
    private readonly webhookSecret = 'mock-delivery-secret',
  ) {}

  /** ₦500 base + ₦150 per km, rounded up to ₦50. Typed addresses with no pin get the base + 3 km. */
  feeFor(dropoff: GeoPoint | null): Kobo {
    const km = dropoff ? distanceKm(this.kitchen, dropoff) : 3;
    return kobo(Math.ceil((500 + 150 * km) / 50) * 50 * 100);
  }

  quote(input: { dropoff: GeoPoint | null }): Promise<DeliveryQuote> {
    if (this.failQuotes) return Promise.reject(new Error('mock delivery partner: quotes down'));
    const km = input.dropoff ? distanceKm(this.kitchen, input.dropoff) : 3;
    return Promise.resolve({
      feeKobo: this.feeFor(input.dropoff),
      etaMinutes: Math.round(10 + km * 4),
    });
  }

  createTask(input: {
    orderRef: string;
    customerPhone: string;
    dropoff: GeoPoint | null;
  }): Promise<{
    externalId: string;
    status: 'requested';
    trackingUrl: string;
    chargedKobo: Kobo;
  }> {
    if (this.failNextCreates > 0) {
      this.failNextCreates--;
      return Promise.reject(new Error('mock delivery partner: booking failed'));
    }
    const externalId = `mock-${String(++this.seq)}`;
    const trackingUrl = `https://track.delivery.mock/${externalId}`;
    this.created.push({
      externalId,
      orderRef: input.orderRef,
      customerPhone: input.customerPhone,
    });
    this.statuses.set(externalId, { status: 'requested', trackingUrl });
    return Promise.resolve({
      externalId,
      status: 'requested',
      trackingUrl,
      chargedKobo: this.feeFor(input.dropoff),
    });
  }

  cancelTask(externalId: string): Promise<void> {
    if (this.failCancel) return Promise.reject(new Error('mock delivery partner: cancel failed'));
    this.cancelled.push(externalId);
    this.statuses.set(externalId, { status: 'cancelled' });
    return Promise.resolve();
  }

  getStatus(externalId: string): Promise<Omit<DeliveryUpdate, 'externalId' | 'eventId'>> {
    const status = this.statuses.get(externalId);
    return status
      ? Promise.resolve(status)
      : Promise.reject(new Error(`mock delivery partner: unknown delivery ${externalId}`));
  }

  /** Test hook: what getStatus will answer from now on. */
  setStatus(externalId: string, update: Omit<DeliveryUpdate, 'externalId' | 'eventId'>): void {
    this.statuses.set(externalId, { ...this.statuses.get(externalId), ...update });
  }

  verifyWebhook(input: { headers: Record<string, string | undefined> }): boolean {
    return secretMatches(input.headers[MOCK_DELIVERY_SECRET_HEADER], this.webhookSecret);
  }

  parseWebhook(payload: unknown): DeliveryUpdate | null {
    const p = (payload ?? {}) as Record<string, unknown>;
    const externalId = p['delivery_id'];
    const status = p['status'];
    if (typeof externalId !== 'string' || typeof status !== 'string') return null;
    if (!STATUSES.includes(status as DeliveryStatus)) return null;
    const text = (k: string): string | undefined => (typeof p[k] === 'string' ? p[k] : undefined);
    const riderName = text('rider_name');
    const riderPhone = text('rider_phone');
    const eventId = text('event_id');
    const detail = text('detail');
    return {
      externalId,
      status: status as DeliveryStatus,
      ...(eventId ? { eventId } : {}),
      ...(riderName ? { riderName } : {}),
      ...(riderPhone ? { riderPhone } : {}),
      ...(detail ? { detail } : {}),
    };
  }
}
