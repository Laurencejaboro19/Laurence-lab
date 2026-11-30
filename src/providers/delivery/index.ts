/**
 * Builds the one delivery partner from configuration. Order logic only ever
 * sees the DeliveryProvider port, so changing partner is a new file here plus
 * one case below.
 */
import type { Env } from '../../config/env.js';
import type { KitchenConfig } from '../../config/kitchen.js';
import type { DeliveryProvider } from '../../core/ports/index.js';

import { KwikDeliveryProvider } from './kwik.js';
import { ManualDeliveryProvider } from './manual.js';
import { MockDeliveryProvider } from './mock.js';

export function createDeliveryProvider(
  env: Pick<
    Env,
    | 'DELIVERY_PROVIDER'
    | 'DELIVERY_WEBHOOK_SECRET'
    | 'KWIK_BASE_URL'
    | 'KWIK_DOMAIN_NAME'
    | 'KWIK_EMAIL'
    | 'KWIK_PASSWORD'
  >,
  kitchen: KitchenConfig,
  brand: string,
): DeliveryProvider {
  if (env.DELIVERY_PROVIDER === 'manual') return new ManualDeliveryProvider();
  if (!kitchen.point || !kitchen.address || !kitchen.phone) {
    throw new Error(
      `DELIVERY_PROVIDER=${env.DELIVERY_PROVIDER} needs KITCHEN_ADDRESS, KITCHEN_PHONE, KITCHEN_LATITUDE and KITCHEN_LONGITUDE`,
    );
  }
  if (env.DELIVERY_PROVIDER === 'mock') {
    return new MockDeliveryProvider(kitchen.point, env.DELIVERY_WEBHOOK_SECRET || undefined);
  }
  if (!env.KWIK_BASE_URL || !env.KWIK_DOMAIN_NAME || !env.KWIK_EMAIL || !env.KWIK_PASSWORD) {
    throw new Error(
      'DELIVERY_PROVIDER=kwik needs KWIK_BASE_URL, KWIK_DOMAIN_NAME, KWIK_EMAIL and KWIK_PASSWORD',
    );
  }
  return new KwikDeliveryProvider({
    baseUrl: env.KWIK_BASE_URL,
    domainName: env.KWIK_DOMAIN_NAME,
    email: env.KWIK_EMAIL,
    password: env.KWIK_PASSWORD,
    kitchen: { name: brand, address: kitchen.address, phone: kitchen.phone, point: kitchen.point },
    webhookSecret: env.DELIVERY_WEBHOOK_SECRET,
  });
}
