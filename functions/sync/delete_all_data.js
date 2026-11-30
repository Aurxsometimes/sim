// POST /sync/delete_all_data -> DeleteAllResponse (removes everything SIM Sync has for you)
import { deleteProfile, json, loadProfile, loadUser, requireUser } from './_lib.js';

export async function onRequestPost({ request, env }) {
  const auth = await requireUser(request, env);
  const user = await loadUser(env, auth.sub);
  const deleted = {
    settings: Object.keys(user.settings).length ? 1 : 0,
    loadouts: 0,
    tags: 0,
    itemHashTags: Object.keys(user.itemHashTags).length,
    triumphs: 0,
    searches: Object.values(user.searches).reduce((n, list) => n + list.length, 0),
  };
  for (const key of user.profiles) {
    const [platformMembershipId, dv] = key.split(':');
    const profile = await loadProfile(env, platformMembershipId, Number(dv));
    deleted.loadouts += Object.keys(profile.loadouts).length;
    deleted.tags += Object.keys(profile.tags).length;
    deleted.triumphs += profile.triumphs.length;
    await deleteProfile(env, key);
  }
  await env.SYNC.delete(`user:${auth.sub}`);
  return json({ deleted });
}
