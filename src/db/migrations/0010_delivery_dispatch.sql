-- 0010: delivery partner integration.
--
-- delivery_tasks (0003) already holds one row per booking with a partner. Two
-- things were missing for booking over an API:
--   * a retry schedule, so a paid order whose booking failed is tried again
--     with backoff instead of being dropped (next_attempt_at), and a marker
--     for "the kitchen has been told this one is stuck" (escalated_at);
--   * somewhere to keep the fee the partner quoted for a cart, so the total
--     the customer confirms is the total Paystack is asked for.
ALTER TABLE app.delivery_tasks
  ADD COLUMN next_attempt_at timestamptz,
  ADD COLUMN escalated_at    timestamptz;

-- Bookings still to be made (no partner id yet), oldest due first.
CREATE INDEX delivery_tasks_due_idx ON app.delivery_tasks (next_attempt_at)
  WHERE external_id IS NULL AND status = 'requested';

ALTER TABLE app.carts
  ADD COLUMN delivery_quote_kobo bigint CHECK (delivery_quote_kobo >= 0),
  ADD COLUMN delivery_quoted_at  timestamptz,
  ADD CONSTRAINT delivery_quote_is_dated
    CHECK ((delivery_quote_kobo IS NULL) = (delivery_quoted_at IS NULL));
