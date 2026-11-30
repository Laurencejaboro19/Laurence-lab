/**
 * The Kwik adapter against a scripted fetch. This pins OUR side of the contract
 * (what we send, how we read answers, status mapping, webhook authentication);
 * it cannot prove Kwik's side — see the header of src/providers/delivery/kwik.ts.
 */
import { describe, expect, it } from 'vitest';

import { KwikDeliveryProvider, mapKwikStatus } from '../../src/providers/delivery/kwik.js';

interface Call {
  path: string;
  method: string;
  body: Record<string, unknown>;
}

function scripted(answers: Record<string, (call: Call, n: number) => unknown>) {
  const calls: Call[] = [];
  const counts: Record<string, number> = {};
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : Object.fromEntries(url.searchParams.entries());
    const call = { path: url.pathname, method: init?.method ?? 'GET', body };
    calls.push(call);
    counts[url.pathname] = (counts[url.pathname] ?? 0) + 1;
    const answer = answers[url.pathname]?.(call, counts[url.pathname]!) ?? {
      status: 404,
      message: 'not scripted',
    };
    return Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const ok = (data: unknown) => ({ status: 200, message: 'Successful', data });
const login = () =>
  ok({ access_token: 'tok-1', vendor_details: { vendor_id: 77, user_id: 5, card_id: 9 } });

const make = (fetchImpl: typeof fetch) =>
  new KwikDeliveryProvider({
    baseUrl: 'https://kwik.test',
    domainName: 'app-test.kwik.delivery',
    email: 'owner@example.com',
    password: 'not-a-real-password',
    kitchen: {
      name: 'Laurence Lab',
      address: '1 Kitchen Road, Benin City',
      phone: '+2348050000000',
      point: { latitude: 6.39, longitude: 5.6 },
    },
    webhookSecret: 'hook-secret',
    fetchImpl,
  });

describe('Kwik delivery adapter', () => {
  it('quotes in kobo from the bill breakdown, with the kitchen as the pickup', async () => {
    const { calls, fetchImpl } = scripted({
      '/vendor_login': login,
      '/send_payment_for_task': () => ok({ per_task_cost: '1450', total_service_charge: 0 }),
      '/get_bill_breakdown': () => ok({ NET_PAYABLE_AMOUNT: '1500.50' }),
    });
    const quote = await make(fetchImpl).quote({
      dropoff: { latitude: 6.4, longitude: 5.61 },
      addressText: 'Hall 3, UNIBEN',
    });
    expect(quote.feeKobo).toBe(150_050);
    const estimate = calls.find((c) => c.path === '/send_payment_for_task')!.body;
    expect(estimate['access_token']).toBe('tok-1');
    expect(estimate['vendor_id']).toBe(77);
    expect(estimate['is_cod_job']).toBe(0);
    expect((estimate['pickups'] as { address: string }[])[0]!.address).toContain('Kitchen Road');
    expect((estimate['deliveries'] as { latitude: number }[])[0]!.latitude).toBe(6.4);
    expect(calls.find((c) => c.path === '/get_bill_breakdown')!.body['amount']).toBe(1450);
  });

  it('refuses to quote or book without a GPS pin', async () => {
    const { fetchImpl } = scripted({ '/vendor_login': login });
    await expect(
      make(fetchImpl).quote({ dropoff: null, addressText: 'somewhere' }),
    ).rejects.toThrow(/GPS pin/);
  });

  it('books a delivery, returns Kwik’s order id and tracking link, logs in once', async () => {
    const { calls, fetchImpl } = scripted({
      '/vendor_login': login,
      '/send_payment_for_task': () => ok({ per_task_cost: 1200 }),
      '/get_bill_breakdown': () => ok({}),
      '/create_task_via_vendor': () =>
        ok({
          unique_order_id: 'KW-555',
          pickups: [{ job_id: 1, result_tracking_link: 'https://track.kwik.test/p' }],
          deliveries: [{ job_id: 2, result_tracking_link: 'https://track.kwik.test/d' }],
        }),
    });
    const kwik = make(fetchImpl);
    const input = {
      orderId: 'o-1',
      orderRef: 'LL-ABCDE',
      dropoff: { latitude: 6.4, longitude: 5.61 },
      addressText: 'Hall 3, UNIBEN',
      customerName: 'Aruya',
      customerPhone: '+2348031234567',
    };
    const booked = await kwik.createTask(input);
    expect(booked).toEqual({
      externalId: 'KW-555',
      status: 'requested',
      trackingUrl: 'https://track.kwik.test/d',
      chargedKobo: 120_000,
    });
    const create = calls.find((c) => c.path === '/create_task_via_vendor')!.body;
    expect(create['amount']).toBe(1200);
    expect(create['delivery_instruction']).toContain('LL-ABCDE');
    expect((create['deliveries'] as { phone: string }[])[0]!.phone).toBe('+2348031234567');
    await kwik.createTask(input);
    expect(calls.filter((c) => c.path === '/vendor_login')).toHaveLength(1);
  });

  it('logs in again when Kwik says the token is no longer valid', async () => {
    const { calls, fetchImpl } = scripted({
      '/vendor_login': login,
      '/send_payment_for_task': (_c, n) =>
        n === 1 ? { status: 101, message: 'Invalid access token' } : ok({ per_task_cost: 900 }),
      '/get_bill_breakdown': () => ok({ PAYABLE_AMOUNT: 900 }),
    });
    const quote = await make(fetchImpl).quote({
      dropoff: { latitude: 6.4, longitude: 5.61 },
      addressText: null,
    });
    expect(quote.feeKobo).toBe(90_000);
    expect(calls.filter((c) => c.path === '/vendor_login')).toHaveLength(2);
  });

  it('surfaces a Kwik error as a failed booking (so the caller retries with backoff)', async () => {
    const { fetchImpl } = scripted({
      '/vendor_login': login,
      '/send_payment_for_task': () => ({ status: 404, message: 'No vehicle available' }),
    });
    await expect(
      make(fetchImpl).createTask({
        orderId: 'o-1',
        orderRef: 'LL-ABCDE',
        dropoff: { latitude: 6.4, longitude: 5.61 },
        addressText: null,
        customerName: 'Aruya',
        customerPhone: '+2348031234567',
      }),
    ).rejects.toThrow('No vehicle available');
  });

  it('reads status and rider from the two jobs, and cancels both', async () => {
    const { calls, fetchImpl } = scripted({
      '/vendor_login': login,
      '/view_task_by_relationship_id': () =>
        ok([
          { job_id: 11, job_type: 0, job_status: 2 },
          {
            job_id: 12,
            job_type: 1,
            job_status: 1,
            fleet_name: 'Osas',
            fleet_phone: '+2348030000001',
            result_tracking_link: 'https://track.kwik.test/d',
          },
        ]),
      '/cancel_vendor_task': () => ok({}),
    });
    const kwik = make(fetchImpl);
    expect(await kwik.getStatus('KW-555')).toEqual({
      status: 'in_transit',
      riderName: 'Osas',
      riderPhone: '+2348030000001',
      trackingUrl: 'https://track.kwik.test/d',
    });
    await kwik.cancelTask('KW-555', 'order cancelled');
    const cancel = calls.find((c) => c.path === '/cancel_vendor_task')!.body;
    expect(cancel['job_id']).toBe('11,12');
    expect(cancel['job_status']).toBe(9);
  });

  it('maps Kwik job statuses onto our delivery states', () => {
    expect(mapKwikStatus(6, 6)).toBe('requested');
    expect(mapKwikStatus(8, 6)).toBe('requested');
    expect(mapKwikStatus(0, 6)).toBe('assigned');
    expect(mapKwikStatus(7, 0)).toBe('assigned');
    expect(mapKwikStatus(2, 0)).toBe('picked_up');
    expect(mapKwikStatus(2, 4)).toBe('in_transit');
    expect(mapKwikStatus(2, 2)).toBe('delivered');
    expect(mapKwikStatus(3, 6)).toBe('failed');
    expect(mapKwikStatus(2, 9)).toBe('cancelled');
  });

  it('accepts webhooks only with the shared secret and reads one job per callback', () => {
    const kwik = make(scripted({}).fetchImpl);
    const none = { rawBody: Buffer.alloc(0), headers: {}, query: {} };
    expect(kwik.verifyWebhook(none)).toBe(false);
    expect(kwik.verifyWebhook({ ...none, query: { token: 'nope' } })).toBe(false);
    expect(kwik.verifyWebhook({ ...none, query: { token: 'hook-secret' } })).toBe(true);
    expect(kwik.verifyWebhook({ ...none, headers: { 'x-webhook-token': 'hook-secret' } })).toBe(
      true,
    );
    expect(kwik.parseWebhook({ nothing: true })).toBeNull();
    expect(
      kwik.parseWebhook({
        unique_order_id: 'KW-555',
        job_type: 0,
        job_status: 7,
        fleet_name: 'Osas',
      }),
    ).toEqual({ externalId: 'KW-555', status: 'assigned', riderName: 'Osas', eventId: 'p:7' });
    expect(
      kwik.parseWebhook({ unique_order_id: 'KW-555', job_type: 1, job_status: 1 }),
    ).toMatchObject({ status: 'in_transit', eventId: 'd:1' });
    expect(
      kwik.parseWebhook({ unique_order_id: 'KW-555', job_type: 1, job_status: 2 }),
    ).toMatchObject({ status: 'delivered' });
  });
});
