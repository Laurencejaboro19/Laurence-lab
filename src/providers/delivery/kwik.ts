/**
 * Kwik Delivery (Nigeria) behind the DeliveryProvider port.
 *
 * STATUS: written from Kwik's public API reference (apikwik.docs.apiary.io) as
 * mirrored by the open-source `kwik-node` wrapper and integrations published on
 * GitHub, checked 2026-11-23. It has NOT been run against Kwik's sandbox — there
 * is no Kwik account behind this repository — and Kwik serves Lagos, Abuja and
 * Ibadan, not Benin City. Treat the request/response field names below as the
 * first thing to verify with a test account before switching DELIVERY_PROVIDER
 * to "kwik". Everything else (retries, tracking, status mapping, notifications)
 * is provider-neutral and covered by tests against the mock partner.
 *
 *   POST /vendor_login                   domain_name, email, password, api_login=1 → access_token, vendor_details
 *   POST /send_payment_for_task          pickups[], deliveries[], vehicle_id …      → per_task_cost, total_service_charge
 *   POST /get_bill_breakdown             amount=per_task_cost …                     → payable amount (NGN)
 *   POST /create_task_via_vendor         same shape + amount                        → unique_order_id, job ids, tracking link
 *   GET  /view_task_by_relationship_id   unique_order_id                            → jobs with job_status, rider
 *   POST /cancel_vendor_task             job_id="<pickup>,<delivery>", job_status=9
 *
 * Kwik job_status: 0 upcoming · 1 started · 2 ended · 3 failed · 4 arrived ·
 * 6 unassigned · 7 accepted · 8 declined · 9 cancelled · 10 deleted.
 * Kwik's reference documents no webhook signature, so callbacks are accepted
 * only with our own shared secret (?token=… on the URL we register) and
 * polling getStatus remains the source of truth.
 */
import type { GeoPoint } from '../../core/channel/types.js';
import { kobo, type Kobo } from '../../core/domain/money.js';
import type {
  DeliveryProvider,
  DeliveryQuote,
  DeliveryStatus,
  DeliveryUpdate,
} from '../../core/ports/index.js';

import { secretMatches } from './shared.js';

export interface KwikOptions {
  baseUrl: string;
  /** Kwik "domain name" of the account, e.g. app.kwik.delivery (live) or app-test.kwik.delivery. */
  domainName: string;
  email: string;
  password: string;
  kitchen: { name: string; address: string; phone: string; point: GeoPoint };
  /** Shared secret we put on the callback URL given to Kwik; empty = webhooks refused. */
  webhookSecret?: string;
  /** 0 = motorcycle (Kwik's vehicle sizes: 0 bike, 1 small car, 2 medium car, 3 truck). */
  vehicleId?: number;
  /** How Kwik bills us for the task. 524288 = charge the merchant account (wallet/invoice). */
  paymentMethod?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface KwikEnvelope {
  status?: number;
  message?: string;
  data?: unknown;
}

type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : undefined;
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

export class KwikError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = 'KwikError';
  }
}

/** Pickup and delivery job statuses → our delivery status. Exported for tests. */
export function mapKwikStatus(
  pickup: number | undefined,
  delivery: number | undefined,
): DeliveryStatus {
  if (delivery === 2) return 'delivered';
  if (delivery === 3 || pickup === 3) return 'failed';
  if (delivery === 9 || delivery === 10 || pickup === 9 || pickup === 10) return 'cancelled';
  if (pickup === 2) return delivery === 1 || delivery === 4 ? 'in_transit' : 'picked_up';
  if (pickup === 0 || pickup === 1 || pickup === 4 || pickup === 7) return 'assigned';
  return 'requested'; // 6 unassigned, 8 declined (Kwik re-assigns), or not reported yet
}

export class KwikDeliveryProvider implements DeliveryProvider {
  readonly name = 'kwik';
  readonly quotesLive = true;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private session: { token: string; vendorId: unknown; userId: unknown; at: number } | null = null;

