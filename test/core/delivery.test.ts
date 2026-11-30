import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AdminNotifier } from '../../src/channels/admin-notifier.js';
import { ChannelDispatcher } from '../../src/channels/dispatcher.js';
import { CustomerNotifier } from '../../src/channels/notifications.js';
import { AdminBot } from '../../src/channels/telegram/admin-bot.js';
import { TelegramClient } from '../../src/channels/telegram/client.js';
import type { ChannelAdapter, OutboundMessage } from '../../src/core/channel/types.js';
import { ConversationEngine } from '../../src/core/conversation/engine.js';
import type { OrderStatus } from '../../src/core/domain/order-status.js';
import type { DeliveryTask } from '../../src/core/ports/index.js';
import { ESCALATE_AFTER_ATTEMPTS } from '../../src/core/services/delivery.js';
import { MockDeliveryProvider } from '../../src/providers/delivery/mock.js';
import { TEST_MIGRATE_URL, TEST_RUNTIME_URL } from '../db/helpers.js';
import { startFakeBotApi, type FakeBotApi } from '../telegram/fake-bot-api.js';

import { createTestWorld, DISPATCH, KITCHEN, SUPPORT, SYSTEM, type TestWorld } from './setup.js';

const run = TEST_MIGRATE_URL && TEST_RUNTIME_URL ? describe : describe.skip;
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const ADMIN_CHAT = '990001';
const KITCHEN_PIN = { latitude: 6.39, longitude: 5.6 };
const MINUTE = 60_000;

/**
 * The delivery partner end to end against the in-memory partner: the fee is
 * quoted before Paystack is asked for money, a rider is booked only once the
 * order is paid and READY, partner updates move the order and reach the
 * customer, and a booking that fails after payment is retried — never dropped.
 */
