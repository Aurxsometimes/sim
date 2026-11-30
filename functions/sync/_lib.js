// SIM Sync: a small, self-hosted replacement for DIM Sync, running as Cloudflare Pages
// Functions under /sync/*. It speaks the same API as DIM's server (api.destinyitemmanager.com)
// for the parts SIM uses, so SIM's existing sync code works unchanged.
//
// Storage (the SYNC KV namespace):
//   user:<bungieMembershipId>            settings, item hash tags, searches, list of profiles
//   profile:<platformMembershipId>:<dv>  loadouts, item tags, tracked triumphs
//   config:jwt-secret                    signing key for SIM Sync's sign-in tokens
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
  let secret = await env.SYNC.get('config:jwt-secret');
  if (!secret) {
    secret = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    await env.SYNC.put('config:jwt-secret', secret);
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

/** The signed-in user ({ sub, profileIds }), or a 401. */
export async function requireUser(request, env) {
  const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '');
  const parts = match?.[1].split('.');
  if (parts?.length === 3) {
    try {
      const valid = await crypto.subtle.verify(
        'HMAC',
        await signingKey(env),
        fromBase64Url(parts[2]),
        encoder.encode(`${parts[0]}.${parts[1]}`),
      );
      const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
      if (valid && payload.exp > Date.now() / 1000 && typeof payload.sub === 'string') {
        return payload;
      }
    } catch {}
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

export function destinyVersionOf(value) {
  return Number(value) === 1 ? 1 : 2;
}

// ---- Storage ---------------------------------------------------------------------------------

export async function loadUser(env, bungieMembershipId) {
  const user = (await env.SYNC.get(`user:${bungieMembershipId}`, 'json')) ?? {};
  return {
    settings: user.settings ?? {},
    itemHashTags: user.itemHashTags ?? {},
    searches: user.searches ?? {},
    profiles: user.profiles ?? [],
  };
}

export async function saveUser(env, bungieMembershipId, user) {
  await env.SYNC.put(`user:${bungieMembershipId}`, JSON.stringify(user));
}

export async function loadProfile(env, platformMembershipId, destinyVersion) {
  const profile =
    (await env.SYNC.get(`profile:${platformMembershipId}:${destinyVersion}`, 'json')) ?? {};
  return {
    loadouts: profile.loadouts ?? {},
    tags: profile.tags ?? {},
    triumphs: profile.triumphs ?? [],
  };
}

export async function saveProfile(env, user, platformMembershipId, destinyVersion, profile) {
  await env.SYNC.put(`profile:${platformMembershipId}:${destinyVersion}`, JSON.stringify(profile));
  const key = `${platformMembershipId}:${destinyVersion}`;
  if (!user.profiles.includes(key)) {
    user.profiles.push(key);
    return true; // the user record needs saving too
  }
  return false;
}

export async function deleteProfile(env, key) {
  await env.SYNC.delete(`profile:${key}`);
}

// ---- Updates (same meaning as DIM Sync's) ----------------------------------------------------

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

function searchList(user, destinyVersion) {
  user.searches[destinyVersion] ??= [];
  return user.searches[destinyVersion];
}

export function recordSearch(user, destinyVersion, { query, type = 1 }, changes) {
  const list = searchList(user, destinyVersion);
  let search = list.find((s) => s.query === query && (s.type ?? 1) === type);
  if (!search) {
    search = { query, type, usageCount: 0, saved: false, lastUsage: 0 };
    list.push(search);
  }
  Object.assign(search, changes(search));
  // Keep the list bounded: drop the least recently used unsaved searches
  if (list.length > MAX_SEARCHES) {
    list.sort((a, b) => Number(b.saved) - Number(a.saved) || b.lastUsage - a.lastUsage);
    list.length = MAX_SEARCHES;
  }
}

export function deleteSearch(user, destinyVersion, { query, type = 1 }) {
  user.searches[destinyVersion] = searchList(user, destinyVersion).filter(
    (s) => !(s.query === query && (s.type ?? 1) === type),
  );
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