  constructor(private readonly opts: KwikOptions) {
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  // --- transport ---------------------------------------------------------------

  private async request(method: 'GET' | 'POST', path: string, body: Json): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);
    try {
      const base = this.opts.baseUrl.replace(/\/$/, '');
      const query =
        method === 'GET'
          ? `?${new URLSearchParams(
              Object.entries(body).map(([k, v]): [string, string] => [k, String(v)]),
            ).toString()}`
          : '';
      const res = await this.fetchImpl(`${base}${path}${query}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => ({}))) as KwikEnvelope;
      const code = json.status ?? res.status;
      if (!res.ok || code !== 200) {
        throw new KwikError(json.message ?? `Kwik answered HTTP ${String(res.status)}`, code);
      }
      return json.data;
    } finally {
      clearTimeout(timer);
    }
  }

  private async login(): Promise<NonNullable<KwikDeliveryProvider['session']>> {
    const data = obj(
      await this.request('POST', '/vendor_login', {
        domain_name: this.opts.domainName,
        email: this.opts.email,
        password: this.opts.password,
        api_login: 1,
      }),
    );
    const token = str(data['access_token']);
    if (!token) throw new KwikError('Kwik login returned no access token', 101);
    const vendor = obj(data['vendor_details']);
    this.session = {
      token,
      vendorId: vendor['vendor_id'],
      userId: vendor['user_id'] ?? 1,
      at: Date.now(),
    };
    return this.session;
  }

  /** Runs `fn` with a session; logs in again once if Kwik says the token is no longer valid (101). */
  private async authed<T>(
    fn: (s: NonNullable<KwikDeliveryProvider['session']>) => Promise<T>,
  ): Promise<T> {
    const fresh = this.session && Date.now() - this.session.at < 6 * 3_600_000;
    const session = fresh && this.session ? this.session : await this.login();
    try {
      return await fn(session);
    } catch (err) {
      if (err instanceof KwikError && err.code === 101) return fn(await this.login());
      throw err;
    }
  }

  // --- request building ----------------------------------------------------------

  private taskBody(
    s: NonNullable<KwikDeliveryProvider['session']>,
    drop: { address: string; point: GeoPoint; name: string; phone: string; note?: string },
  ): Json {
    const { kitchen } = this.opts;
    const time = new Date().toISOString().slice(0, 19).replace('T', ' ');
    return {
      access_token: s.token,
      domain_name: this.opts.domainName,
      vendor_id: s.vendorId,
      user_id: s.userId,
      timezone: -60, // minutes from UTC as Kwik writes them for WAT
      custom_field_template: 'pricing-template',
      pickup_custom_field_template: 'pricing-template',
      form_id: 2,
      is_multiple_tasks: 1,
      layout_type: 0,
      has_pickup: 1,
      has_delivery: 1,
      auto_assignment: 1,
      vehicle_id: this.opts.vehicleId ?? 0,
      is_cod_job: 0, // the customer has already paid us through Paystack
      parcel_amount: 0,
      is_loader_required: 0,
      loaders_amount: 0,
      loaders_count: 0,
      delivery_instruction: drop.note ?? '',
      delivery_images: '',
      pickups: [
        {
          address: kitchen.address,
          name: kitchen.name,
          phone: kitchen.phone,
          latitude: kitchen.point.latitude,
          longitude: kitchen.point.longitude,
          time,
        },
      ],
      deliveries: [
        {
          address: drop.address,
          name: drop.name,
          phone: drop.phone,
          latitude: drop.point.latitude,
          longitude: drop.point.longitude,
          time,
          has_return_task: false,
          is_package_insured: 0,
        },
      ],
    };
  }

  /** Kwik prices in two calls: the per-task cost, then the bill for it. Returns naira figures. */
  private async price(
    s: NonNullable<KwikDeliveryProvider['session']>,
    task: Json,
  ): Promise<{ estimate: Json; payableNaira: number }> {
    const estimate = obj(
      await this.request('POST', '/send_payment_for_task', { ...task, payment_method: 32 }),
    );
    const perTask = num(estimate['per_task_cost']);
    if (perTask === undefined) throw new KwikError('Kwik returned no per_task_cost', 404);
    const bill = obj(
      await this.request('POST', '/get_bill_breakdown', {
        access_token: s.token,
        domain_name: this.opts.domainName,
        user_id: s.userId,
        form_id: 2,
        benefit_type: null,
        promo_value: null,
        credits: 0,
        amount: perTask,
        insurance_amount: estimate['insurance_amount'] ?? 0,
        total_no_of_tasks: estimate['total_no_of_tasks'] ?? 1,
        total_service_charge: estimate['total_service_charge'] ?? 0,
        vehicle_id: task['vehicle_id'],
        is_cod_job: 0,
        is_loader_required: 0,
        pickups: task['pickups'],
        deliveries: task['deliveries'],
      }),
    );
    const payable =
      num(bill['NET_PAYABLE_AMOUNT']) ??
      num(bill['PAYABLE_AMOUNT']) ??
      num(bill['ACTUAL_AMOUNT']) ??
      num(bill['DELIVERY_CHARGE']) ??
      perTask;
    return { estimate, payableNaira: payable };
  }

  private static requirePoint(dropoff: GeoPoint | null): GeoPoint {
    if (!dropoff) throw new KwikError('Kwik needs a GPS pin for the delivery address', 100);
    return dropoff;
  }

  // --- DeliveryProvider ------------------------------------------------------------

  async quote(input: {
    dropoff: GeoPoint | null;
    addressText: string | null;
  }): Promise<DeliveryQuote> {
    const point = KwikDeliveryProvider.requirePoint(input.dropoff);
    return this.authed(async (s) => {
      const task = this.taskBody(s, {
        address: input.addressText ?? 'Pinned location',
        point,
        name: 'Customer',
        phone: this.opts.kitchen.phone,
      });
      const { payableNaira } = await this.price(s, task);
      return { feeKobo: kobo(Math.round(payableNaira * 100)), etaMinutes: 30 };
    });
  }

  async createTask(input: {
    orderId: string;
    orderRef: string;
    dropoff: GeoPoint | null;
    addressText: string | null;
    customerName: string;
    customerPhone: string;
    note?: string;
  }): Promise<{
    externalId: string;
    status: 'requested' | 'assigned';
    trackingUrl?: string;
    chargedKobo?: Kobo;
  }> {
    const point = KwikDeliveryProvider.requirePoint(input.dropoff);
    return this.authed(async (s) => {
      const task = this.taskBody(s, {
        address: input.addressText ?? 'Pinned location',
        point,
        name: input.customerName,
        phone: input.customerPhone,
        note: `Order ${input.orderRef}${input.note ? ` — ${input.note}` : ''}`,
      });
      const { estimate, payableNaira } = await this.price(s, task);
      const data = obj(
        await this.request('POST', '/create_task_via_vendor', {
          ...task,
          payment_method: this.opts.paymentMethod ?? 524288,
          amount: payableNaira,
          delivery_charge: payableNaira,
          insurance_amount: estimate['insurance_amount'] ?? 0,
          total_no_of_tasks: estimate['total_no_of_tasks'] ?? 1,
          total_service_charge: estimate['total_service_charge'] ?? 0,
          fleet_id: '',
          team_id: '',
          pickup_delivery_relationship: 0,
          is_task_otp_required: 0,
        }),
      );
      const externalId = str(data['unique_order_id']);
      if (!externalId) throw new KwikError('Kwik created no unique_order_id', 404);
      const firstOf = (key: string): Json => obj((data[key] as unknown[] | undefined)?.[0]);
      const trackingUrl =
        str(firstOf('deliveries')['result_tracking_link']) ??
        str(firstOf('pickups')['result_tracking_link']);
      return {
        externalId,
        status: 'requested',
        ...(trackingUrl ? { trackingUrl } : {}),
        chargedKobo: kobo(Math.round(payableNaira * 100)),
      };
    });
  }

  private async jobs(externalId: string): Promise<{ pickup: Json; delivery: Json }> {
    const data = await this.authed((s) =>
      this.request('GET', '/view_task_by_relationship_id', {
        access_token: s.token,
        unique_order_id: externalId,
      }),
    );
    const list = (
      Array.isArray(data) ? data : ((obj(data)['orders'] ?? obj(data)['jobs'] ?? []) as unknown[])
    ).map(obj);
    const pickup = list.find((j) => num(j['job_type']) === 0) ?? list[0] ?? {};
    const delivery = list.find((j) => num(j['job_type']) === 1) ?? list[list.length - 1] ?? {};
    return { pickup, delivery };
  }

  async getStatus(externalId: string): Promise<Omit<DeliveryUpdate, 'externalId' | 'eventId'>> {
    const { pickup, delivery } = await this.jobs(externalId);
    return KwikDeliveryProvider.updateFrom(pickup, delivery);
  }

  private static updateFrom(pickup: Json, delivery: Json): Omit<DeliveryUpdate, 'externalId'> {
    const riderName = str(delivery['fleet_name']) ?? str(pickup['fleet_name']);
    const riderPhone = str(delivery['fleet_phone']) ?? str(pickup['fleet_phone']);
    const trackingUrl =
      str(delivery['result_tracking_link']) ??
      str(delivery['tracking_link']) ??
      str(pickup['result_tracking_link']);
    return {
      status: mapKwikStatus(num(pickup['job_status']), num(delivery['job_status'])),
      ...(riderName ? { riderName } : {}),
      ...(riderPhone ? { riderPhone } : {}),
      ...(trackingUrl ? { trackingUrl } : {}),
    };
  }

  async cancelTask(externalId: string, _reason: string): Promise<void> {
    const { pickup, delivery } = await this.jobs(externalId);
    const jobIds = [str(pickup['job_id']), str(delivery['job_id'])].filter(Boolean).join(',');
    if (!jobIds) throw new KwikError(`Kwik has no jobs for ${externalId}`, 404);
    await this.authed((s) =>
      this.request('POST', '/cancel_vendor_task', {
        access_token: s.token,
        domain_name: this.opts.domainName,
        vendor_id: s.vendorId,
        job_id: jobIds,
        job_status: 9,
      }),
    );
  }

  verifyWebhook(input: {
    headers: Record<string, string | undefined>;
    query: Record<string, string | undefined>;
  }): boolean {
    const secret = this.opts.webhookSecret ?? '';
    return (
      secretMatches(input.query['token'], secret) ||
      secretMatches(input.headers['x-webhook-token'], secret)
    );
  }

  parseWebhook(payload: unknown): DeliveryUpdate | null {
    const p = obj(payload);
    const externalId = str(p['unique_order_id']);
    const status = num(p['job_status']);
    if (!externalId || status === undefined) return null;
    const isDelivery = num(p['job_type']) === 1;
    // One job per callback: read it as the pickup or the delivery leg and leave the other unknown.
    const update = KwikDeliveryProvider.updateFrom(isDelivery ? {} : p, isDelivery ? p : {});
    // A delivery leg that has merely started means the parcel is already on board.
    const onBoard = isDelivery && (status === 1 || status === 4);
    return {
      externalId,
      ...update,
      status: onBoard ? 'in_transit' : update.status,
      eventId: `${isDelivery ? 'd' : 'p'}:${String(status)}`,
    };
  }
}
