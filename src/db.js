import pg from 'pg';

// Le credenziali arrivano dalle variabili standard PGHOST, PGUSER, PGPASSWORD, PGDATABASE.
export const pool = new pg.Pool({ max: 15, connectionTimeoutMillis: 10000, statement_timeout: 15000 });
pool.on('error', (err) => console.error('Connessione al database persa:', err.message));

export const query = async (sql, params) => (await pool.query(sql, params)).rows;

export async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(async (sql, params) => (await client.query(sql, params)).rows);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function migrate() {
  await transaction((q) => q(`
    SET LOCAL statement_timeout = 0;
    CREATE TABLE IF NOT EXISTS users (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      email text NOT NULL UNIQUE,
      nickname text NOT NULL,
      password_hash text NOT NULL,
      is_admin boolean NOT NULL DEFAULT false,
      text_size text NOT NULL DEFAULT 'medium',
      chat_background text NOT NULL DEFAULT 'default',
      locked_until timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS users_nickname_key ON users (lower(nickname));

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash text PRIMARY KEY,
      user_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
      expires_at timestamptz NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);

    CREATE TABLE IF NOT EXISTS login_failures (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
      ip text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS login_failures_user_ip ON login_failures (user_id, ip);

    CREATE TABLE IF NOT EXISTS friendships (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      requester_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
      addressee_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
      accepted boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      CHECK (requester_id <> addressee_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS friendships_pair
      ON friendships (least(requester_id, addressee_id), greatest(requester_id, addressee_id));

    CREATE TABLE IF NOT EXISTS messages (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      sender_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
      recipient_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
      body text NOT NULL DEFAULT '',
      media_key text,
      media_name text,
      media_type text,
      media_size bigint NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      read_at timestamptz
    );
    -- owner_id: valorizzato solo nei messaggi importati, visibili al solo proprietario.
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS uid uuid NOT NULL DEFAULT gen_random_uuid();
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS owner_id integer REFERENCES users ON DELETE CASCADE;
    CREATE INDEX IF NOT EXISTS messages_pair_time
      ON messages (least(sender_id, recipient_id), greatest(sender_id, recipient_id), created_at, id);
    CREATE INDEX IF NOT EXISTS messages_owner ON messages (owner_id) WHERE owner_id IS NOT NULL;
    DROP INDEX IF EXISTS messages_pair;
  `));
}
