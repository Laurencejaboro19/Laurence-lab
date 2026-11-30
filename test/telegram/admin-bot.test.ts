import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AdminBot } from '../../src/channels/telegram/admin-bot.js';
import { TelegramClient } from '../../src/channels/telegram/client.js';
import { createTestWorld, SYSTEM, type TestWorld } from '../core/setup.js';
import { TEST_MIGRATE_URL, TEST_RUNTIME_URL } from '../db/helpers.js';

import { startFakeBotApi, tg, type FakeBotApi } from './fake-bot-api.js';

const run = TEST_MIGRATE_URL && TEST_RUNTIME_URL ? describe : describe.skip;
const ADMIN = 700001;
const STRANGER = 700002;
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * The single kitchen's admin bot against a fake Bot API and the real database:
 * who may use it, moving a paid order to READY, switching a menu item off, stats.
 */
run('telegram admin bot — one kitchen, one admin role', () => {
  let world: TestWorld;
  let api: FakeBotApi;
  let bot: AdminBot;
  let upd = 1;
  const send = (text: string, user = ADMIN) =>
    bot.processInbound('telegram', tg.text(upd++, user, text));
  const press = (data: string, user = ADMIN) =>
    bot.processInbound('telegram', {
      update_id: upd++,
      callback_query: {
        id: `cb-${String(upd)}`,
        from: tg.user(user),
        message: { message_id: 1, chat: { id: user, type: 'private' }, date: 0 },
        data,
      },
    });
  const buttons = (): string[] =>
    api.callsTo('sendMessage').flatMap((c) => {
      const markup = c.params['reply_markup'] as
        { inline_keyboard?: { callback_data?: string }[][] } | undefined;
      return (markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? '');
    });

  beforeAll(async () => {
    world = await createTestWorld();
    api = await startFakeBotApi();
    const client = new TelegramClient({
      token: 'ADMIN',
      baseUrl: api.url,
      globalPerSecond: 1000,
      perChatPerSecond: 1000,
    });
    bot = new AdminBot(world.core, client, [String(ADMIN)], silent);
  }, 60_000);
  afterAll(async () => {
    await api.close();
    await world.close();
  });

  it('refuses chats that are not on the admin list and tells them their chat id', async () => {
    await send('/orders', STRANGER);
    const texts = api.texts(String(STRANGER));
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(String(STRANGER));
    await press('m:anything', STRANGER);
    expect(api.texts(String(STRANGER))).toHaveLength(1);
  });

  it('walks a paid order to READY with the buttons, and ignores a retried update', async () => {
    const customer = await world.newCustomer();
    const { orderId, reference } = await world.placeOrder(customer.id, customer.actor, [
      { slug: 'jollof-rice', qty: 2 },
    ]);
    world.gateway.willVerify(reference, { status: 'success' });
    expect(await world.core.payments.verifyAndSettle(reference, SYSTEM)).toBe('paid');
    const ref = await world.core.uow.transaction(async (tx) => {
      const o = await world.core.repos.orders.findById(tx, orderId);
      return o!.publicRef;
    });

    await send('/orders');
    expect(buttons()).toContain(`o:${ref}`);
    await press(`o:${ref}`);
    expect(buttons()).toContain(`t:${ref}:ACCEPTED`);

    const accept = {
      update_id: upd++,
      callback_query: {
        id: 'cb-accept',
        from: tg.user(ADMIN),
        message: { message_id: 1, chat: { id: ADMIN, type: 'private' }, date: 0 },
        data: `t:${ref}:ACCEPTED`,
      },
    };
    await bot.processInbound('telegram', accept);
    const cardsAfterFirst = api.callsTo('sendMessage').length;
    await bot.processInbound('telegram', accept); // Telegram retry of the same update
    expect(api.callsTo('sendMessage')).toHaveLength(cardsAfterFirst);

    await press(`t:${ref}:PREPARING`);
    await press(`t:${ref}:READY`);
    const status = await world.core.uow.transaction(async (tx) => {
      const o = await world.core.repos.orders.findById(tx, orderId);
      return o!.status;
    });
    expect(status).toBe('READY');
    // An illegal jump is refused by the state machine, not by the bot.
    await press(`t:${ref}:PAID`);
    const answers = api.callsTo('answerCallbackQuery').map((c) => {
      const text = c.params['text'];
      return typeof text === 'string' ? text : '';
    });
    expect(answers.at(-1)).toMatch(/cannot move order|may not move/);
  });

  it('switches a menu item off and on from the one shared menu', async () => {
    const item = await world.itemBySlug('jollof-rice');
    await send('/menu');
    expect(buttons()).toContain(`m:${item.id}`);
    await press(`m:${item.id}`);
    const customerMenu = await world.core.uow.transaction((tx) =>
      world.core.catalog.customerMenu(tx),
    );
    const names = customerMenu.categories.flatMap((c) => c.items.map((i) => i.slug));
    expect(names).not.toContain('jollof-rice');
    await press(`m:${item.id}`);
    const again = await world.core.uow.transaction((tx) => world.core.catalog.customerMenu(tx));
    expect(again.categories.flatMap((c) => c.items.map((i) => i.slug))).toContain('jollof-rice');
  });

  it('reports paid orders and revenue', async () => {
    await send('/stats');
    const text = api.texts(String(ADMIN)).at(-1) ?? '';
    // The fake clock sits on a future Tuesday while the database stamps real time,
    // so the order shows in the 7-day window rather than under "Today".
    expect(text).toContain('Last 7 days: 1 paid orders · ₦3,500');
    expect(text).toContain('Jollof');
  });
});
