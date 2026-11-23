import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AdminNotifier } from '../../src/channels/admin-notifier.js';
import { ChannelDispatcher } from '../../src/channels/dispatcher.js';
import { CustomerNotifier } from '../../src/channels/notifications.js';
import { AdminBot } from '../../src/channels/telegram/admin-bot.js';
import { TelegramClient } from '../../src/channels/telegram/client.js';
import type { ChannelAdapter, OutboundMessage } from '../../src/core/channel/types.js';
import { ConversationEngine } from '../../src/core/conversation/engine.js';
import { kobo } from '../../src/core/domain/money.js';
import { attemptOf } from '../../src/core/services/orders.js';
import { TEST_MIGRATE_URL, TEST_RUNTIME_URL } from '../db/helpers.js';
import { startFakeBotApi, type FakeBotApi } from '../telegram/fake-bot-api.js';

import { createTestWorld, SYSTEM, type TestWorld } from './setup.js';

const run = TEST_MIGRATE_URL && TEST_RUNTIME_URL ? describe : describe.skip;
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const ADMIN_CHAT = '880001';

/**
 * What the customer and the kitchen are told around a payment: the receipt, a
 * declined card with a fresh link, and the admin alerts for money that needs a
 * human (underpaid, paid after expiry).
 */
run('payments — receipt, declined card and fresh link, admin alerts', () => {
  let w: TestWorld;
  let api: FakeBotApi;
  let engine: ConversationEngine;
  const sent: { chat: string; message: OutboundMessage }[] = [];
  const bodyOf = (m: OutboundMessage): string => ('body' in m ? m.body.text : '');
  const toCustomer = (chat: string): string[] =>
    sent.filter((s) => s.chat === chat).map((s) => bodyOf(s.message));
  const adminTexts = (): string[] => api.texts(ADMIN_CHAT);

  beforeAll(async () => {
    w = await createTestWorld();
    api = await startFakeBotApi();
    engine = new ConversationEngine(w.core, { brand: 'Laurence Lab' });
    const dispatcher = new ChannelDispatcher(w.core, engine, silent);
    const adapter: ChannelAdapter = {
      channel: 'telegram',
      normalise: () => [],
      send: (identity, message) => {
        sent.push({ chat: identity.externalChatId, message });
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
    const bot = new AdminBot(w.core, client, [ADMIN_CHAT], silent);
    const adminNotifier = new AdminNotifier(w.core, client, bot, silent);
    w.events.subscribe((e) => notifier.onEvent(e));
    w.events.subscribe((e) => adminNotifier.onEvent(e));
  }, 60_000);
  afterAll(async () => {
    await api.close();
    await w.close();
  });
  beforeEach(() => {
    w.clock.reset();
  });

  async function auditActions(orderId: string): Promise<string[]> {
    const { entries } = await w.core.uow.transaction((tx) =>
      w.core.repos.audit.list(tx, { entityType: 'order', entityId: orderId, limit: 50 }),
    );
    return entries.map((e) => e.action);
  }

  it('a declined card tells the customer once, a fresh link is issued, paying it sends a receipt', async () => {
    const c = await w.newCustomer('retry');
    const first = await w.placeOrder(c.id, c.actor, [{ slug: 'jollof-rice', qty: 2 }]);
    expect(attemptOf(first.reference)).toBe(1);

    // A charge.failed webhook is a hint like any other: verify decides. The sweep
    // verifying the same reference again must not tell the customer twice.
    w.gateway.willVerify(first.reference, { status: 'failed' });
    const hint = await w.core.payments.processProviderEvent({
      provider: 'paystack',
      eventType: 'charge.failed',
      reference: first.reference,
      payloadRedacted: { event: 'charge.failed', data: { id: 7, status: 'failed' } },
    });
    expect(hint).toEqual({ deduped: false, outcome: 'not_successful' });
    expect(await w.core.payments.verifyAndSettle(first.reference, SYSTEM)).toBe('not_successful');
    const declined = sent.filter(
      (s) => s.chat === 'tg-retry' && bodyOf(s.message).includes('did not go through'),
    );
    expect(declined).toHaveLength(1);
    const offer = declined[0]!.message;
    expect(offer.kind === 'buttons' && offer.choices[0].actionId).toBe(
      `order:pay:${first.orderId}`,
    );

    // The button goes through the engine and comes back as a Paystack link.
    const replies = await engine.handle({
      channel: 'telegram',
      platformEventId: 'retry-1',
      identity: { channel: 'telegram', externalUserId: 'tg-retry', externalChatId: 'tg-retry' },
      occurredAt: new Date(),
      chatKind: 'private',
      kind: 'button',
      actionId: `order:pay:${first.orderId}`,
    });
    const link = replies.find((m) => m.kind === 'url_button');
    expect(link?.kind === 'url_button' && link.url).toMatch(
      /^https:\/\/checkout\.paystack\.mock\//,
    );
    const second = w.gateway.initialised.at(-1)!;
    expect(attemptOf(second.reference)).toBe(2);
    expect(second.reference).not.toBe(first.reference);
    expect(second.amountKobo).toBe(w.gateway.initialised.at(-2)!.amountKobo);
    expect(second.metadata).toMatchObject({ order_id: first.orderId, chat_id: 'tg-retry' });

    w.gateway.willVerify(second.reference, { status: 'success' });
    expect(await w.core.payments.verifyAndSettle(second.reference, SYSTEM)).toBe('paid');
    const receipt = toCustomer('tg-retry').find((t) => t.includes('Payment received'))!;
    expect(receipt).toContain('2 × Jollof Rice');
    expect(receipt).toContain('Total paid: ₦');
    expect(receipt).toContain(`Payment ref: ${second.reference}`);
    expect(receipt).toMatch(/Estimated delivery: about \d+ min/);

    // The kitchen gets the order card with its buttons.
    const cards = api.callsTo('sendMessage').filter((x) => {
      const text = x.params['text'];
      return typeof text === 'string' && text.includes('New paid order');
    });
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards[0]!.params['reply_markup'])).toContain(':ACCEPTED');

    expect(await auditActions(first.orderId)).toEqual(
      expect.arrayContaining(['payment.initialise', 'payment.failed', 'payment.verified']),
    );
  });

  it('refuses a fresh link for someone else’s order, a paid order, or a closed payment window', async () => {
    const owner = await w.newCustomer('owner');
    const other = await w.newCustomer('other');
    const { orderId, reference } = await w.placeOrder(owner.id, owner.actor, [
      { slug: 'jollof-rice', qty: 2 },
    ]);
    await expect(w.core.orders.retryPayment(other.actor, orderId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    w.clock.advance(20 * 60_000);
    await expect(w.core.orders.retryPayment(owner.actor, orderId)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    w.clock.reset();
    w.gateway.willVerify(reference, { status: 'success' });
    await w.core.payments.verifyAndSettle(reference, SYSTEM);
    await expect(w.core.orders.retryPayment(owner.actor, orderId)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('paying both the old and the fresh link confirms once and refunds the duplicate', async () => {
    const c = await w.newCustomer('both');
    const first = await w.placeOrder(c.id, c.actor, [{ slug: 'jollof-rice', qty: 2 }]);
    const second = await w.core.orders.retryPayment(c.actor, first.orderId);
    w.gateway.willVerify(first.reference, { status: 'success' });
    w.gateway.willVerify(second.paymentReference, { status: 'success' });
    expect(await w.core.payments.verifyAndSettle(first.reference, SYSTEM)).toBe('paid');
    expect(await w.core.payments.verifyAndSettle(second.paymentReference, SYSTEM)).toBe(
      'duplicate',
    );
    expect(adminTexts().some((t) => t.includes('PAID TWICE'))).toBe(true);
  });

  it('alerts the kitchen about an underpayment and a payment after expiry, and confirms neither', async () => {
    const c = await w.newCustomer('flags');
    const under = await w.placeOrder(c.id, c.actor, [{ slug: 'jollof-rice', qty: 2 }]);
    w.gateway.willVerify(under.reference, { status: 'success', amountKobo: kobo(100) });
    expect(await w.core.payments.verifyAndSettle(under.reference, SYSTEM)).toBe('underpaid');
    const underAlert = adminTexts().find((t) => t.includes('UNDERPAID'))!;
    expect(underAlert).toContain('NOT confirmed');
    expect(underAlert).toContain('paid: ₦1');
    await w.core.uow.transaction((tx) =>
      w.core.orders.transition(tx, c.actor, under.orderId, 'CANCELLED', {
        reason: 'customer requested',
      }),
    );

    const late = await w.placeOrder(c.id, c.actor, [{ slug: 'jollof-rice', qty: 2 }]);
    w.clock.advance(20 * 60_000);
    await w.core.uow.transaction((tx) => w.core.orders.expireOverdue(tx));
    expect(toCustomer('tg-flags').some((t) => t.includes('expired'))).toBe(true);
    w.gateway.willVerify(late.reference, { status: 'success' });
    expect(await w.core.payments.verifyAndSettle(late.reference, SYSTEM)).toBe('late');
    expect(adminTexts().some((t) => t.includes('PAID AFTER EXPIRY'))).toBe(true);
    expect(await auditActions(late.orderId)).toContain('payment.flag.late');
    const order = await w.core.uow.transaction((tx) =>
      w.core.repos.orders.findById(tx, late.orderId),
    );
    expect(order!.status).toBe('EXPIRED');
  });
});
