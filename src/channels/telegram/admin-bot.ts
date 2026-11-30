/**
 * The kitchen's admin bot. One kitchen, one admin role: every chat id listed in
 * TELEGRAM_ADMIN_CHAT_IDS acts as the owner. Anyone else is told their chat id
 * (so the owner can add them) and nothing more.
 *
 *   /orders   open orders, newest first; tap one to act on it
 *   /menu     every item with its availability; tap to switch it on or off
 *   /stats    today's and the last 7 days' orders and paid revenue
 *
 * Order buttons move the order through the same state machine as the internal
 * API (OrderService.transition) — the bot holds no business rules of its own.
 * It reads the same menu table the customer bot and the mobile app read.
 */
import type { Core } from '../../core/index.js';
import { DomainError } from '../../core/domain/errors.js';
import { formatNaira, kobo } from '../../core/domain/money.js';
import { STATUS_LABEL_EN, type OrderStatus } from '../../core/domain/order-status.js';
import type { Actor, Order, Tx } from '../../core/ports/index.js';
import { lagosDayStartUtc } from '../../core/services/orders.js';
import type { Logger } from '../../jobs/background.js';

import {
  escapeHtml,
  type InlineKeyboardButton,
  type InlineKeyboardMarkup,
  type TelegramClient,
  type TgUpdate,
} from './client.js';
import type { BotCommand, UpdateSink } from './runner.js';

export const ADMIN_COMMANDS: BotCommand[] = [
  { command: 'orders', description: 'Open orders' },
  { command: 'menu', description: 'Menu and availability' },
  { command: 'stats', description: 'Today and last 7 days' },
  { command: 'help', description: 'What this bot can do' },
];

const OPEN_STATUSES: OrderStatus[] = ['PAID', 'ACCEPTED', 'PREPARING', 'READY', 'DISPATCHED'];
const PAID_STATUSES = new Set<OrderStatus>([
  'PAID',
  'ACCEPTED',
  'PREPARING',
  'READY',
  'DISPATCHED',
  'DELIVERED',
  'PARTIALLY_REFUNDED',
]);

const HELP =
  'Kitchen admin\n\n/orders — open orders (tap one to accept, prepare, mark ready)\n/menu — switch items on or off\n/stats — orders and revenue';

/** The buttons an order shows in each status. `manualDispatch` adds the rider steps. */
export function orderActions(order: Order, manualDispatch: boolean): InlineKeyboardButton[][] {
  const b = (text: string, to: OrderStatus): InlineKeyboardButton => ({
    text,
    callback_data: `t:${order.publicRef}:${to}`,
  });
  switch (order.status) {
    case 'PAID':
      return [[b('✅ Accept', 'ACCEPTED'), b('✖️ Reject + refund', 'REJECTED')]];
    case 'ACCEPTED':
      return [[b('🔥 Start preparing', 'PREPARING')]];
    case 'PREPARING':
      return [[b('📦 Ready', 'READY')]];
    case 'READY':
      if (order.fulfilment === 'pickup') return [[b('🤝 Collected', 'DELIVERED')]];
      return manualDispatch ? [[b('🛵 Rider has it', 'DISPATCHED')]] : [];
    case 'DISPATCHED':
      return manualDispatch ? [[b('🎉 Delivered', 'DELIVERED')]] : [];
    case 'PLACED':
    case 'AWAITING_PAYMENT':
    case 'DELIVERED':
    case 'CANCELLED':
    case 'REJECTED':
    case 'EXPIRED':
    case 'REFUNDED':
    case 'PARTIALLY_REFUNDED':
      return [];
  }
}

export function orderText(order: Order, phone: string | null): string {
  const lines = order.items.map(
    (i) =>
      `• ${String(i.quantity)} × ${escapeHtml(i.nameSnapshot)}${i.variantSnapshot ? ` (${escapeHtml(i.variantSnapshot)})` : ''}`,
  );
  const address = order.addressSnapshot;
  const where =
    order.fulfilment === 'pickup'
      ? 'Pickup'
      : `Deliver to: ${escapeHtml(typeof address?.['text'] === 'string' ? address['text'] : 'pinned location')}${
          typeof address?.['zone_name'] === 'string' ? ` (${escapeHtml(address['zone_name'])})` : ''
        }`;
  return [
    `<b>${escapeHtml(order.publicRef)}</b> — ${STATUS_LABEL_EN[order.status]}`,
    ...lines,
    `Total: ${formatNaira(order.totalKobo)} (delivery ${formatNaira(order.deliveryFeeKobo)})`,
    where,
    ...(phone ? [`Customer: ${escapeHtml(phone)}`] : []),
    ...(order.customerNote ? [`Note: ${escapeHtml(order.customerNote)}`] : []),
  ].join('\n');
}

export interface AdminBotOptions {
  /** True when staff, not a delivery partner's API, move orders to DISPATCHED / DELIVERED. */
  manualDispatch: boolean;
}

