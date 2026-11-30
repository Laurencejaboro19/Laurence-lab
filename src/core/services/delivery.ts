/**
 * Delivery: quoting before payment, booking the partner after the kitchen says
 * READY, following the delivery to the door.
 *
 *   address chosen   refreshCartQuote()  partner fee stored on the cart → part of the total Paystack charges
 *   order READY      requestDelivery()   a delivery_tasks row first, then the partner call (never inside a tx)
 *   partner update   applyUpdate()       webhook or poll → READY → DISPATCHED → DELIVERED, customer told each step
 *
 * The rule that protects a paid order: a booking that fails leaves the order
 * exactly where it was (paid, READY) and the task row in place with a
 * next_attempt_at. retryDue() tries again with backoff, the kitchen is alerted
 * on the first failure and again when it needs a human, and the customer is
 * told once that there is a delay. Nothing is ever dropped or auto-cancelled.
 *
 * With the `manual` provider none of the network paths run: fees come from the
 * zone table and staff press Dispatched / Delivered in the admin bot.
 */
import type { Kobo } from '../domain/money.js';
import type {
  Actor,
  AuditRepository,
  CartRepository,
  Clock,
  CustomerRepository,
  DeliveryProvider,
  DeliveryRepository,
  DeliveryStatus,
  DeliveryTask,
  DeliveryUpdate,
  EventBus,
  DomainEvent,
  OrderRepository,
  Tx,
  UnitOfWork,
} from '../ports/index.js';

import type { OrderService } from './orders.js';

/** Minutes to wait before booking attempt 2, 3, 4 …; the last value repeats for ever. */
export const BOOKING_BACKOFF_MINUTES = [1, 2, 5, 10, 15] as const;
/** After this many failed bookings the kitchen is asked to arrange a rider by hand. */
export const ESCALATE_AFTER_ATTEMPTS = 4;
/** A cart keeps a partner quote this long before it is asked for again. */
export const QUOTE_TTL_MINUTES = 20;

const OPEN: ReadonlySet<DeliveryStatus> = new Set([
  'requested',
  'assigned',
  'picked_up',
  'in_transit',
]);
/** Forward-only progress: an "assigned" arriving after "picked_up" is stale and ignored. */
const PROGRESS: Record<DeliveryStatus, number> = {
  requested: 0,
  no_rider: 0,
  assigned: 1,
  picked_up: 2,
  in_transit: 3,
  delivered: 4,
  failed: 5,
  cancelled: 5,
};

export type UpdateOutcome = 'applied' | 'duplicate' | 'stale' | 'unknown_task';

export function quoteIsFresh(quotedAt: Date | null, now: Date): boolean {
  return quotedAt !== null && now.getTime() - quotedAt.getTime() <= QUOTE_TTL_MINUTES * 60_000;
}

