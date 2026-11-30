/**
 * Proactive customer notifications on every order status change. Subscribes to
 * domain events (in-process bus now; pg-boss in phase 7 — same handler) and
 * sends through whichever channel the customer used, skipping identities that
 * blocked us.
 */
import type { OutboundMessage } from '../core/channel/types.js';
import { t, type CopyKey } from '../core/conversation/copy.js';
import { formatNaira } from '../core/domain/money.js';
import type { Core } from '../core/index.js';
import type { ChannelIdentity as StoredIdentity, DomainEvent, Order } from '../core/ports/index.js';
import type { Logger } from '../jobs/background.js';

import type { ChannelDispatcher } from './dispatcher.js';

export class CustomerNotifier {
  constructor(
    private readonly core: Core,
    private readonly dispatcher: ChannelDispatcher,
    private readonly log: Logger,
  ) {}

  /** Wire this to the event bus. */
  async onEvent(event: DomainEvent): Promise<void> {
    try {
      if (event.type === 'order.transitioned')
        await this.onTransition(event.orderId, event.to, event.reason);
      else if (event.type === 'payment.failed') await this.onPaymentFailed(event.orderId);
      else if (event.type === 'delivery.updated') {
        // Pickup and later steps are announced by the order transition they cause.
        if (event.status === 'requested' || event.status === 'assigned')
          await this.onDelivery(event.orderId, event.status === 'assigned');
      } else if (event.type === 'delivery.problem' && event.tellCustomer) {
        await this.simple(
          event.orderId,
          event.kind === 'booking_failed' || event.kind === 'no_rider'
            ? 'delivery_delay'
            : 'delivery_issue',
        );
      }
    } catch (err) {
      this.log.error({ err, event }, 'notification failed');
    }
  }

  private async onTransition(orderId: string, to: Order['status'], reason?: string): Promise<void> {
    const data = await this.core.uow.transaction(async (tx) => {
      const order = await this.core.repos.orders.findById(tx, orderId);
      if (!order) return null;
      const customer = await this.core.repos.customers.findById(tx, order.customerId);
      const identities = await this.core.repos.customers.identitiesOf(tx, order.customerId);
      const refunded = ['REFUNDED', 'PARTIALLY_REFUNDED'].includes(to)
        ? await this.core.repos.payments.sumRefundedKobo(tx, orderId)
        : null;
      const payment =
        to === 'PAID' ? await this.core.repos.payments.findSuccessfulForOrder(tx, orderId) : null;
      const delivery = to === 'DISPATCHED' ? await this.core.delivery.forOrder(tx, orderId) : null;
      return {
        payment,
        delivery,
        order,
        lang: customer?.language ?? ('en' as const),
        identities: identities.filter((i) => !i.unreachableAt),
        refunded,
      };
    });
    if (!data) return;
    const { order, lang } = data;
    const etaMinutes = order.etaMinutes ?? 30;
    const vars = {
      ref: order.publicRef,
      eta: etaMinutes,
      reason: reason ?? '',
      amount: data.refunded !== null ? formatNaira(data.refunded) : '',
    };
    // The PAID message doubles as the receipt: items, total, payment reference, estimate.
    const receipt =
      to === 'PAID'
        ? {
            lines: order.items
              .map(
                (i) =>
                  `• ${String(i.quantity)} × ${i.nameSnapshot} — ${formatNaira(i.lineTotalKobo)}`,
              )
              .join('\n'),
            delivery:
              order.fulfilment === 'delivery'
                ? t(lang, 'receipt_delivery', { fee: formatNaira(order.deliveryFeeKobo) })
                : '',
            total: formatNaira(data.payment?.paidAmountKobo ?? order.totalKobo),
            reference: data.payment?.reference ?? '',
            eta: t(
              lang,
              order.fulfilment === 'delivery' ? 'receipt_eta_delivery' : 'receipt_eta_pickup',
              { eta: etaMinutes },
            ),
          }
        : {};
    let key: CopyKey | null = null;
    switch (to) {
      case 'PAID':
        key = 'paid';
        break;
      case 'ACCEPTED':
        key = 'accepted';
        break;
      case 'PREPARING':
        key = 'preparing';
        break;
      case 'READY':
        key = order.fulfilment === 'pickup' ? 'ready_pickup' : 'ready';
        break;
      case 'DISPATCHED':
        key = data.delivery?.riderName ? 'dispatched_rider' : 'dispatched';
        break;
      case 'DELIVERED':
        key = 'delivered';
        break;
      case 'REJECTED':
        key = 'rejected';
        break;
      case 'EXPIRED':
        key = 'expired';
        break;
      case 'REFUNDED':
        key = 'refunded';
        break;
      case 'PARTIALLY_REFUNDED':
        key = 'partially_refunded';
        break;
      case 'CANCELLED':
        // Customer-initiated cancellations are confirmed inline by the engine; staff ones notify here.
        if (reason === 'customer requested' || reason === 'payment_init_failed') return;
        key = 'cancelled_notice';
        break;
      case 'PLACED':
      case 'AWAITING_PAYMENT':
        return;
    }
    const track = data.delivery?.trackingUrl
      ? `\n${t(lang, 'track_line', { url: data.delivery.trackingUrl })}`
      : '';
    const body = `${t(lang, key, {
      ...vars,
      ...receipt,
      rider: data.delivery?.riderName ?? '',
      phone: data.delivery?.riderPhone ?? '',
      refund: order.paidAt
        ? t(lang, 'refunded', { amount: formatNaira(order.totalKobo), ref: order.publicRef })
        : '',
    }).replace(' ()', '')}${track}`;
    const message: OutboundMessage = {
      kind: 'text',
      body: { text: body, bold: [order.publicRef] },
    };
    await this.send(data.identities, message);
  }

