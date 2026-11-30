// POST /sync/import ExportResponse -> ImportResponse
// Merges a DIM/SIM export (or SIM's one-time upload of browser data) into SIM Sync.
// Only Destiny profiles on the signed-in Bungie account are accepted.
import {
  destinyVersionOf,
  isValidLoadout,
  json,
  mergeSettings,
  putLoadout,
  readBody,
  requireUser,
  runAll,
  setTriumph,
  updateHashTag,
  updateTag,
  upsertSearch,
} from './_lib.js';

export async function onRequestPost({ request, env }) {
  const auth = await requireUser(request, env);
  const data = await readBody(request, 20 * 1024 * 1024);
  const counts = { loadouts: 0, tags: 0, itemHashTags: 0, triumphs: 0, searches: 0 };
  const mine = (platformMembershipId) => auth.profileIds.includes(String(platformMembershipId));
  const statements = [];

  if (data.settings && typeof data.settings === 'object') {
    await mergeSettings(env, auth.sub, data.settings);
  }
  for (const { platformMembershipId, destinyVersion, loadout } of data.loadouts ?? []) {
    if (mine(platformMembershipId) && isValidLoadout(loadout)) {
      statements.push(
        putLoadout(
          env,
          auth.sub,
          String(platformMembershipId),
          destinyVersionOf(destinyVersion),
          loadout,
        ),
      );
      counts.loadouts++;
    }
  }
  for (const { platformMembershipId, triumphs } of data.triumphs ?? []) {
    if (mine(platformMembershipId) && Array.isArray(triumphs)) {
      for (const hash of triumphs) {
        statements.push(setTriumph(env, auth.sub, String(platformMembershipId), hash, true));
      }
      counts.triumphs += triumphs.length;
    }
  }
  for (const { destinyVersion, search } of data.searches ?? []) {
    if (typeof search?.query === 'string' && search.query) {
      statements.push(
        upsertSearch(env, auth.sub, destinyVersionOf(destinyVersion), search, { imported: search }),
      );
      counts.searches++;
    }
  }
  await runAll(env, statements);

  // Tags merge with what's already there, one at a time
  for (const { platformMembershipId, destinyVersion, annotation } of data.tags ?? []) {
    if (mine(platformMembershipId) && annotation?.id) {
      if (
        await updateTag(
          env,
          auth.sub,
          String(platformMembershipId),
          destinyVersionOf(destinyVersion),
          annotation,
        )
      ) {
        counts.tags++;
      }
    }
  }
  for (const annotation of data.itemHashTags ?? []) {
    if (annotation?.hash && (await updateHashTag(env, auth.sub, annotation))) {
      counts.itemHashTags++;
    }
  }
  return json(counts);
}
