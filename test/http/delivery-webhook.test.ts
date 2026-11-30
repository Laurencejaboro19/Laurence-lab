/**
 * POST /webhooks/delivery/:provider — authentication before parsing, the wrong
 * provider is a 404, an authenticated update moves the order, and a redelivery
 * of the same event changes nothing. Also drives the chat engine once to show
 * the partner's fee (not the zone fee) on the summary the customer confirms.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { OutboundMessage } from '../../src/core/channel/types.js';
import { ConversationEngine } from '../../src/core/conversation/engine.js';
import { formatNaira } from '../../src/core/domain/money.js';
import { createPool } from '../../src/db/client.js';
import { buildServer } from '../../src/http/server.js';
import { maintenance } from '../../src/jobs/maintenance.js';
import {
  MOCK_DELIVERY_SECRET_HEADER,
  MockDeliveryProvider,
} from '../../src/providers/delivery/mock.js';
import { createTestWorld, KITCHEN, SYSTEM, type TestWorld } from '../core/setup.js';
import { TEST_MIGRATE_URL, TEST_RUNTIME_URL } from '../db/helpers.js';

const run = TEST_MIGRATE_URL && TEST_RUNTIME_URL ? describe : describe.skip;
const SECRET = 'delivery-webhook-secret-123';
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

run('delivery webhook and quoted checkout', () => {
  let w: TestWorld;
  let app: FastifyInstance;
  let pool: ReturnType<typeof createPool>;
  let provider: MockDeliveryProvider;

  beforeAll(async () => {
    provider = new MockDeliveryProvider({ latitude: 6.39, longitude: 5.6 }, SECRET);
    w = await createTestWorld({ deliveryProvider: provider });
    w.events.subscribe((e) => w.core.delivery.onEvent(e));
    pool = createPool(TEST_RUNTIME_URL!, { max: 4 });
    app = await buildServer({
      core: w.core,
      pool,
      internalApiSecret: 'api-secret-'.padEnd(40, 'x'),
      logLevel: 'silent',
    });
    await app.ready();
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await pool.end();
    await w.close();
  });

  const post = (provider_: string, body: unknown, secret?: string) =>
    app.inject({
      method: 'POST',
      url: `/webhooks/delivery/${provider_}`,
      payload: body as Record<string, unknown>,
      headers: secret ? { [MOCK_DELIVERY_SECRET_HEADER]: secret } : {},
    });
  const statusOf = async (orderId: string) =>
    (await w.core.uow.transaction((tx) => w.core.repos.orders.findById(tx, orderId)))!.status;

  it('rejects unauthenticated calls, ignores other providers, applies an update once', async () => {
    const c = await w.newCustomer('hook');
    const { orderId, reference } = await w.placeOrder(c.id, c.actor, [
      { slug: 'jollof-rice', qty: 2 },
    ]);
    w.gateway.willVerify(reference, { status: 'success' });
    await w.core.payments.verifyAndSettle(reference, SYSTEM);
    for (const to of ['ACCEPTED', 'PREPARING', 'READY'] as const) {
      await w.core.uow.transaction((tx) => w.core.orders.transition(tx, KITCHEN, orderId, to));
    }
    const deliveryId = provider.created.at(-1)!.externalId;
    const body = { delivery_id: deliveryId, status: 'picked_up', event_id: 'evt-1' };

    expect((await post('mock', body)).statusCode).toBe(401);
    expect((await post('mock', body, 'wrong-secret')).statusCode).toBe(401);
    expect((await post('kwik', body, SECRET)).statusCode).toBe(404);
    // Rejected calls schedule nothing. (No drain() here: it stops the runner for good.)
    await new Promise((r) => setTimeout(r, 50));
    expect(await statusOf(orderId)).toBe('READY');

    const ok = await post('mock', body, SECRET);
    expect(ok.statusCode).toBe(200);
    const again = await post('mock', body, SECRET);
    expect(again.statusCode).toBe(200);
    const junk = await post('mock', { hello: 'world' }, SECRET);
    expect(junk.json()).toEqual({ ok: true, ignored: true });
    for (let i = 0; i < 100 && (await statusOf(orderId)) !== 'DISPATCHED'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await statusOf(orderId)).toBe('DISPATCHED');
    expect(
      w.events
        .ofType('order.transitioned')
        .filter((e) => e.orderId === orderId && e.to === 'DISPATCHED'),
    ).toHaveLength(1);
  });

  it('the chat summary and the Paystack amount carry the partner’s fee for the pinned address', async () => {
    const engine = new ConversationEngine(w.core, { brand: 'Laurence Lab' });
    let seq = 1;
    const base = () => ({
      channel: 'telegram' as const,
      platformEventId: `q-${String(seq++)}`,
      identity: {
        channel: 'telegram' as const,
        externalUserId: 'tg-chat',
        externalChatId: 'tg-chat',
      },
      occurredAt: new Date(),
      chatKind: 'private' as const,
    });
    const text = (msgs: OutboundMessage[]) =>
      msgs.map((m) => ('body' in m ? m.body.text : '')).join('\n');
    const c = await w.newCustomer('chat');
    const item = await w.itemBySlug('jollof-rice');
    await w.core.uow.transaction((tx) =>
      w.core.cart.addItem(tx, c.actor, c.id, { itemId: item.id, quantity: 2 }),
    );
    const pin = { latitude: 6.405, longitude: 5.615 };
    const fee = provider.feeFor(pin);

    await engine.handle({ ...base(), kind: 'button', actionId: 'checkout' });
    await engine.handle({ ...base(), kind: 'button', actionId: 'addr:new' });
    const summary = await engine.handle({
      ...base(),
      kind: 'location',
      point: pin,
    });
    expect(text(summary)).toContain('Order summary');
    expect(text(summary)).toContain(`Delivery: ${formatNaira(fee)}`);

    const before = w.gateway.initialised.length;
    const pay = await engine.handle({
      ...base(),
      kind: 'button',
      actionId: 'pay:confirm',
    });
    expect(pay.some((m) => m.kind === 'url_button')).toBe(true);
    expect(w.gateway.initialised).toHaveLength(before + 1);
    const order = await w.core.uow.transaction(async (tx) => {
      const { orders } = await w.core.orders.listForCustomer(tx, c.actor, c.id, 1);
      return orders[0]!;
    });
    expect(order.deliveryFeeKobo).toBe(fee);
    expect(w.gateway.initialised.at(-1)!.amountKobo).toBe(order.subtotalKobo + fee);
  });

  it('the maintenance sweep expires unpaid orders and retries due bookings in one pass', async () => {
    const c = await w.newCustomer('sweep');
    const unpaid = await w.placeOrder(c.id, c.actor, [{ slug: 'jollof-rice', qty: 2 }]);
    w.clock.advance(31 * 60_000);
    const result = await maintenance(w.core, silent);
    expect(result['expired']).toBeGreaterThanOrEqual(1);
    expect(result['deliveryBookings']).toBe(0);
    expect(await statusOf(unpaid.orderId)).toBe('EXPIRED');
    w.clock.reset();
  });
});