  /** A declined payment: say so once and offer a fresh link while the order is still open. */
  private async onPaymentFailed(orderId: string): Promise<void> {
    const data = await this.core.uow.transaction(async (tx) => {
      const order = await this.core.repos.orders.findById(tx, orderId);
      if (order?.status !== 'AWAITING_PAYMENT') return null;
      const customer = await this.core.repos.customers.findById(tx, order.customerId);
      const identities = await this.core.repos.customers.identitiesOf(tx, order.customerId);
      return {
        order,
        lang: customer?.language ?? ('en' as const),
        identities: identities.filter((i) => !i.unreachableAt),
      };
    });
    if (!data) return;
    await this.send(data.identities, {
      kind: 'buttons',
      body: {
        text: t(data.lang, 'payment_failed', { ref: data.order.publicRef }),
        bold: [data.order.publicRef],
      },
      choices: [{ label: t(data.lang, 'pay_again'), actionId: `order:pay:${data.order.id}` }],
    });
  }

  /** A rider was booked or assigned: name, phone and the tracking link when the partner gave them. */
  private async onDelivery(orderId: string, assigned: boolean): Promise<void> {
    const data = await this.audience(orderId);
    if (!data) return;
    const task = await this.core.uow.transaction((tx) => this.core.delivery.forOrder(tx, orderId));
    if (!task) return;
    // "Booked" is only worth a message when it comes with something to tap.
    if (!assigned && !task.trackingUrl) return;
    const ref = data.order.publicRef;
    const head =
      assigned && task.riderName
        ? t(data.lang, 'rider_assigned', {
            ref,
            rider: task.riderName,
            phone: task.riderPhone ?? '',
          }).replace(' ()', '')
        : t(data.lang, 'delivery_booked', { ref });
    const track = task.trackingUrl
      ? `\n${t(data.lang, 'track_line', { url: task.trackingUrl })}`
      : '';
    await this.send(data.identities, {
      kind: 'text',
      body: { text: `${head}${track}`, bold: [ref] },
    });
  }

  private async simple(orderId: string, key: CopyKey): Promise<void> {
    const data = await this.audience(orderId);
    if (!data) return;
    await this.send(data.identities, {
      kind: 'text',
      body: {
        text: t(data.lang, key, { ref: data.order.publicRef }),
        bold: [data.order.publicRef],
      },
    });
  }

  private async audience(
    orderId: string,
  ): Promise<{ order: Order; lang: 'en' | 'pcm'; identities: StoredIdentity[] } | null> {
    return this.core.uow.transaction(async (tx) => {
      const order = await this.core.repos.orders.findById(tx, orderId);
      if (!order) return null;
      const customer = await this.core.repos.customers.findById(tx, order.customerId);
      const identities = await this.core.repos.customers.identitiesOf(tx, order.customerId);
      return {
        order,
        lang: customer?.language ?? 'en',
        identities: identities.filter((i) => !i.unreachableAt),
      };
    });
  }

  private async send(identities: StoredIdentity[], message: OutboundMessage): Promise<void> {
    for (const identity of identities) {
      const adapter = this.dispatcher.adapterFor(identity.channel);
      if (!adapter) continue;
      await this.dispatcher.deliver(
        adapter,
        {
          channel: identity.channel,
          externalUserId: identity.externalUserId,
          externalChatId: identity.externalChatId,
          ...(identity.handle ? { handle: identity.handle } : {}),
        },
        [message],
      );
    }
  }
}
