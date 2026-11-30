// GET /sync/export -> ExportResponse (everything SIM Sync has for you)
import { getHashTags, getSettings, json, requireUser } from './_lib.js';

export async function onRequestGet({ request, env }) {
  const auth = await requireUser(request, env);
  const rows = async (sql) => (await env.DB.prepare(sql).bind(auth.sub).all()).results;

  const triumphs = new Map();
  for (const row of await rows(
    `SELECT platform_id, record_hash FROM triumphs WHERE bungie_id = ?`,
  )) {
    triumphs.set(row.platform_id, [...(triumphs.get(row.platform_id) ?? []), row.record_hash]);
  }

  return json({
    settings: await getSettings(env, auth.sub),
    loadouts: (await rows(`SELECT platform_id, dv, data FROM loadouts WHERE bungie_id = ?`)).map(
      (row) => ({
        platformMembershipId: row.platform_id,
        destinyVersion: row.dv,
        loadout: JSON.parse(row.data),
      }),
    ),
    tags: (await rows(`SELECT platform_id, dv, data FROM tags WHERE bungie_id = ?`)).map((row) => ({
      platformMembershipId: row.platform_id,
      destinyVersion: row.dv,
      annotation: JSON.parse(row.data),
    })),
    itemHashTags: await getHashTags(env, auth.sub),
    triumphs: [...triumphs].map(([platformMembershipId, hashes]) => ({
      platformMembershipId,
      triumphs: hashes,
    })),
    searches: (
      await rows(
        `SELECT dv, query, type, usage_count, saved, last_usage FROM searches WHERE bungie_id = ?`,
      )
    ).map((row) => ({
      destinyVersion: row.dv,
      search: {
        query: row.query,
        type: row.type,
        usageCount: row.usage_count,
        saved: Boolean(row.saved),
        lastUsage: row.last_usage,
      },
    })),
  });
}
