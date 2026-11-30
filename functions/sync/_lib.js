// SIM Sync: a small, self-hosted replacement for DIM Sync, running as Cloudflare Pages
// Functions under /sync/*. It speaks the same API as DIM's server (api.destinyitemmanager.com)
// for the parts SIM uses, so SIM's existing sync code works unchanged.
//
// Storage is a Cloudflare D1 (SQLite) database bound as DB, one row per tag, loadout, search
// etc., so every change is applied on its own and reads always see the latest data.
// (The first version stored whole profiles in Workers KV, whose reads can be up to a minute
// stale; anything still there is copied into D1 the first time each person signs in.)
//
// Who you are is proven by your Bungie.net login: /sync/auth/token checks the Bungie access
// token with Bungie, then issues a SIM Sync token listing the Destiny profiles you own.

/** Pages that may call SIM Sync besides the site itself (the local install). */
const EXTRA_ORIGINS = ['https://localhost:8080'];

const TOKEN_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const MAX_SEARCHES = 500;

export class HttpError extends Error {
  constructor(status, error, message) {
    super(message);
    this.status = status;
    this.error = error;
  }
}

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function corsHeaders(request) {
  const origin = request.headers.get('Origin');
  if (!origin || !(origin === new URL(request.url).origin || EXTRA_ORIGINS.includes(origin))) {
    return {};
  }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key, X-DIM-Version',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export async function readBody(request, maxBytes = 256 * 1024) {
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new HttpError(413, 'TooLarge', 'Request is too large');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'BadRequest', 'Request body is not JSON');
  }
}

export function destinyVersionOf(value) {
  return Number(value) === 1 ? 1 : 2;
}

