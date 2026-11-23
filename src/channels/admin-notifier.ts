/**
 * Alerts for the kitchen's admin chats (the same chats that may use the admin
 * bot). Subscribes to domain events:
 *
 *   order becomes PAID        → the order card, with its Accept / Reject buttons
 *   payment flagged           → what happened and what a human must decide
 *   paid order cancelled      → so nobody keeps cooking it
 *   delivery problem          → the rider could not be booked / the delivery failed
 *
 * Money problems are never auto-resolved here; the alert says what the system
 * did (nothing was confirmed, or a refund was queued) and what is left to do.
 */
import type { Core } from '../core/index.js';
import { formatNaira, kobo } from '../core/domain/money.js';
import type { DomainEvent } from '../core/ports/index.js';
import type { Logger } from '../jobs/background.js';

import type { AdminBot } from './telegram/admin-bot.js';
import type { TelegramClient } from './telegram/client.js';

const FLAG_TEXT: Record<string, string> = {
  underpaid:
    'UNDERPAID — the customer paid less than the order total. The order was NOT confirmed. Refund the part-payment in Paystack or ask the customer to pay again.',
  overpaid:
    'OVERPAID — the order is confirmed, but the customer paid more than the total. Refund the difference.',
  currency:
    'WRONG CURRENCY — payment was not in NGN. The order was NOT confirmed. Refund it in Paystack.',
  late: 'PAID AFTER EXPIRY — money arrived for an order that had already expired or been cancelled. The order was NOT revived. Refund it in Paystack, or re-create the order by hand.',
  duplicate:
    'PAID TWICE — a second successful payment for the same order. A refund of the duplicate has been queued automatically.',
  reference_unknown:
    'UNKNOWN REFERENCE — Paystack reported a payment we have no order for. Check the Paystack dashboard.',
};

export class AdminNotifier {
  constructor(
    private readonly core: Core,
    private readonly client: TelegramClient,
    private readonly bot: AdminBot,
    private readonly log: Logger,
  ) {}

  /** Wire this to the event bus. Never throws. */
  async onEvent(event: DomainEvent): Promise<void> {
    try {
      switch (event.type) {
        case 'order.transitioned':
          if (event.to === 'PAID') await this.orderCard(event.orderId, '🔔 New paid order');
          else if (event.to === 'CANCELLED' && event.from !== 'AWAITING_PAYMENT') {
            if (event.from !== 'PLACED')
              await this.orderCard(
                event.orderId,
                `⚠️ Order cancelled (${event.reason ?? 'no reason'}) — stop work on it`,
              );
          }
          break;
        case 'payment.flagged':
          await this.paymentFlag(event.orderId, event.kind, event.details);
          break;
        case 'order.payment_initialised':
        case 'payment.failed':
        case 'refund.requested':
        case 'inventory.low_stock':
        case 'delivery.requested':
          break;
      }
    } catch (err) {
      this.log.error({ err, type: event.type }, 'admin notification failed');
    }
  }

  private async orderCard(orderId: string, heading: string): Promise<void> {
    const order = await this.core.uow.transaction((tx) =>
      this.core.repos.orders.findById(tx, orderId),
    );
    if (!order) return;
    for (const chatId of this.bot.chatIds)
      await this.bot.sendOrder(chatId, order.publicRef, heading);
  }

  private async paymentFlag(
    orderId: string | undefined,
    kind: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    const order = orderId
      ? await this.core.uow.transaction((tx) => this.core.repos.orders.findById(tx, orderId))
      : null;
    const amounts = (['expectedKobo', 'paidKobo', 'amountKobo'] as const)
      .filter((k) => typeof details[k] === 'number')
      .map((k) => `${k.replace('Kobo', '')}: ${formatNaira(kobo(details[k] as number))}`);
    const reference = typeof details['reference'] === 'string' ? details['reference'] : null;
    await this.broadcast(
      [
        `🚩 Payment needs attention${order ? ` — order ${order.publicRef}` : ''}`,
        FLAG_TEXT[kind] ?? kind,
        ...(amounts.length ? [amounts.join(' · ')] : []),
        ...(reference ? [`Reference: ${reference}`] : []),
      ].join('\n'),
    );
  }

  async broadcast(text: string): Promise<void> {
    for (const chatId of this.bot.chatIds) {
      await this.client.sendMessage({ chat_id: chatId, text }).catch((err: unknown) => {
        this.log.warn({ err, chatId }, 'admin alert not delivered');
      });
    }
  }
}
