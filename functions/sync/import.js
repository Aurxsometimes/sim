// POST /sync/import ExportResponse -> ImportResponse
// Merges a DIM/SIM export (or SIM's one-time upload of browser data) into SIM Sync.
// Only Destiny profiles on the signed-in Bungie account are accepted.
import {
  destinyVersionOf,
  isValidLoadout,
  json,
  loadProfile,
  loadUser,
  mergeAnnotation,
  readBody,
  recordSearch,
  requireUser,
  saveProfile,
  saveUser,
} from './_lib.js';

export async function onRequestPost({ request, env }) {
  const auth = await requireUser(request, env);
  const data = await readBody(request, 20 * 1024 * 1024);
  const user = await loadUser(env, auth.sub);
  const counts = { loadouts: 0, tags: 0, itemHashTags: 0, triumphs: 0, searches: 0 };

  const profiles = new Map();
  const profileFor = async (platformMembershipId, dv) => {
    const id = String(platformMembershipId);
    if (!auth.profileIds.includes(id)) {
      return undefined;
    }
    const key = `${id}:${destinyVersionOf(dv)}`;
    if (!profiles.has(key)) {
      profiles.set(key, await loadProfile(env, id, destinyVersionOf(dv)));
    }
    return profiles.get(key);
  };

  if (data.settings && typeof data.settings === 'object') {
    Object.assign(user.settings, data.settings);
  }
  for (const { platformMembershipId, destinyVersion, loadout } of data.loadouts ?? []) {
    const profile = await profileFor(platformMembershipId, destinyVersion);
    if (profile && isValidLoadout(loadout)) {
      profile.loadouts[loadout.id] = loadout;
      counts.loadouts++;
    }
  }
  for (const { platformMembershipId, destinyVersion, annotation } of data.tags ?? []) {
    const profile = await profileFor(platformMembershipId, destinyVersion);
    const merged =
      profile && annotation?.id && mergeAnnotation(profile.tags[annotation.id], annotation);
    if (merged) {
      profile.tags[annotation.id] = merged;
      counts.tags++;
    }
  }
  for (const annotation of data.itemHashTags ?? []) {
    const merged =
      annotation?.hash && mergeAnnotation(user.itemHashTags[annotation.hash], annotation);
    if (merged) {
      user.itemHashTags[annotation.hash] = merged;
      counts.itemHashTags++;
    }
  }
  for (const { platformMembershipId, triumphs } of data.triumphs ?? []) {
    const profile = await profileFor(platformMembershipId, 2);
    if (profile && Array.isArray(triumphs)) {
      profile.triumphs = [...new Set([...profile.triumphs, ...triumphs.map(Number)])];
      counts.triumphs += triumphs.length;
    }
  }
  for (const { destinyVersion, search } of data.searches ?? []) {
    if (typeof search?.query === 'string' && search.query) {
      recordSearch(user, destinyVersionOf(destinyVersion), search, (s) => ({
        usageCount: Math.max(s.usageCount, search.usageCount ?? 1),
        saved: s.saved || Boolean(search.saved),
        lastUsage: Math.max(s.lastUsage, search.lastUsage ?? 0),
      }));
      counts.searches++;
    }
  }

  for (const [key, profile] of profiles) {
    const [platformMembershipId, dv] = key.split(':');
    await saveProfile(env, user, platformMembershipId, Number(dv), profile);
  }
  await saveUser(env, auth.sub, user);
  return json(counts);
}
