// GET  /sync/profile?platformMembershipId=&destinyVersion=&components=  -> ProfileResponse
// POST /sync/profile {platformMembershipId?, destinyVersion?, updates}  -> {results}
import { defaultSettings } from '@destinyitemmanager/dim-api-types';
import {
  HttpError,
  checkProfile,
  deleteLoadout,
  deleteSearch,
  deleteTag,
  destinyVersionOf,
  getHashTags,
  getLoadouts,
  getSearches,
  getSettings,
  getTags,
  getTriumphs,
  isValidLoadout,
  json,
  mergeSettings,
  putLoadout,
  readBody,
  requireUser,
  setTriumph,
  trimSearches,
  updateHashTag,
  updateTag,
  upsertSearch,
} from './_lib.js';

export async function onRequestGet({ request, env }) {
  const auth = await requireUser(request, env);
  const params = new URL(request.url).searchParams;
  const components = new Set((params.get('components') ?? 'settings').split(','));
  const platformId = params.get('platformMembershipId');
  const dv = destinyVersionOf(params.get('destinyVersion'));

  const response = {};
  if (components.has('settings')) {
    response.settings = { ...defaultSettings, ...(await getSettings(env, auth.sub)) };
  }
  if (components.has('hashtags')) {
    response.itemHashTags = await getHashTags(env, auth.sub);
  }
  if (components.has('searches')) {
    response.searches = await getSearches(env, auth.sub, dv);
  }
  if (platformId) {
    checkProfile(auth, platformId);
    if (components.has('loadouts')) {
      response.loadouts = await getLoadouts(env, platformId, dv);
    }
    if (components.has('tags')) {
      response.tags = await getTags(env, platformId, dv);
    }
    if (components.has('triumphs') && dv === 2) {
      response.triumphs = await getTriumphs(env, platformId);
    }
  }
  return json(response);
}

export async function onRequestPost({ request, env }) {
  const auth = await requireUser(request, env);
  const { platformMembershipId, destinyVersion, updates } = await readBody(request, 1024 * 1024);
  if (!Array.isArray(updates)) {
    throw new HttpError(400, 'BadRequest', 'No updates');
  }
  const dv = destinyVersionOf(destinyVersion);
  const platformId = platformMembershipId ? String(platformMembershipId) : undefined;
  if (platformId) {
    checkProfile(auth, platformId);
  }
  const needProfile = () => {
    if (!platformId) {
      throw new Error('This update needs a platformMembershipId');
    }
    return platformId;
  };

  // Updates are applied in order, each on its own row, so nothing else gets overwritten
  const results = [];
  for (const { action, payload } of updates) {
    try {
      switch (action) {
        case 'setting':
          await mergeSettings(env, auth.sub, payload);
          break;
        case 'tag':
          await updateTag(env, auth.sub, needProfile(), dv, payload);
          break;
        case 'tag_cleanup':
          if (payload.length) {
            await env.DB.batch(payload.map((id) => deleteTag(env, needProfile(), dv, id)));
          }
          break;
        case 'item_hash_tag':
          await updateHashTag(env, auth.sub, payload);
          break;
        case 'loadout':
          if (!isValidLoadout(payload)) {
            throw new Error('Not a valid loadout');
          }
          await putLoadout(env, auth.sub, needProfile(), dv, payload).run();
          break;
        case 'delete_loadout':
          await deleteLoadout(env, needProfile(), dv, payload).run();
          break;
        case 'track_triumph':
          await setTriumph(env, auth.sub, needProfile(), payload.recordHash, payload.tracked).run();
          break;
        case 'search':
          await env.DB.batch([
            upsertSearch(env, auth.sub, dv, payload, { used: true }),
            trimSearches(env, auth.sub, dv),
          ]);
          break;
        case 'save_search':
          await upsertSearch(env, auth.sub, dv, payload, { saved: Boolean(payload.saved) }).run();
          break;
        case 'delete_search':
          await deleteSearch(env, auth.sub, dv, payload).run();
          break;
        default:
          throw new Error(`Unknown update ${action}`);
      }
      results.push({ status: 'Success' });
    } catch (e) {
      results.push({ status: 'InvalidArgument', message: String(e?.message ?? e) });
    }
  }
  return json({ results });
}