// ---- Database --------------------------------------------------------------------------------

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users (
     bungie_id TEXT PRIMARY KEY,
     settings TEXT NOT NULL DEFAULT '{}',
     kv_copied INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS loadouts (
     platform_id TEXT NOT NULL, dv INTEGER NOT NULL, id TEXT NOT NULL,
     bungie_id TEXT NOT NULL, data TEXT NOT NULL,
     PRIMARY KEY (platform_id, dv, id))`,
  `CREATE TABLE IF NOT EXISTS tags (
     platform_id TEXT NOT NULL, dv INTEGER NOT NULL, item_id TEXT NOT NULL,
     bungie_id TEXT NOT NULL, data TEXT NOT NULL,
     PRIMARY KEY (platform_id, dv, item_id))`,
  `CREATE TABLE IF NOT EXISTS hash_tags (
     bungie_id TEXT NOT NULL, hash INTEGER NOT NULL, data TEXT NOT NULL,
     PRIMARY KEY (bungie_id, hash))`,
  `CREATE TABLE IF NOT EXISTS triumphs (
     platform_id TEXT NOT NULL, record_hash INTEGER NOT NULL, bungie_id TEXT NOT NULL,
     PRIMARY KEY (platform_id, record_hash))`,
  `CREATE TABLE IF NOT EXISTS searches (
     bungie_id TEXT NOT NULL, dv INTEGER NOT NULL, type INTEGER NOT NULL, query TEXT NOT NULL,
     usage_count INTEGER NOT NULL, saved INTEGER NOT NULL, last_usage INTEGER NOT NULL,
     PRIMARY KEY (bungie_id, dv, type, query))`,
  `CREATE INDEX IF NOT EXISTS loadouts_by_user ON loadouts (bungie_id)`,
  `CREATE INDEX IF NOT EXISTS tags_by_user ON tags (bungie_id)`,
  `CREATE INDEX IF NOT EXISTS triumphs_by_user ON triumphs (bungie_id)`,
];

let schemaReady;
export function ensureSchema(env) {
  schemaReady ??= env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql))).catch((e) => {
    schemaReady = undefined;
    throw e;
  });
  return schemaReady;
}

/** Run a list of prepared statements (D1 limits how many go in one batch). */
export async function runAll(env, statements) {
  for (let i = 0; i < statements.length; i += 50) {
    await env.DB.batch(statements.slice(i, i + 50));
  }
}

// ---- Sign-in tokens (HMAC-signed JWTs) -------------------------------------------------------

const encoder = new TextEncoder();

function base64Url(bytes) {
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

async function signingKey(env) {
  // Keep the key from the first version, so people stay signed in
  let secret = (await env.DB.prepare(`SELECT value FROM config WHERE key = 'jwt-secret'`).first())
    ?.value;
  if (!secret) {
    const candidate =
      (await env.SYNC?.get('config:jwt-secret')) ??
      base64Url(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare(`INSERT OR IGNORE INTO config (key, value) VALUES ('jwt-secret', ?)`)
      .bind(candidate)
      .run();
    secret = (await env.DB.prepare(`SELECT value FROM config WHERE key = 'jwt-secret'`).first())
      .value;
  }
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function issueToken(env, bungieMembershipId, profileIds) {
  const header = base64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = base64Url(
    encoder.encode(
      JSON.stringify({
        sub: bungieMembershipId,
        profileIds,
        exp: Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_SECONDS,
      }),
    ),
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    await signingKey(env),
    encoder.encode(`${header}.${payload}`),
  );
  return {
    accessToken: `${header}.${payload}.${base64Url(new Uint8Array(signature))}`,
    expiresInSeconds: TOKEN_LIFETIME_SECONDS,
  };
}

/** The signed-in user ({ sub, profileIds }), or a 401. Also brings over any old KV data. */
export async function requireUser(request, env) {
  const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '');
  const parts = match?.[1].split('.');
  if (parts?.length === 3) {
    let payload;
    try {
      const valid = await crypto.subtle.verify(
        'HMAC',
        await signingKey(env),
        fromBase64Url(parts[2]),
        encoder.encode(`${parts[0]}.${parts[1]}`),
      );
      const decoded = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
      if (valid && decoded.exp > Date.now() / 1000 && typeof decoded.sub === 'string') {
        payload = decoded;
      }
    } catch {}
    if (payload) {
      await copyFromKv(env, payload);
      return payload;
    }
  }
  throw new HttpError(401, 'Unauthorized', 'Sign in to SIM Sync again');
}

/** Make sure a Destiny profile belongs to the signed-in user. */
export function checkProfile(user, platformMembershipId) {
  if (!user.profileIds.includes(String(platformMembershipId))) {
    throw new HttpError(
      403,
      'NotYourProfile',
      'That Destiny profile is not on your Bungie account',
    );
  }
}

// ---- Reading ---------------------------------------------------------------------------------

const parseRows = (result) => result.results.map((row) => JSON.parse(row.data));

export async function getSettings(env, bungieId) {
  const row = await env.DB.prepare(`SELECT settings FROM users WHERE bungie_id = ?`)
    .bind(bungieId)
    .first();
  return row ? JSON.parse(row.settings) : {};
}

export async function getLoadouts(env, platformId, dv) {
  return parseRows(
    await env.DB.prepare(`SELECT data FROM loadouts WHERE platform_id = ? AND dv = ?`)
      .bind(platformId, dv)
      .all(),
  );
}

export async function getTags(env, platformId, dv) {
  return parseRows(
    await env.DB.prepare(`SELECT data FROM tags WHERE platform_id = ? AND dv = ?`)
      .bind(platformId, dv)
      .all(),
  );
}

export async function getHashTags(env, bungieId) {
  return parseRows(
    await env.DB.prepare(`SELECT data FROM hash_tags WHERE bungie_id = ?`).bind(bungieId).all(),
  );
}

export async function getTriumphs(env, platformId) {
  const result = await env.DB.prepare(`SELECT record_hash FROM triumphs WHERE platform_id = ?`)
    .bind(platformId)
    .all();
  return result.results.map((row) => row.record_hash);
}

export async function getSearches(env, bungieId, dv) {
  const result = await env.DB.prepare(
    `SELECT query, type, usage_count, saved, last_usage FROM searches WHERE bungie_id = ? AND dv = ?`,
  )
    .bind(bungieId, dv)
    .all();
  return result.results.map((row) => ({
    query: row.query,
    type: row.type,
    usageCount: row.usage_count,
    saved: Boolean(row.saved),
    lastUsage: row.last_usage,
  }));
}

// ---- Writing ---------------------------------------------------------------------------------

/** Merge an item tag/notes update; null or empty values clear a field. Returns undefined if nothing is left. */
export function mergeAnnotation(existing, payload) {
  const out = { ...existing };
  for (const [key, value] of Object.entries(payload)) {
    if (value === null || value === undefined || value === '') {
      delete out[key];
    } else {
      out[key] = value;
    }
  }
  if (!out.tag) {
    delete out.v;
  }
  return out.tag || out.notes ? out : undefined;
}

export function isValidLoadout(loadout) {
  return (
    loadout &&
    typeof loadout.id === 'string' &&
    loadout.id.length > 0 &&
    loadout.id.length < 100 &&
    typeof loadout.name === 'string' &&
    Array.isArray(loadout.equipped) &&
    Array.isArray(loadout.unequipped) &&
    JSON.stringify(loadout).length < 64 * 1024
  );
}

export async function mergeSettings(env, bungieId, changes) {
  const settings = { ...(await getSettings(env, bungieId)), ...changes };
  await env.DB.prepare(
    `INSERT INTO users (bungie_id, settings) VALUES (?, ?)
     ON CONFLICT (bungie_id) DO UPDATE SET settings = excluded.settings`,
  )
    .bind(bungieId, JSON.stringify(settings))
    .run();
}

export function putLoadout(env, bungieId, platformId, dv, loadout) {
  return env.DB.prepare(
    `INSERT INTO loadouts (platform_id, dv, id, bungie_id, data) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (platform_id, dv, id) DO UPDATE SET data = excluded.data`,
  ).bind(platformId, dv, loadout.id, bungieId, JSON.stringify(loadout));
}

export function deleteLoadout(env, platformId, dv, id) {
  return env.DB.prepare(`DELETE FROM loadouts WHERE platform_id = ? AND dv = ? AND id = ?`).bind(
    platformId,
    dv,
    id,
  );
}

export async function updateTag(env, bungieId, platformId, dv, payload) {
  const row = await env.DB.prepare(
    `SELECT data FROM tags WHERE platform_id = ? AND dv = ? AND item_id = ?`,
  )
    .bind(platformId, dv, payload.id)
    .first();
  const merged = mergeAnnotation(row ? JSON.parse(row.data) : {}, payload);
  await (
    merged
      ? env.DB.prepare(
          `INSERT INTO tags (platform_id, dv, item_id, bungie_id, data) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (platform_id, dv, item_id) DO UPDATE SET data = excluded.data`,
        ).bind(platformId, dv, payload.id, bungieId, JSON.stringify(merged))
      : env.DB.prepare(`DELETE FROM tags WHERE platform_id = ? AND dv = ? AND item_id = ?`).bind(
          platformId,
          dv,
          payload.id,
        )
  ).run();
  return Boolean(merged);
}

export function deleteTag(env, platformId, dv, itemId) {
  return env.DB.prepare(`DELETE FROM tags WHERE platform_id = ? AND dv = ? AND item_id = ?`).bind(
    platformId,
    dv,
    itemId,
  );
}

export async function updateHashTag(env, bungieId, payload) {
  const hash = Number(payload.hash);
  const row = await env.DB.prepare(`SELECT data FROM hash_tags WHERE bungie_id = ? AND hash = ?`)
    .bind(bungieId, hash)
    .first();
  const merged = mergeAnnotation(row ? JSON.parse(row.data) : {}, payload);
  await (
    merged
      ? env.DB.prepare(
          `INSERT INTO hash_tags (bungie_id, hash, data) VALUES (?, ?, ?)
           ON CONFLICT (bungie_id, hash) DO UPDATE SET data = excluded.data`,
        ).bind(bungieId, hash, JSON.stringify(merged))
      : env.DB.prepare(`DELETE FROM hash_tags WHERE bungie_id = ? AND hash = ?`).bind(
          bungieId,
          hash,
        )
  ).run();
  return Boolean(merged);
}

export function setTriumph(env, bungieId, platformId, recordHash, tracked) {
  return tracked
    ? env.DB.prepare(
        `INSERT OR IGNORE INTO triumphs (platform_id, record_hash, bungie_id) VALUES (?, ?, ?)`,
      ).bind(platformId, Number(recordHash), bungieId)
    : env.DB.prepare(`DELETE FROM triumphs WHERE platform_id = ? AND record_hash = ?`).bind(
        platformId,
        Number(recordHash),
      );
}

/** Record a search being used, saved, or imported. */
export function upsertSearch(env, bungieId, dv, { query, type = 1 }, { used, saved, imported }) {
  if (imported) {
    return env.DB.prepare(
      `INSERT INTO searches (bungie_id, dv, type, query, usage_count, saved, last_usage)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bungie_id, dv, type, query) DO UPDATE SET
         usage_count = max(usage_count, excluded.usage_count),
         saved = max(saved, excluded.saved),
         last_usage = max(last_usage, excluded.last_usage)`,
    ).bind(
      bungieId,
      dv,
      type,
      query,
      imported.usageCount ?? 1,
      imported.saved ? 1 : 0,
      imported.lastUsage ?? 0,
    );
  }
  if (used) {
    return env.DB.prepare(
      `INSERT INTO searches (bungie_id, dv, type, query, usage_count, saved, last_usage)
       VALUES (?, ?, ?, ?, 1, 0, ?)
       ON CONFLICT (bungie_id, dv, type, query) DO UPDATE SET
         usage_count = usage_count + 1, last_usage = excluded.last_usage`,
    ).bind(bungieId, dv, type, query, Date.now());
  }
  return env.DB.prepare(
    `INSERT INTO searches (bungie_id, dv, type, query, usage_count, saved, last_usage)
     VALUES (?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (bungie_id, dv, type, query) DO UPDATE SET saved = excluded.saved`,
  ).bind(bungieId, dv, type, query, saved ? 1 : 0, Date.now());
}

export function deleteSearch(env, bungieId, dv, { query, type = 1 }) {
  return env.DB.prepare(
    `DELETE FROM searches WHERE bungie_id = ? AND dv = ? AND type = ? AND query = ?`,
  ).bind(bungieId, dv, type, query);
}

/** Keep the search history bounded: drop the least recently used unsaved searches. */
export function trimSearches(env, bungieId, dv) {
  return env.DB.prepare(
    `DELETE FROM searches WHERE bungie_id = ?1 AND dv = ?2 AND saved = 0 AND rowid NOT IN (
       SELECT rowid FROM searches WHERE bungie_id = ?1 AND dv = ?2
       ORDER BY saved DESC, last_usage DESC LIMIT ${MAX_SEARCHES})`,
  ).bind(bungieId, dv);
}

// ---- One-time copy from the first version's KV storage --------------------------------------

async function copyFromKv(env, user) {
  if (!env.SYNC) {
    return;
  }
  const row = await env.DB.prepare(`SELECT kv_copied FROM users WHERE bungie_id = ?`)
    .bind(user.sub)
    .first();
  if (row?.kv_copied) {
    return;
  }

  const statements = [];
  // Existing D1 rows win (INSERT OR IGNORE); KV only fills in what's missing
  const old = await env.SYNC.get(`user:${user.sub}`, 'json');
  if (old) {
    const settings = { ...(old.settings ?? {}), ...(await getSettings(env, user.sub)) };
    statements.push(
      env.DB.prepare(
        `INSERT INTO users (bungie_id, settings) VALUES (?, ?)
         ON CONFLICT (bungie_id) DO UPDATE SET settings = excluded.settings`,
      ).bind(user.sub, JSON.stringify(settings)),
    );
    for (const annotation of Object.values(old.itemHashTags ?? {})) {
      statements.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO hash_tags (bungie_id, hash, data) VALUES (?, ?, ?)`,
        ).bind(user.sub, Number(annotation.hash), JSON.stringify(annotation)),
      );
    }
    for (const [dv, searches] of Object.entries(old.searches ?? {})) {
      for (const search of searches) {
        statements.push(
          upsertSearch(env, user.sub, destinyVersionOf(dv), search, { imported: search }),
        );
      }
    }
  }
  // Look up every profile directly (not via the user record's list, in case that was lost)
  for (const platformId of user.profileIds) {
    for (const dv of [1, 2]) {
      const profile = await env.SYNC.get(`profile:${platformId}:${dv}`, 'json');
      if (!profile) {
        continue;
      }
      for (const loadout of Object.values(profile.loadouts ?? {})) {
        if (isValidLoadout(loadout)) {
          statements.push(
            env.DB.prepare(
              `INSERT OR IGNORE INTO loadouts (platform_id, dv, id, bungie_id, data) VALUES (?, ?, ?, ?, ?)`,
            ).bind(platformId, dv, loadout.id, user.sub, JSON.stringify(loadout)),
          );
        }
      }
      for (const annotation of Object.values(profile.tags ?? {})) {
        statements.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO tags (platform_id, dv, item_id, bungie_id, data) VALUES (?, ?, ?, ?, ?)`,
          ).bind(platformId, dv, annotation.id, user.sub, JSON.stringify(annotation)),
        );
      }
      for (const recordHash of profile.triumphs ?? []) {
        statements.push(setTriumph(env, user.sub, platformId, recordHash, true));
      }
    }
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO users (bungie_id, kv_copied) VALUES (?, 1)
       ON CONFLICT (bungie_id) DO UPDATE SET kv_copied = 1`,
    ).bind(user.sub),
  );
  await runAll(env, statements);
}
