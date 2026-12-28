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

export const migrate = () => transaction((q) => q(`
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
  -- auth_salt NULL: account precedente alla cifratura, aggiornato al primo login.
  -- private_key e recovery_key contengono la chiave privata cifrata nel browser.
  ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_salt text;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS public_key text;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS private_key text;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_key text;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS temporary_password boolean NOT NULL DEFAULT false;

  -- Privacy: comparire nelle ricerche parziali e far sapere agli altri quando si legge.
  ALTER TABLE users ADD COLUMN IF NOT EXISTS searchable boolean NOT NULL DEFAULT true;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS read_receipts boolean NOT NULL DEFAULT true;

  CREATE TABLE IF NOT EXISTS server_secret (id boolean PRIMARY KEY DEFAULT true CHECK (id), value text NOT NULL);
  INSERT INTO server_secret (value) VALUES (gen_random_uuid()::text || gen_random_uuid()::text) ON CONFLICT DO NOTHING;

  -- Impostazioni modificabili dal pannello di amministrazione (una sola riga).
  CREATE TABLE IF NOT EXISTS server_settings (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    registration_open boolean NOT NULL DEFAULT true
  );
  INSERT INTO server_settings DEFAULT VALUES ON CONFLICT DO NOTHING;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash text PRIMARY KEY,
    user_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);

  -- Notifiche push: chiavi con cui il server si identifica e un'iscrizione per sessione.
  ALTER TABLE server_settings ADD COLUMN IF NOT EXISTS push_public_key text;
  ALTER TABLE server_settings ADD COLUMN IF NOT EXISTS push_private_key text;
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    session text PRIMARY KEY REFERENCES sessions ON DELETE CASCADE,
    endpoint text NOT NULL UNIQUE,
    contact text NOT NULL
  );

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

  -- Richieste già viste nella rubrica: non generano più notifiche. Quelle precedenti a questa colonna contano come viste.
  ALTER TABLE friendships ADD COLUMN IF NOT EXISTS seen boolean NOT NULL DEFAULT true;
  ALTER TABLE friendships ALTER COLUMN seen SET DEFAULT false;

  -- user_a e user_b solo per le chat a due. epoch: versione della chiave in uso.
  CREATE TABLE IF NOT EXISTS conversations (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_a integer REFERENCES users ON DELETE CASCADE,
    user_b integer REFERENCES users ON DELETE CASCADE,
    epoch integer NOT NULL DEFAULT 0,
    rekey_needed boolean NOT NULL DEFAULT true,
    name text,
    name_epoch integer,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((user_a IS NULL AND user_b IS NULL) OR user_a < user_b),
    UNIQUE (user_a, user_b)
  );
  CREATE TABLE IF NOT EXISTS conversation_members (
    conversation_id integer NOT NULL REFERENCES conversations ON DELETE CASCADE,
    user_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
    is_admin boolean NOT NULL DEFAULT false,
    joined_epoch integer NOT NULL DEFAULT 0,
    joined_at timestamptz NOT NULL DEFAULT now(),
    last_read_id integer NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, user_id)
  );
  -- Chat eliminata "solo per me": i messaggi condivisi fino a questo id non sono più visibili.
  ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS cleared_id integer NOT NULL DEFAULT 0;
  -- last_read_id serve solo a chi legge, per contare i non letti. shared_read_id è ciò che vedono gli altri:
  -- resta fermo per chi ha disattivato le conferme di lettura.
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'conversation_members' AND column_name = 'shared_read_id') THEN
      ALTER TABLE conversation_members ADD COLUMN shared_read_id integer NOT NULL DEFAULT 0;
      UPDATE conversation_members SET shared_read_id = last_read_id;
    END IF;
  END $$;
  CREATE INDEX IF NOT EXISTS conversation_members_user ON conversation_members (user_id);
  -- La chiave della chat, cifrata una volta per ogni membro.
  CREATE TABLE IF NOT EXISTS conversation_keys (
    conversation_id integer NOT NULL REFERENCES conversations ON DELETE CASCADE,
    epoch integer NOT NULL,
    user_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
    wrapped text NOT NULL,
    sender_id integer,
    sender_key text NOT NULL,
    PRIMARY KEY (conversation_id, epoch, user_id)
  );
  -- Se chi ha creato la chiave elimina l'account, resta solo la chiave: serve agli altri per i vecchi messaggi.
  ALTER TABLE conversation_keys ALTER COLUMN sender_id DROP NOT NULL;
  UPDATE conversation_keys SET sender_id = NULL WHERE sender_id NOT IN (SELECT id FROM users);
  ALTER TABLE conversation_keys DROP CONSTRAINT IF EXISTS conversation_keys_sender;
  ALTER TABLE conversation_keys ADD CONSTRAINT conversation_keys_sender
    FOREIGN KEY (sender_id) REFERENCES users ON DELETE SET NULL;

  CREATE TABLE IF NOT EXISTS messages (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    sender_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
    body text NOT NULL DEFAULT '',
    media_key text,
    media_name text,
    media_type text,
    media_size bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  -- owner_id: valorizzato solo nei messaggi importati, visibili al solo proprietario.
  -- ciphertext NULL: messaggio precedente alla cifratura, ancora leggibile in body.
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS uid uuid NOT NULL DEFAULT gen_random_uuid();
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS owner_id integer REFERENCES users ON DELETE CASCADE;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS conversation_id integer REFERENCES conversations ON DELETE CASCADE;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS epoch integer NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS ciphertext text;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at timestamptz;

  -- Aggiornamento dalle versioni senza cifratura né gruppi.
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'recipient_id') THEN
      INSERT INTO conversations (user_a, user_b)
        SELECT least(sender_id, recipient_id), greatest(sender_id, recipient_id) FROM messages
        UNION SELECT least(requester_id, addressee_id), greatest(requester_id, addressee_id) FROM friendships WHERE accepted
        ON CONFLICT DO NOTHING;
      UPDATE messages m SET conversation_id = c.id FROM conversations c
        WHERE c.user_a = least(m.sender_id, m.recipient_id) AND c.user_b = greatest(m.sender_id, m.recipient_id);
      INSERT INTO conversation_members (conversation_id, user_id, last_read_id)
        SELECT c.id, u.id, coalesce((SELECT max(m.id) FROM messages m WHERE m.conversation_id = c.id
          AND m.recipient_id = u.id AND m.read_at IS NOT NULL AND m.owner_id IS NULL), 0)
        FROM conversations c JOIN users u ON u.id IN (c.user_a, c.user_b)
        ON CONFLICT DO NOTHING;
      UPDATE conversation_members SET shared_read_id = last_read_id;
      ALTER TABLE messages DROP COLUMN recipient_id, DROP COLUMN read_at;
    END IF;
  END $$;
  ALTER TABLE messages ALTER COLUMN conversation_id SET NOT NULL;
  CREATE INDEX IF NOT EXISTS messages_time ON messages (conversation_id, created_at, id);
  CREATE UNIQUE INDEX IF NOT EXISTS messages_uid ON messages (conversation_id, uid) WHERE owner_id IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS messages_owner_uid ON messages (owner_id, conversation_id, uid) WHERE owner_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender_id);

  -- File caricati e non ancora collegati a un messaggio.
  CREATE TABLE IF NOT EXISTS uploads (
    key text PRIMARY KEY,
    user_id integer NOT NULL REFERENCES users ON DELETE CASCADE,
    size bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
`));