export class DeliveryService {
  private readonly actor: Actor;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly deliveries: DeliveryRepository,
    private readonly orders: OrderRepository,
    private readonly orderService: OrderService,
    private readonly customers: CustomerRepository,
    private readonly carts: CartRepository,
    readonly provider: DeliveryProvider,
    private readonly audit: AuditRepository,
    private readonly events: EventBus,
    private readonly clock: Clock,
  ) {
    this.actor = { type: 'provider', id: provider.name };
  }

  /** True when staff, not a partner's API, dispatch and complete deliveries. */
  get manual(): boolean {
    return this.provider.name === 'manual';
  }

  // ---------------------------------------------------------------------------
  // Quote (before payment)
  // ---------------------------------------------------------------------------

  /**
   * Ask the partner what this cart's delivery will cost and store it on the cart,
   * so the summary the customer confirms and the Paystack amount agree. Returns
   * the fee, or null when the zone fee applies (manual dispatch, pickup, no
   * address yet, or the partner could not quote — ordering must not stop for that).
   */
  async refreshCartQuote(
    customerId: string,
    opts: { onlyIfStale?: boolean } = {},
  ): Promise<Kobo | null> {
    if (!this.provider.quotesLive) return null;
    const target = await this.uow.transaction(async (tx) => {
      const cart = await this.carts.findActive(tx, customerId);
      if (cart?.fulfilment !== 'delivery' || !cart.addressId) return null;
      const address = await this.customers.findAddress(tx, customerId, cart.addressId);
      return address ? { cart, address } : null;
    });
    if (!target) return null;
    if (
      opts.onlyIfStale &&
      target.cart.deliveryQuoteKobo !== null &&
      quoteIsFresh(target.cart.deliveryQuotedAt, this.clock.now())
    ) {
      return target.cart.deliveryQuoteKobo;
    }

    let fee: Kobo | null = null;
    try {
      const quote = await this.provider.quote({
        dropoff: target.address.point,
        addressText: target.address.textAddress,
      });
      fee = quote.feeKobo;
    } catch {
      fee = null; // fall back to the zone fee rather than block the order
    }
    await this.uow.transaction(async (tx) => {
      const cart = await this.carts.findActive(tx, customerId);
      // The customer may have picked another address while we were on the network.
      if (cart?.id !== target.cart.id || cart.addressId !== target.cart.addressId) return;
      await this.carts.setDeliveryQuote(
        tx,
        cart.id,
        fee === null ? null : { feeKobo: fee, at: this.clock.now() },
      );
    });
    return fee;
  }

  // ---------------------------------------------------------------------------
  // Events from the order lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Wire this to the event bus (the subscriber must catch and log: by the time an
   * event is delivered the order change has committed, and a failure here leaves
   * the task row behind for retryDue() to pick up).
   */
  async onEvent(event: DomainEvent): Promise<void> {
    if (event.type === 'delivery.requested') await this.requestDelivery(event.orderId);
    else if (
      event.type === 'order.transitioned' &&
      (event.to === 'CANCELLED' || event.to === 'REFUNDED') &&
      (event.from === 'READY' || event.from === 'DISPATCHED')
    ) {
      await this.cancelForOrder(event.orderId, event.reason ?? 'order cancelled');
    }
  }

  /** READY on a delivery order: record that a rider is needed, then try to book one now. */
  async requestDelivery(orderId: string): Promise<DeliveryTask | null> {
    const task = await this.uow.transaction(async (tx) => {
      const order = await this.orders.lockForUpdate(tx, orderId);
      if (order?.fulfilment !== 'delivery' || order.status !== 'READY') return null;
      const latest = await this.deliveries.findLatestForOrder(tx, orderId);
      if (latest && OPEN.has(latest.status)) return latest; // already requested: idempotent
      return this.deliveries.create(tx, {
        orderId,
        provider: this.provider.name,
        quoteKobo: order.deliveryFeeKobo,
        nextAttemptAt: this.clock.now(),
      });
    });
    if (!task || task.externalId) return task;
    return this.book(task.id);
  }

  // ---------------------------------------------------------------------------
  // Booking with retry
  // ---------------------------------------------------------------------------

  /** One booking attempt for a task. Safe to call concurrently and repeatedly. */
  async book(taskId: string): Promise<DeliveryTask | null> {
    const claim = await this.uow.transaction(async (tx) => {
      const task = await this.deliveries.lockForUpdate(tx, taskId);
      if (!task || task.externalId || task.status !== 'requested') return null;
      const now = this.clock.now();
      if (task.nextAttemptAt && task.nextAttemptAt > now) return null; // someone else holds it
      const order = await this.orders.findById(tx, task.orderId);
      if (order?.status !== 'READY') {
        // Cancelled, or staff dispatched it themselves: nothing left to book.
        await this.deliveries.update(tx, task.id, { status: 'cancelled', nextAttemptAt: null });
        return null;
      }
      const customer = await this.customers.findById(tx, order.customerId);
      // Lease: while we are on the network no other sweep books the same task.
      await this.deliveries.update(tx, task.id, {
        nextAttemptAt: new Date(now.getTime() + 2 * 60_000),
      });
      return { task, order, customer };
    });
    if (!claim) return null;
    const { task, order, customer } = claim;
    const address = order.addressSnapshot ?? {};
    const latitude = address['latitude'];
    const longitude = address['longitude'];

    try {
      const booked = await this.provider.createTask({
        orderId: order.id,
        orderRef: order.publicRef,
        dropoff:
          typeof latitude === 'number' && typeof longitude === 'number'
            ? { latitude, longitude }
            : null,
        addressText: typeof address['text'] === 'string' ? address['text'] : null,
        customerName: customer?.displayName ?? 'Customer',
        customerPhone: customer?.phoneE164 ?? '',
        ...(order.customerNote ? { note: order.customerNote } : {}),
      });
      return await this.uow.transaction(async (tx) => {
        const updated = await this.deliveries.update(tx, task.id, {
          externalId: booked.externalId,
          status: booked.status,
          nextAttemptAt: null,
          failureReason: null,
          ...(booked.trackingUrl ? { trackingUrl: booked.trackingUrl } : {}),
          ...(booked.chargedKobo !== undefined ? { chargedKobo: booked.chargedKobo } : {}),
        });
        await this.audit.append(tx, {
          actor: this.actor,
          action: 'delivery.booked',
          entityType: 'order',
          entityId: order.id,
          after: {
            externalId: booked.externalId,
            attempt: task.attempt,
            quoteKobo: task.quoteKobo,
            chargedKobo: booked.chargedKobo ?? null,
          },
        });
        if (!this.manual) {
          await this.events.publish(tx, {
            type: 'delivery.updated',
            orderId: order.id,
            status: booked.status,
            ...(booked.trackingUrl ? { trackingUrl: booked.trackingUrl } : {}),
          });
        }
        if (booked.status === 'no_rider') await this.rebook(tx, updated, 'no rider available');
        return updated;
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return this.uow.transaction((tx) => this.bookingFailed(tx, task, detail));
    }
  }

  private async bookingFailed(tx: Tx, task: DeliveryTask, detail: string): Promise<DeliveryTask> {
    const wait =
      BOOKING_BACKOFF_MINUTES[Math.min(task.attempt, BOOKING_BACKOFF_MINUTES.length) - 1] ?? 15;
    const escalate = task.attempt >= ESCALATE_AFTER_ATTEMPTS && !task.escalatedAt;
    const updated = await this.deliveries.update(tx, task.id, {
      attempt: task.attempt + 1,
      nextAttemptAt: new Date(this.clock.now().getTime() + wait * 60_000),
      failureReason: detail.slice(0, 500),
      ...(escalate ? { escalatedAt: this.clock.now() } : {}),
    });
    await this.audit.append(tx, {
      actor: this.actor,
      action: 'delivery.booking_failed',
      entityType: 'order',
      entityId: task.orderId,
      after: { attempt: task.attempt, detail: detail.slice(0, 500), retryInMinutes: wait },
    });
    if (task.attempt === 1 || escalate) {
      await this.events.publish(tx, {
        type: 'delivery.problem',
        orderId: task.orderId,
        kind: 'booking_failed',
        attempt: task.attempt,
        detail,
        tellCustomer: task.attempt === 1,
        escalated: escalate,
      });
    }
    return updated;
  }

  /** Scheduler: bookings whose next attempt is due. Returns how many were tried. */
  async retryDue(limit = 20): Promise<number> {
    const due = await this.uow.transaction((tx) =>
      this.deliveries.listDueForBooking(tx, this.clock.now(), limit),
    );
    for (const task of due) await this.book(task.id);
    return due.length;
  }

  // ---------------------------------------------------------------------------
  // Partner updates (webhook or poll)
  // ---------------------------------------------------------------------------

  async applyUpdate(update: DeliveryUpdate, payload?: unknown): Promise<UpdateOutcome> {
    return this.uow.transaction(async (tx) => {
      const task = await this.deliveries.lockByExternalId(
        tx,
        this.provider.name,
        update.externalId,
      );
      if (!task) return 'unknown_task';
      const fresh = await this.deliveries.recordEvent(tx, {
        taskId: task.id,
        externalEventId: update.eventId ?? `status:${update.status}`,
        status: update.status,
        ...(payload !== undefined ? { payload } : {}),
      });
      if (!fresh) return 'duplicate';
      if (!OPEN.has(task.status) || PROGRESS[update.status] < PROGRESS[task.status]) return 'stale';

      const riderChanged =
        (update.riderName ?? task.riderName) !== task.riderName ||
        (update.riderPhone ?? task.riderPhone) !== task.riderPhone;
      const updated = await this.deliveries.update(tx, task.id, {
        status: update.status,
        ...(update.riderName ? { riderName: update.riderName } : {}),
        ...(update.riderPhone ? { riderPhone: update.riderPhone } : {}),
        ...(update.trackingUrl ? { trackingUrl: update.trackingUrl } : {}),
        ...(update.chargedKobo !== undefined ? { chargedKobo: update.chargedKobo } : {}),
        ...(update.detail ? { failureReason: update.detail.slice(0, 500) } : {}),
      });
      const order = await this.orders.lockForUpdate(tx, task.orderId);
      if (!order) return 'applied';

      switch (update.status) {
        case 'requested':
          break;
        case 'assigned':
          if (task.status !== 'assigned' || riderChanged) await this.announce(tx, updated);
          break;
        case 'picked_up':
        case 'in_transit':
          if (order.status === 'READY') {
            await this.orderService.transition(tx, this.actor, order.id, 'DISPATCHED');
          }
          break;
        case 'delivered':
          if (order.status === 'READY') {
            await this.orderService.transition(tx, this.actor, order.id, 'DISPATCHED');
          }
          if (order.status === 'READY' || order.status === 'DISPATCHED') {
            await this.orderService.transition(tx, this.actor, order.id, 'DELIVERED');
          }
          break;
        case 'no_rider':
          if (order.status === 'READY') await this.rebook(tx, updated, 'no rider available');
          break;
        case 'failed':
        case 'cancelled': {
          const detail = update.detail ?? `delivery ${update.status} by the partner`;
          // Not collected yet → book again. Already on the road → a human must sort it out.
          if (order.status === 'READY') await this.rebook(tx, updated, detail);
          else if (order.status === 'DISPATCHED') {
            await this.deliveries.update(tx, updated.id, { escalatedAt: this.clock.now() });
            await this.events.publish(tx, {
              type: 'delivery.problem',
              orderId: order.id,
              kind: update.status === 'failed' ? 'failed' : 'cancelled_by_partner',
              attempt: updated.attempt,
              detail,
              tellCustomer: true,
              escalated: true,
            });
          }
          break;
        }
      }
      return 'applied';
    });
  }

  private async announce(tx: Tx, task: DeliveryTask): Promise<void> {
    await this.events.publish(tx, {
      type: 'delivery.updated',
      orderId: task.orderId,
      status: task.status,
      ...(task.trackingUrl ? { trackingUrl: task.trackingUrl } : {}),
      ...(task.riderName ? { riderName: task.riderName } : {}),
      ...(task.riderPhone ? { riderPhone: task.riderPhone } : {}),
    });
  }

  /** The partner gave up on a booking before pickup: open a new task and try again with backoff. */
  private async rebook(tx: Tx, failed: DeliveryTask, detail: string): Promise<void> {
    const wait = BOOKING_BACKOFF_MINUTES[0];
    const next = await this.deliveries.create(tx, {
      orderId: failed.orderId,
      provider: this.provider.name,
      quoteKobo: failed.quoteKobo,
      nextAttemptAt: new Date(this.clock.now().getTime() + wait * 60_000),
    });
    const attempt = failed.attempt + 1;
    const escalate = attempt > ESCALATE_AFTER_ATTEMPTS;
    await this.deliveries.update(tx, next.id, {
      attempt,
      ...(escalate ? { escalatedAt: this.clock.now() } : {}),
    });
    await this.events.publish(tx, {
      type: 'delivery.problem',
      orderId: failed.orderId,
      kind: 'no_rider',
      attempt: failed.attempt,
      detail,
      tellCustomer: failed.attempt === 1,
      escalated: escalate,
    });
  }

  /** Scheduler: ask the partner about deliveries we have not heard from (missed webhooks). */
  async pollInFlight(quietForSeconds = 120, limit = 20): Promise<Record<string, number>> {
    const outcomes: Record<string, number> = {};
    if (this.manual) return outcomes;
    const quietSince = new Date(this.clock.now().getTime() - quietForSeconds * 1000);
    const tasks = await this.uow.transaction((tx) =>
      this.deliveries.listInFlight(tx, this.provider.name, quietSince, limit),
    );
    for (const task of tasks) {
      if (!task.externalId) continue;
      let outcome: string;
      try {
        const status = await this.provider.getStatus(task.externalId);
        outcome = await this.applyUpdate({
          ...status,
          externalId: task.externalId,
          eventId: `poll:${status.status}:${status.riderPhone ?? ''}`,
        });
      } catch {
        outcome = 'error';
      }
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    }
    return outcomes;
  }

  // ---------------------------------------------------------------------------
  // Cancellation and reads
  // ---------------------------------------------------------------------------

  /** A READY/DISPATCHED order was cancelled or refunded: stop the rider if one was booked. */
  async cancelForOrder(orderId: string, reason: string): Promise<void> {
    const task = await this.uow.transaction(async (tx) => {
      const latest = await this.deliveries.findLatestForOrder(tx, orderId);
      if (!latest || !OPEN.has(latest.status)) return null;
      const locked = await this.deliveries.lockForUpdate(tx, latest.id);
      if (!locked) return null;
      await this.deliveries.update(tx, locked.id, { status: 'cancelled', nextAttemptAt: null });
      return locked;
    });
    if (!task?.externalId || this.manual) return;
    try {
      await this.provider.cancelTask(task.externalId, reason);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await this.uow.transaction((tx) =>
        this.events.publish(tx, {
          type: 'delivery.problem',
          orderId,
          kind: 'cancel_failed',
          attempt: task.attempt,
          detail,
          tellCustomer: false,
          escalated: true,
        }),
      );
    }
  }

  async forOrder(tx: Tx, orderId: string): Promise<DeliveryTask | null> {
    return this.deliveries.findLatestForOrder(tx, orderId);
  }
}

/**
 * Manual dispatch: the kitchen's own rider (or one they phone). Fees come from
 * our delivery-zone table, and staff move the order to DISPATCHED / DELIVERED
 * from the admin bot. Nothing here talks to a network, so a "booking" always
 * succeeds — it only records that a rider is needed. This is the default when
 * no partner is configured, which is why it lives with the core.
 */
export class ManualDeliveryProvider implements DeliveryProvider {
  readonly name = 'manual';
  readonly quotesLive = false;

  quote(): Promise<never> {
    return Promise.reject(new Error('manual dispatch prices from delivery zones, not quotes'));
  }

  createTask(input: { orderRef: string }): Promise<{ externalId: string; status: 'requested' }> {
    return Promise.resolve({ externalId: `manual:${input.orderRef}`, status: 'requested' });
  }

  cancelTask(): Promise<void> {
    return Promise.resolve();
  }

  getStatus(): Promise<Omit<DeliveryUpdate, 'externalId' | 'eventId'>> {
    return Promise.resolve({ status: 'requested' });
  }

  verifyWebhook(): boolean {
    return false; // there is no partner to call us
  }

  parseWebhook(): null {
    return null;
  }
}