run('delivery — quote before payment, book after READY, never drop a paid order', () => {
  let w: TestWorld;
  let provider: MockDeliveryProvider;
  let api: FakeBotApi;
  const sent: { chat: string; text: string }[] = [];
  const toCustomer = (chat: string): string[] =>
    sent.filter((s) => s.chat === chat).map((s) => s.text);
  const adminTexts = (): string[] => api.texts(ADMIN_CHAT);

  beforeAll(async () => {
    provider = new MockDeliveryProvider(KITCHEN_PIN);
    w = await createTestWorld({ deliveryProvider: provider });
    api = await startFakeBotApi();
    const dispatcher = new ChannelDispatcher(
      w.core,
      new ConversationEngine(w.core, { brand: 'Laurence Lab' }),
      silent,
    );
    const adapter: ChannelAdapter = {
      channel: 'telegram',
      normalise: () => [],
      send: (identity, message: OutboundMessage) => {
        sent.push({
          chat: identity.externalChatId,
          text: 'body' in message ? message.body.text : '',
        });
        return Promise.resolve({ ok: true });
      },
    };
    dispatcher.register(adapter);
    const notifier = new CustomerNotifier(w.core, dispatcher, silent);
    const client = new TelegramClient({
      token: 'ADMIN',
      baseUrl: api.url,
      globalPerSecond: 1000,
      perChatPerSecond: 1000,
    });
    const bot = new AdminBot(w.core, client, [ADMIN_CHAT], silent, { manualDispatch: false });
    const adminNotifier = new AdminNotifier(w.core, client, bot, silent);
    w.events.subscribe((e) => notifier.onEvent(e));
    w.events.subscribe((e) => adminNotifier.onEvent(e));
    w.events.subscribe((e) => w.core.delivery.onEvent(e));
  }, 60_000);
  afterAll(async () => {
    await api.close();
    await w.close();
  });
  beforeEach(() => {
    w.clock.reset();
    provider.failNextCreates = 0;
    provider.failQuotes = false;
    provider.failCancel = false;
  });

  const statusOf = async (orderId: string): Promise<OrderStatus> =>
    (await w.core.uow.transaction((tx) => w.core.repos.orders.findById(tx, orderId)))!.status;
  const taskOf = (orderId: string): Promise<DeliveryTask | null> =>
    w.core.uow.transaction((tx) => w.core.delivery.forOrder(tx, orderId));
  const move = (orderId: string, to: OrderStatus, actor = KITCHEN, reason?: string) =>
    w.core.uow.transaction((tx) =>
      w.core.orders.transition(tx, actor, orderId, to, reason ? { reason } : {}),
    );

  /** A paid delivery order, optionally walked to READY (which is what books the rider). */
  async function paidOrder(suffix: string, toReady = true) {
    const c = await w.newCustomer(suffix);
    const { orderId, reference } = await w.placeOrder(c.id, c.actor, [
      { slug: 'jollof-rice', qty: 2 },
    ]);
    w.gateway.willVerify(reference, { status: 'success' });
    expect(await w.core.payments.verifyAndSettle(reference, SYSTEM)).toBe('paid');
    if (toReady)
      for (const s of ['ACCEPTED', 'PREPARING', 'READY'] as const) await move(orderId, s);
    return { customer: c, orderId, chat: `tg-${suffix}` };
  }

  it('quotes the partner fee into the total before the Paystack transaction is initialised', async () => {
    const c = await w.newCustomer('quote');
    const item = await w.itemBySlug('jollof-rice');
    const zoneFee = await w.core.uow.transaction(async (tx) => {
      await w.core.cart.addItem(tx, c.actor, c.id, { itemId: item.id, quantity: 2 });
      await w.core.cart.setFulfilment(tx, c.actor, c.id, {
        fulfilment: 'delivery',
        addressId: c.addressId,
      });
      return (await w.core.cart.quote(tx, c.actor, c.id)).totals!.deliveryFeeKobo;
    });
    const partnerFee = provider.feeFor({ latitude: 6.4, longitude: 5.61 });
    expect(partnerFee).not.toBe(zoneFee);

    expect(await w.core.delivery.refreshCartQuote(c.id)).toBe(partnerFee);
    const quoted = await w.core.uow.transaction((tx) => w.core.cart.quote(tx, c.actor, c.id));
    expect(quoted.totals!.deliveryFeeKobo).toBe(partnerFee);
    expect(quoted.totals!.totalKobo).toBe(quoted.totals!.subtotalKobo + partnerFee);

    // Choosing the address again voids the quote until the partner is asked again.
    const requoted = await w.core.uow.transaction(async (tx) => {
      await w.core.cart.setFulfilment(tx, c.actor, c.id, {
        fulfilment: 'delivery',
        addressId: c.addressId,
      });
      return w.core.cart.quote(tx, c.actor, c.id);
    });
    expect(requoted.totals!.deliveryFeeKobo).toBe(zoneFee);

    // Checkout asks the partner itself when the cart has no fresh quote.
    const before = w.gateway.initialised.length;
    const result = await w.core.orders.checkout(c.actor, c.id, 'telegram');
    expect(result.order.deliveryFeeKobo).toBe(partnerFee);
    expect(w.gateway.initialised).toHaveLength(before + 1);
    expect(w.gateway.initialised.at(-1)!.amountKobo).toBe(result.order.subtotalKobo + partnerFee);
    expect(provider.created).toHaveLength(0); // nothing is booked for an unpaid order
  });

  it('falls back to the zone fee when the partner cannot quote, instead of blocking the order', async () => {
    const c = await w.newCustomer('fallback');
    const item = await w.itemBySlug('jollof-rice');
    await w.core.uow.transaction(async (tx) => {
      await w.core.cart.addItem(tx, c.actor, c.id, { itemId: item.id, quantity: 2 });
      await w.core.cart.setFulfilment(tx, c.actor, c.id, {
        fulfilment: 'delivery',
        addressId: c.addressId,
      });
    });
    provider.failQuotes = true;
    expect(await w.core.delivery.refreshCartQuote(c.id)).toBeNull();
    const result = await w.core.orders.checkout(c.actor, c.id, 'telegram');
    expect(result.order.deliveryFeeKobo).not.toBe(
      provider.feeFor({ latitude: 6.4, longitude: 5.61 }),
    );
    expect(result.order.totalKobo).toBe(result.order.subtotalKobo + result.order.deliveryFeeKobo);
  });

  it('books the rider only when the paid order is READY, once, and sends the tracking link', async () => {
    const booked = provider.created.length;
    const { orderId, chat } = await paidOrder('book', false);
    expect(provider.created).toHaveLength(booked);
    await move(orderId, 'ACCEPTED');
    await move(orderId, 'PREPARING');
    expect(provider.created).toHaveLength(booked);
    await move(orderId, 'READY');
    expect(provider.created).toHaveLength(booked + 1);

    const task = (await taskOf(orderId))!;
    expect(task.externalId).toBe(provider.created.at(-1)!.externalId);
    expect(task.trackingUrl).toBe(`https://track.delivery.mock/${task.externalId!}`);
    expect(task.quoteKobo).not.toBeNull();
    expect(toCustomer(chat).some((t) => t.includes(task.trackingUrl!))).toBe(true);

    await w.core.delivery.requestDelivery(orderId); // a replayed event books nothing new
    expect(await w.core.delivery.retryDue()).toBe(0);
    expect(provider.created).toHaveLength(booked + 1);
  });

  it('maps partner updates to order states and tells the customer at each step', async () => {
    const { orderId, chat } = await paidOrder('steps');
    const id = (await taskOf(orderId))!.externalId!;
    const update = (status: DeliveryTask['status'], eventId: string, extra = {}) =>
      w.core.delivery.applyUpdate({ externalId: id, status, eventId, ...extra });

    expect(
      await update('assigned', 'e1', { riderName: 'Osas', riderPhone: '+2348030000001' }),
    ).toBe('applied');
    expect(await statusOf(orderId)).toBe('READY');
    expect(toCustomer(chat).some((t) => t.includes('Osas') && t.includes('+2348030000001'))).toBe(
      true,
    );

    expect(await update('picked_up', 'e2')).toBe('applied');
    expect(await statusOf(orderId)).toBe('DISPATCHED');
    const onTheWay = toCustomer(chat).find((t) => t.includes('on the way'))!;
    expect(onTheWay).toContain('Osas');
    expect(onTheWay).toContain('https://track.delivery.mock/');

    expect(await update('picked_up', 'e2')).toBe('duplicate'); // partner redelivery
    expect(await update('assigned', 'e3')).toBe('stale'); // arrived out of order
    expect(await statusOf(orderId)).toBe('DISPATCHED');

    expect(await update('delivered', 'e4')).toBe('applied');
    expect(await statusOf(orderId)).toBe('DELIVERED');
    expect(toCustomer(chat).filter((t) => t.includes('delivered'))).toHaveLength(1);
    expect(await update('failed', 'e5')).toBe('stale');
    expect(await statusOf(orderId)).toBe('DELIVERED');
    expect(await w.core.delivery.applyUpdate({ externalId: 'nope', status: 'delivered' })).toBe(
      'unknown_task',
    );
  });

  it('a partner outage after payment: order stays paid, retries with backoff, admin and customer told', async () => {
    provider.failNextCreates = ESCALATE_AFTER_ATTEMPTS + 1;
    const booked = provider.created.length;
    const { orderId, chat } = await paidOrder('outage');

    expect(await statusOf(orderId)).toBe('READY'); // never rolled back, never cancelled
    let task = (await taskOf(orderId))!;
    expect(task.externalId).toBeNull();
    expect(task.attempt).toBe(2);
    expect(task.failureReason).toContain('booking failed');
    expect(toCustomer(chat).filter((t) => t.includes('taking a little longer'))).toHaveLength(1);
    expect(adminTexts().filter((t) => t.includes('could not book a rider'))).toHaveLength(1);
    expect(adminTexts().at(-1)).toContain('Retrying automatically');

    expect(await w.core.delivery.retryDue()).toBe(0); // not due yet: backoff
    for (let attempt = 2; attempt <= ESCALATE_AFTER_ATTEMPTS; attempt++) {
      w.clock.advance(16 * MINUTE);
      expect(await w.core.delivery.retryDue()).toBe(1);
    }
    task = (await taskOf(orderId))!;
    expect(task.attempt).toBe(ESCALATE_AFTER_ATTEMPTS + 1);
    expect(task.escalatedAt).not.toBeNull();
    // The customer hears about the delay once; the kitchen is asked to step in once.
    expect(toCustomer(chat).filter((t) => t.includes('taking a little longer'))).toHaveLength(1);
    const escalation = api
      .callsTo('sendMessage')
      .filter((c) => String(c.params['text']).includes('Arrange a rider by hand'));
    expect(escalation).toHaveLength(1);
    expect(JSON.stringify(escalation[0]!.params['reply_markup'])).toContain(':DISPATCHED');
    expect(await statusOf(orderId)).toBe('READY');

    // The partner comes back: the next sweep books it and the customer gets the link.
    w.clock.advance(16 * MINUTE);
    expect(await w.core.delivery.retryDue()).toBe(1); // last scripted failure
    w.clock.advance(16 * MINUTE);
    expect(await w.core.delivery.retryDue()).toBe(1);
    task = (await taskOf(orderId))!;
    expect(task.externalId).not.toBeNull();
    expect(provider.created).toHaveLength(booked + 1);
    expect(toCustomer(chat).some((t) => t.includes('https://track.delivery.mock/'))).toBe(true);
  });

  it('when staff send their own rider during an outage, the pending booking is dropped', async () => {
    provider.failNextCreates = 1;
    const booked = provider.created.length;
    const { orderId } = await paidOrder('byhand');
    await move(orderId, 'DISPATCHED', DISPATCH);
    w.clock.advance(5 * MINUTE);
    await w.core.delivery.retryDue();
    expect(provider.created).toHaveLength(booked);
    expect((await taskOf(orderId))!.status).toBe('cancelled');
  });

  it('re-books when the partner reports no rider before pickup', async () => {
    const { orderId } = await paidOrder('norider');
    const first = (await taskOf(orderId))!;
    expect(
      await w.core.delivery.applyUpdate({ externalId: first.externalId!, status: 'no_rider' }),
    ).toBe('applied');
    const second = (await taskOf(orderId))!;
    expect(second.id).not.toBe(first.id);
    expect(second.externalId).toBeNull();
    w.clock.advance(2 * MINUTE);
    expect(await w.core.delivery.retryDue()).toBe(1);
    expect((await taskOf(orderId))!.externalId).not.toBe(first.externalId);
    expect(await statusOf(orderId)).toBe('READY');
  });

  it('polling heals a missed webhook', async () => {
    const { orderId } = await paidOrder('poll');
    const id = (await taskOf(orderId))!.externalId!;
    provider.setStatus(id, { status: 'delivered', riderName: 'Efe' });
    const outcomes = await w.core.delivery.pollInFlight(0);
    expect(outcomes['applied']).toBeGreaterThanOrEqual(1);
    expect(await statusOf(orderId)).toBe('DELIVERED');
  });

  it('cancelling a READY order cancels the rider; a failed cancel is escalated to the kitchen', async () => {
    const a = await paidOrder('cancel-a');
    const idA = (await taskOf(a.orderId))!.externalId!;
    await move(a.orderId, 'CANCELLED', SUPPORT, 'customer changed their mind');
    expect(provider.cancelled).toContain(idA);
    expect((await taskOf(a.orderId))!.status).toBe('cancelled');

    const b = await paidOrder('cancel-b');
    provider.failCancel = true;
    await move(b.orderId, 'CANCELLED', SUPPORT, 'kitchen fire drill');
    expect(adminTexts().some((t) => t.includes('could NOT be cancelled'))).toBe(true);
  });

  it('pickup orders never involve the delivery partner', async () => {
    const booked = provider.created.length;
    const c = await w.newCustomer('pickup');
    const item = await w.itemBySlug('jollof-rice');
    await w.core.uow.transaction(async (tx) => {
      await w.core.cart.addItem(tx, c.actor, c.id, { itemId: item.id, quantity: 2 });
      await w.core.cart.setFulfilment(tx, c.actor, c.id, { fulfilment: 'pickup' });
    });
    expect(await w.core.delivery.refreshCartQuote(c.id)).toBeNull();
    const { order, paymentReference } = await w.core.orders.checkout(c.actor, c.id, 'telegram');
    expect(order.deliveryFeeKobo).toBe(0);
    w.gateway.willVerify(paymentReference, { status: 'success' });
    await w.core.payments.verifyAndSettle(paymentReference, SYSTEM);
    for (const s of ['ACCEPTED', 'PREPARING', 'READY'] as const) await move(order.id, s);
    expect(provider.created).toHaveLength(booked);
    expect(await taskOf(order.id)).toBeNull();
  });
});
