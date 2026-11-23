/**
 * The one kitchen. This system is a single restaurant with a single menu, not a
 * marketplace: there is no restaurant table and no restaurant id on carts or
 * orders. Where an outside system needs an id for "the merchant" (delivery
 * partner references, logs), it is this constant and nothing else.
 *
 * The pickup point for every delivery is the kitchen's own address, held in
 * configuration — never per order.
 */
import type { GeoPoint } from '../core/channel/types.js';

import type { Env } from './env.js';

export const KITCHEN_ID = 'laurence-lab';

export interface KitchenConfig {
  id: typeof KITCHEN_ID;
  /** Street address riders collect from. */
  address: string;
  /** Phone the rider calls at pickup (any Nigerian format; providers get E.164). */
  phone: string;
  /** GPS pin of the kitchen; required by API-driven delivery providers. */
  point: GeoPoint | null;
}

export function kitchenFromEnv(
  env: Pick<Env, 'KITCHEN_ADDRESS' | 'KITCHEN_PHONE' | 'KITCHEN_LATITUDE' | 'KITCHEN_LONGITUDE'>,
): KitchenConfig {
  const point =
    env.KITCHEN_LATITUDE !== undefined && env.KITCHEN_LONGITUDE !== undefined
      ? { latitude: env.KITCHEN_LATITUDE, longitude: env.KITCHEN_LONGITUDE }
      : null;
  return { id: KITCHEN_ID, address: env.KITCHEN_ADDRESS, phone: env.KITCHEN_PHONE, point };
}
