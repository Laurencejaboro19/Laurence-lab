/**
 * POST /webhooks/delivery/:provider
 *
 * 1. match    the :provider segment must be the configured partner (404 otherwise)
 * 2. verify   DeliveryProvider.verifyWebhook over the RAW body, headers and query
 *             (signature or shared secret, constant time) → 401 before any parsing
 * 3. apply    in the background: DeliveryService.applyUpdate dedupes on the
 *             partner's event id, moves the order and notifies the customer
 * 4. 200      at once; partners retry on anything else
 *
 * Request logging is switched down for this route because some partners can
 * only authenticate with a token on the URL, and URLs are logged at info level.
 */
import type { FastifyInstance } from 'fastify';

import type { BackgroundRunner } from '../../../jobs/background.js';

const single = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined;

export function registerDeliveryWebhook(
  app: FastifyInstance,
  opts: { background: BackgroundRunner },
): void {
  app.register(
    (scope, _o, done) => {
      scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, cb) => {
        cb(null, body);
      });
      scope.post<{
        Body: Buffer;
        Params: { provider: string };
        Querystring: Record<string, unknown>;
      }>(
        '/delivery/:provider',
        { logLevel: 'warn', config: { rateLimit: { max: 600, timeWindow: '1 minute' } } },
        async (req, reply) => {
          const delivery = app.core.delivery;
          if (req.params.provider !== delivery.provider.name) {
            return reply.status(404).send({ ok: false });
          }
          const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
          const headers: Record<string, string | undefined> = {};
          for (const [k, v] of Object.entries(req.headers)) headers[k] = single(v);
          const query: Record<string, string | undefined> = {};
          for (const [k, v] of Object.entries(req.query)) query[k] = single(v);
          // REVIEW: authenticity. Nothing is parsed or stored before this passes.
          if (!delivery.provider.verifyWebhook({ rawBody: raw, headers, query })) {
            req.log.warn({ ip: req.ip }, 'delivery webhook: not authenticated');
            return reply.status(401).send({ ok: false });
          }
          let payload: unknown;
          try {
            payload = JSON.parse(raw.toString('utf8'));
          } catch {
            return reply.status(400).send({ ok: false });
          }
          const update = delivery.provider.parseWebhook(payload);
          if (!update) return reply.status(200).send({ ok: true, ignored: true });
          opts.background.run(`delivery:${update.externalId}:${update.status}`, () =>
            delivery.applyUpdate(update, payload),
          );
          return reply.status(200).send({ ok: true });
        },
      );
      done();
    },
    { prefix: '/webhooks' },
  );
}
