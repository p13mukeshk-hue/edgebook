CREATE TABLE zerodha_position_seeds (
  user_id uuid NOT NULL,
  broker_connection_id uuid NOT NULL,
  position_key text NOT NULL,
  trade_date date NOT NULL,
  opening_quantity bigint NOT NULL,
  multiplier numeric(18, 8) NOT NULL CHECK (multiplier > 0),
  verified_through timestamptz NOT NULL,
  PRIMARY KEY (broker_connection_id, position_key, trade_date),
  FOREIGN KEY (user_id, broker_connection_id)
    REFERENCES broker_connections (user_id, id) ON DELETE CASCADE
);

-- A permanently purged journal row must not be recreated by replaying fills.
CREATE TABLE zerodha_trade_tombstones (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  broker_connection_id uuid NOT NULL,
  external_trade_key text NOT NULL,
  purged_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, broker_connection_id, external_trade_key)
);

CREATE FUNCTION preserve_zerodha_trade_tombstone()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.broker_connection_id IS NOT NULL AND OLD.external_trade_key IS NOT NULL
     AND EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id) THEN
    INSERT INTO zerodha_trade_tombstones (user_id, broker_connection_id, external_trade_key)
    VALUES (OLD.user_id, OLD.broker_connection_id, OLD.external_trade_key)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER trades_preserve_zerodha_tombstone
AFTER DELETE ON trades FOR EACH ROW
WHEN (OLD.source_system = 'zerodha' AND OLD.ingestion_method = 'api')
EXECUTE FUNCTION preserve_zerodha_trade_tombstone();