export class AdminBot implements UpdateSink {
  private readonly admins: ReadonlySet<string>;

  constructor(
    private readonly core: Core,
    private readonly client: TelegramClient,
    adminChatIds: readonly string[],
    private readonly log: Logger,
    private readonly opts: AdminBotOptions = { manualDispatch: true },
  ) {
    this.admins = new Set(adminChatIds);
  }

  get chatIds(): string[] {
    return [...this.admins];
  }

  /** Entry point for the poller and the webhook. Never throws. */
  async processInbound(_channel: 'telegram' | 'whatsapp', rawPayload: unknown): Promise<void> {
    const update = rawPayload as TgUpdate;
    try {
      const fresh = await this.core.uow.transaction((tx) =>
        this.core.repos.conversations.recordInbound(tx, 'telegram:admin', String(update.update_id)),
      );
      if (!fresh) return; // Telegram retried an update we already handled
      if (update.callback_query) await this.onCallback(update);
      else if (update.message?.text) await this.onText(update);
    } catch (err) {
      this.log.error({ err, update: update.update_id }, 'admin bot: update failed');
    }
  }

  private actor(chatId: string): Actor {
    return { type: 'staff', id: `telegram:${chatId}`, role: 'owner' };
  }

  private async onText(update: TgUpdate): Promise<void> {
    const message = update.message;
    if (!message?.text) return;
    const chatId = String(message.chat.id);
    if (!this.admins.has(chatId)) {
      await this.client.sendMessage({
        chat_id: chatId,
        text: `This bot is for kitchen staff. Your chat id is ${chatId} — ask the owner to add it to TELEGRAM_ADMIN_CHAT_IDS.`,
      });
      return;
    }
    const command = message.text.trim().split(/[\s@]/)[0]?.toLowerCase() ?? '';
    switch (command) {
      case '/orders':
        return this.sendOrders(chatId);
      case '/menu':
        return this.sendMenu(chatId);
      case '/stats':
        return this.sendStats(chatId);
      default:
        await this.client.sendMessage({ chat_id: chatId, text: HELP });
    }
  }

  private async onCallback(update: TgUpdate): Promise<void> {
    const query = update.callback_query;
    if (!query) return;
    const chatId = String(query.message?.chat.id ?? query.from.id);
    if (!this.admins.has(chatId)) {
      await this.client.answerCallbackQuery(query.id, 'Not authorised');
      return;
    }
    const [kind, a, b] = (query.data ?? '').split(':');
    let notice: string | undefined;
    try {
      if (kind === 'o' && a) await this.sendOrder(chatId, a);
      else if (kind === 't' && a && b) notice = await this.moveOrder(chatId, a, b as OrderStatus);
      else if (kind === 'm' && a) notice = await this.toggleItem(chatId, a);
    } catch (err) {
      notice = err instanceof DomainError ? err.message : 'Something went wrong';
      if (!(err instanceof DomainError)) this.log.error({ err }, 'admin bot: action failed');
    }
    await this.client.answerCallbackQuery(query.id, notice).catch(() => undefined);
  }

  // --- orders ------------------------------------------------------------------

  private async sendOrders(chatId: string): Promise<void> {
    const { orders } = await this.core.uow.transaction((tx) =>
      this.core.orders.listForStaff(tx, this.actor(chatId), { status: OPEN_STATUSES, limit: 30 }),
    );
    if (orders.length === 0) {
      await this.client.sendMessage({ chat_id: chatId, text: 'No open orders right now.' });
      return;
    }
    const keyboard: InlineKeyboardMarkup = {
      inline_keyboard: orders.map((o) => [
        {
          text: `${o.publicRef} · ${STATUS_LABEL_EN[o.status]} · ${formatNaira(o.totalKobo)}`,
          callback_data: `o:${o.publicRef}`,
        },
      ]),
    };
    await this.client.sendMessage({
      chat_id: chatId,
      text: `Open orders: ${String(orders.length)}`,
      reply_markup: keyboard,
    });
  }

  private async loadOrder(tx: Tx, ref: string): Promise<{ order: Order; phone: string | null }> {
    const order = await this.core.orders.getByRef(tx, { type: 'system', id: 'admin-bot' }, ref);
    const customer = await this.core.repos.customers.findById(tx, order.customerId);
    return { order, phone: customer?.phoneE164 ?? null };
  }

  /** Sends an order card with the buttons valid for its current status. */
  async sendOrder(
    chatId: string,
    ref: string,
    heading?: string,
    forceManualDispatch = false,
  ): Promise<void> {
    const { order, phone } = await this.core.uow.transaction((tx) => this.loadOrder(tx, ref));
    const buttons = orderActions(order, this.opts.manualDispatch || forceManualDispatch);
    await this.client.sendMessage({
      chat_id: chatId,
      text: `${heading ? `${escapeHtml(heading)}\n\n` : ''}${orderText(order, phone)}`,
      parse_mode: 'HTML',
      ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
    });
  }

