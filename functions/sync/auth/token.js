// POST /sync/auth/token {bungieAccessToken, membershipId, bungieApiKey?} -> {accessToken, expiresInSeconds}
//
// Checks the Bungie.net access token with Bungie, then issues a SIM Sync token for that
// Bungie account and the Destiny profiles on it. A Bungie access token only works together
// with the API key of the Bungie app that issued it, so a page using a different Bungie app
// (the local install) sends its own key in bungieApiKey.
import { HttpError, issueToken, readBody } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const { bungieAccessToken, membershipId, bungieApiKey } = await readBody(request, 8192);
  if (typeof bungieAccessToken !== 'string' || !/^\d+$/.test(String(membershipId))) {
    throw new HttpError(400, 'BadRequest', 'Missing Bungie.net login');
  }
  const apiKey =
    typeof bungieApiKey === 'string' && /^[\da-f]{32}$/i.test(bungieApiKey)
      ? bungieApiKey
      : env.BUNGIE_API_KEY;
  if (!apiKey) {
    throw new HttpError(503, 'NotConfigured', 'SIM Sync has no Bungie API key');
  }

  const response = await fetch(
    'https://www.bungie.net/Platform/User/GetMembershipsForCurrentUser/',
    {
      headers: {
        Authorization: `Bearer ${bungieAccessToken}`,
        'X-API-Key': apiKey,
        // Bungie app keys can be locked to a website; present the page's own address
        Origin: request.headers.get('Origin') ?? new URL(request.url).origin,
      },
    },
  );
  const body = await response.json().catch(() => undefined);
  if (!response.ok || body?.ErrorCode !== 1) {
    throw new HttpError(
      401,
      'BungieAuthFailed',
      body?.Message ?? `Bungie.net returned ${response.status}`,
    );
  }
  if (String(body.Response.bungieNetUser.membershipId) !== String(membershipId)) {
    throw new HttpError(401, 'BungieAuthFailed', "That Bungie.net login doesn't match");
  }

  const profileIds = (body.Response.destinyMemberships ?? []).map((m) => String(m.membershipId));
  return Response.json(await issueToken(env, String(membershipId), profileIds));
}
