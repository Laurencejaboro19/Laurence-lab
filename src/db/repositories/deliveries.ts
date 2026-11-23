import { kobo, type Kobo } from '../../core/domain/money.js';
import type {
  DeliveryProviderName,
  DeliveryRepository,
  DeliveryStatus,
  DeliveryTask,
  Tx,
} from '../../core/ports/index.js';
import { pgOf } from '../client.js';

interface TaskRow {
  id: string;
  order_id: string;
  provider: DeliveryProviderName;
  external_id: string | null;
  status: DeliveryStatus;
  quote_kobo: string | null;
  charged_kobo: string | null;
  rider_name: string | null;
  rider_phone: string | null;
  tracking_url: string | null;
  failure_reason: string | null;
  attempt: number;
  next_attempt_at: Date | null;
  escalated_at: Date | null;
}

const COLS = `id, order_id, provider, external_id, status, quote_kobo, charged_kobo, rider_name,
  rider_phone, tracking_url, failure_reason, attempt, next_attempt_at, escalated_at`;

const money = (v: string | null): Kobo | null => (v === null ? null : kobo(v));

const taskOf = (r: TaskRow): DeliveryTask => ({
  id: r.id,
  orderId: r.order_id,
  provider: r.provider,
  externalId: r.external_id,
  status: r.status,
  quoteKobo: money(r.quote_kobo),
  chargedKobo: money(r.charged_kobo),
  riderName: r.rider_name,
  riderPhone: r.rider_phone,
  trackingUrl: r.tracking_url,
  failureReason: r.failure_reason,
  attempt: r.attempt,
  nextAttemptAt: r.next_attempt_at,
  escalatedAt: r.escalated_at,
});

const COLUMN: Record<string, string> = {
  externalId: 'external_id',
  status: 'status',
  chargedKobo: 'charged_kobo',
  riderName: 'rider_name',
  riderPhone: 'rider_phone',
  trackingUrl: 'tracking_url',
  failureReason: 'failure_reason',
  attempt: 'attempt',
  nextAttemptAt: 'next_attempt_at',
  escalatedAt: 'escalated_at',
};

export class PgDeliveryRepository implements DeliveryRepository {
  async create(
    tx: Tx,
    input: {
      orderId: string;
      provider: DeliveryProviderName;
      quoteKobo: Kobo | null;
      nextAttemptAt: Date;
    },
  ): Promise<DeliveryTask> {
    const r = await pgOf(tx).query<TaskRow>(
      `INSERT INTO app.delivery_tasks (order_id, provider, quote_kobo, next_attempt_at)
       VALUES ($1, $2, $3, $4) RETURNING ${COLS}`,
      [input.orderId, input.provider, input.quoteKobo, input.nextAttemptAt],
    );
    return taskOf(r.rows[0]!);
  }

  async findLatestForOrder(tx: Tx, orderId: string): Promise<DeliveryTask | null> {
    const r = await pgOf(tx).query<TaskRow>(
      `SELECT ${COLS} FROM app.delivery_tasks WHERE order_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [orderId],
    );
    return r.rows[0] ? taskOf(r.rows[0]) : null;
  }

  async lockForUpdate(tx: Tx, id: string): Promise<DeliveryTask | null> {
    const r = await pgOf(tx).query<TaskRow>(
      `SELECT ${COLS} FROM app.delivery_tasks WHERE id = $1 FOR UPDATE`,
      [id],
    );
    return r.rows[0] ? taskOf(r.rows[0]) : null;
  }

  async lockByExternalId(
    tx: Tx,
    provider: DeliveryProviderName,
    externalId: string,
  ): Promise<DeliveryTask | null> {
    const r = await pgOf(tx).query<TaskRow>(
      `SELECT ${COLS} FROM app.delivery_tasks WHERE provider = $1 AND external_id = $2 FOR UPDATE`,
      [provider, externalId],
    );
    return r.rows[0] ? taskOf(r.rows[0]) : null;
  }

  async update(
    tx: Tx,
    id: string,
    patch: Parameters<DeliveryRepository['update']>[2],
  ): Promise<DeliveryTask> {
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const [key, value] of Object.entries(patch)) {
      const column = COLUMN[key];
      if (!column) continue;
      values.push(value);
      sets.push(`${column} = $${String(values.length)}`);
    }
    const r = await pgOf(tx).query<TaskRow>(
      `UPDATE app.delivery_tasks SET ${sets.length ? sets.join(', ') : 'updated_at = now()'}
       WHERE id = $1 RETURNING ${COLS}`,
      values,
    );
    if (!r.rows[0]) throw new Error(`delivery task ${id} not found`);
    return taskOf(r.rows[0]);
  }

  async recordEvent(
    tx: Tx,
    input: { taskId: string; externalEventId: string; status: DeliveryStatus; payload?: unknown },
  ): Promise<boolean> {
    const r = await pgOf(tx).query(
      `INSERT INTO app.delivery_events (task_id, external_event_id, status, payload)
       VALUES ($1, $2, $3, $4) ON CONFLICT (task_id, external_event_id) DO NOTHING`,
      [
        input.taskId,
        input.externalEventId,
        input.status,
        input.payload === undefined ? null : JSON.stringify(input.payload),
      ],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async listDueForBooking(tx: Tx, now: Date, limit: number): Promise<DeliveryTask[]> {
    const r = await pgOf(tx).query<TaskRow>(
      `SELECT ${COLS} FROM app.delivery_tasks
       WHERE external_id IS NULL AND status = 'requested' AND next_attempt_at <= $1
       ORDER BY next_attempt_at LIMIT $2`,
      [now, limit],
    );
    return r.rows.map(taskOf);
  }

  async listInFlight(
    tx: Tx,
    provider: DeliveryProviderName,
    quietSince: Date,
    limit: number,
  ): Promise<DeliveryTask[]> {
    const r = await pgOf(tx).query<TaskRow>(
      `SELECT ${COLS} FROM app.delivery_tasks
       WHERE provider = $1 AND external_id IS NOT NULL AND updated_at <= $2
         AND status IN ('requested', 'assigned', 'picked_up', 'in_transit')
       ORDER BY updated_at LIMIT $3`,
      [provider, quietSince, limit],
    );
    return r.rows.map(taskOf);
  }
}
