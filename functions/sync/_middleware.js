// Runs around every /sync/* request: CORS for the local install, the database schema, and
// errors as DIM-style JSON.
import { HttpError, corsHeaders, ensureSchema, json } from './_lib.js';

export async function onRequest(context) {
  const { request, env } = context;
  const cors = corsHeaders(request);
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }

  let response;
  try {
    if (!env.DB) {
      throw new HttpError(503, 'NotConfigured', 'SIM Sync storage is not set up on this site');
    }
    await ensureSchema(env);
    response = await context.next();
  } catch (e) {
    response =
      e instanceof HttpError
        ? json({ error: e.error, message: e.message }, e.status)
        : json({ error: 'InternalError', message: String(e?.message ?? e) }, 500);
  }

  response = new Response(response.body, response);
  for (const [name, value] of Object.entries(cors)) {
    response.headers.set(name, value);
  }
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