  private async moveOrder(chatId: string, ref: string, to: OrderStatus): Promise<string> {
    const actor = this.actor(chatId);
    const result = await this.core.uow.transaction(async (tx) => {
      const { order } = await this.loadOrder(tx, ref);
      return this.core.orders.transition(tx, actor, order.id, to, {
        ...(to === 'REJECTED' ? { reason: 'the kitchen could not take this order' } : {}),
      });
    });
    await this.sendOrder(chatId, ref);
    return result.changed ? `${ref}: ${STATUS_LABEL_EN[to]}` : `${ref} is already ${to}`;
  }

  // --- menu --------------------------------------------------------------------

  private async sendMenu(chatId: string): Promise<void> {
    const menu = await this.core.uow.transaction((tx) =>
      this.core.catalog.staffMenu(tx, this.actor(chatId)),
    );
    const rows: InlineKeyboardButton[][] = [];
    for (const category of menu.categories) {
      for (const item of category.items) {
        rows.push([
          {
            text: `${item.active ? '✅' : '⛔'} ${item.name} · ${formatNaira(item.priceKobo)}`.slice(
              0,
              60,
            ),
            callback_data: `m:${item.id}`,
          },
        ]);
      }
    }
    if (rows.length === 0) {
      await this.client.sendMessage({ chat_id: chatId, text: 'The menu is empty.' });
      return;
    }
    // Telegram allows 100 buttons per message; send in pages of 50.
    for (let i = 0; i < rows.length; i += 50) {
      await this.client.sendMessage({
        chat_id: chatId,
        text:
          i === 0 ? 'Menu — tap an item to switch it on (✅) or off (⛔):' : 'Menu (continued):',
        reply_markup: { inline_keyboard: rows.slice(i, i + 50) },
      });
    }
  }

  private async toggleItem(chatId: string, itemId: string): Promise<string> {
    const actor = this.actor(chatId);
    const item = await this.core.uow.transaction(async (tx) => {
      const current = await this.core.catalog.getItem(tx, itemId);
      return this.core.catalog.setAvailability(tx, actor, itemId, !current.active);
    });
    return `${item.name}: ${item.active ? 'available' : 'switched off'}`;
  }

  // --- analytics -----------------------------------------------------------------

  private async sendStats(chatId: string): Promise<void> {
    const now = this.core.clock.now();
    const today = lagosDayStartUtc(now);
    const weekAgo = new Date(today.getTime() - 6 * 86_400_000);
    const { orders } = await this.core.uow.transaction((tx) =>
      this.core.orders.listForStaff(tx, this.actor(chatId), { since: weekAgo, limit: 1000 }),
    );
    const summarise = (list: Order[]): string => {
      const paid = list.filter((o) => PAID_STATUSES.has(o.status));
      const revenue = kobo(paid.reduce((n, o) => n + o.totalKobo, 0));
      const delivered = list.filter((o) => o.status === 'DELIVERED').length;
      const unpaid = list.filter((o) => o.status === 'EXPIRED').length;
      return `${String(paid.length)} paid orders · ${formatNaira(revenue)} · ${String(delivered)} delivered · ${String(unpaid)} expired unpaid`;
    };
    const counts = new Map<string, number>();
    for (const o of orders)
      for (const i of o.items)
        if (PAID_STATUSES.has(o.status))
          counts.set(i.nameSnapshot, (counts.get(i.nameSnapshot) ?? 0) + i.quantity);
    const top = [...counts.entries()]
      .sort((x, y) => y[1] - x[1])
      .slice(0, 5)
      .map(([name, n]) => `• ${name} × ${String(n)}`);
    await this.client.sendMessage({
      chat_id: chatId,
      text: [
        `Today: ${summarise(orders.filter((o) => o.placedAt >= today))}`,
        `Last 7 days: ${summarise(orders)}`,
        ...(top.length ? ['', 'Best sellers (7 days):', ...top] : []),
      ].join('\n'),
    });
  }
}

/** Builds the admin bot when a token and at least one admin chat id are configured. */
export function createAdminBot(
  core: Core,
  cfg: {
    token: string;
    chatIds: readonly string[];
    baseUrl: string;
    manualDispatch: boolean;
  },
  log: Logger,
  makeClient: (token: string, baseUrl: string) => TelegramClient,
): { client: TelegramClient; bot: AdminBot } | null {
  if (!cfg.token) return null;
  if (cfg.chatIds.length === 0) {
    log.warn({}, 'TELEGRAM_ADMIN_BOT_TOKEN is set but TELEGRAM_ADMIN_CHAT_IDS is empty');
  }
  const client = makeClient(cfg.token, cfg.baseUrl);
  return {
    client,
    bot: new AdminBot(core, client, cfg.chatIds, log, { manualDispatch: cfg.manualDispatch }),
  };
}
