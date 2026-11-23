/**
 * The periodic sweep: everything that must happen even if no webhook arrives.
 *
 *   expire     unpaid orders past their payment window (stock released, customer told)
 *   reconcile  payments still "initialised" — heals a missed Paystack webhook
 *   replay     provider events recorded but never processed (crash after the 200)
 *   refunds    pending refunds are sent to Paystack
 *   delivery   bookings due for another attempt; deliveries we have not heard from
 *
 * One function, two callers: the long-running process runs it on a timer
 * (main.ts), the serverless host piggybacks it on incoming webhooks and a daily
 * cron (http/serverless.ts). Each step is independent: one failing is logged
 * and the rest still run.
 */
import type { Core } from '../core/index.js';

import type { Logger } from './background.js';

export async function maintenance(core: Core, log: Logger): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  const step = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      result[name] = await fn();
    } catch (err) {
      result[name] = 'error';
      log.error({ err, step: name }, 'maintenance step failed');
    }
  };
  await step('expired', () => core.uow.transaction((tx) => core.orders.expireOverdue(tx, 50)));
  await step('reconciled', () => core.payments.reconcilePending(2, 25));
  await step('replayed', () => core.payments.replayUnprocessedEvents(30, 25));
  await step('refundsSent', async () => {
    const refunds = await core.uow.transaction((tx) =>
      core.repos.payments.listRefunds(tx, { status: ['pending'], limit: 10 }),
    );
    for (const r of refunds) {
      await core.payments.executeRefund(r.id, { type: 'system', id: 'maintenance' });
    }
    return refunds.length;
  });
  await step('deliveryBookings', () => core.delivery.retryDue(20));
  await step('deliveryPolled', () => core.delivery.pollInFlight(120, 20));
  log.info(result, 'maintenance sweep');
  return result;
}
