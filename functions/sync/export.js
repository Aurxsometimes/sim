// GET /sync/export -> ExportResponse (everything SIM Sync has for you)
import { json, loadProfile, loadUser, requireUser } from './_lib.js';

export async function onRequestGet({ request, env }) {
  const auth = await requireUser(request, env);
  const user = await loadUser(env, auth.sub);
  const result = {
    settings: user.settings,
    loadouts: [],
    tags: [],
    itemHashTags: Object.values(user.itemHashTags),
    triumphs: [],
    searches: [],
  };
  for (const key of user.profiles) {
    const [platformMembershipId, dv] = key.split(':');
    const destinyVersion = Number(dv);
    const profile = await loadProfile(env, platformMembershipId, destinyVersion);
    for (const loadout of Object.values(profile.loadouts)) {
      result.loadouts.push({ platformMembershipId, destinyVersion, loadout });
    }
    for (const annotation of Object.values(profile.tags)) {
      result.tags.push({ platformMembershipId, destinyVersion, annotation });
    }
    if (profile.triumphs.length) {
      result.triumphs.push({ platformMembershipId, triumphs: profile.triumphs });
    }
  }
  for (const [dv, searches] of Object.entries(user.searches)) {
    for (const search of searches) {
      result.searches.push({ destinyVersion: Number(dv), search });
    }
  }
  return json(result);
}
