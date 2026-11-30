// GET  /sync/profile?platformMembershipId=&destinyVersion=&components=  -> ProfileResponse
// POST /sync/profile {platformMembershipId?, destinyVersion?, updates}  -> {results}
import { defaultSettings } from '@destinyitemmanager/dim-api-types';
import {
  HttpError,
  checkProfile,
  deleteSearch,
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

export async function onRequestGet({ request, env }) {
  const auth = await requireUser(request, env);
  const params = new URL(request.url).searchParams;
  const components = new Set((params.get('components') ?? 'settings').split(','));
  const platformMembershipId = params.get('platformMembershipId');
  const destinyVersion = destinyVersionOf(params.get('destinyVersion'));

  const user = await loadUser(env, auth.sub);
  const response = {};
  if (components.has('settings')) {
    response.settings = { ...defaultSettings, ...user.settings };
  }
  if (components.has('hashtags')) {
    response.itemHashTags = Object.values(user.itemHashTags);
  }
  if (components.has('searches')) {
    response.searches = user.searches[destinyVersion] ?? [];
  }
  if (platformMembershipId) {
    checkProfile(auth, platformMembershipId);
    const profile = await loadProfile(env, platformMembershipId, destinyVersion);
    if (components.has('loadouts')) {
      response.loadouts = Object.values(profile.loadouts);
    }
    if (components.has('tags')) {
      response.tags = Object.values(profile.tags);
    }
    if (components.has('triumphs') && destinyVersion === 2) {
      response.triumphs = profile.triumphs;
    }
  }
  return json(response);
}

export async function onRequestPost({ request, env }) {
  const auth = await requireUser(request, env);
  const {
    platformMembershipId,
    destinyVersion: dv,
    updates,
  } = await readBody(request, 1024 * 1024);
  if (!Array.isArray(updates)) {
    throw new HttpError(400, 'BadRequest', 'No updates');
  }
  const destinyVersion = destinyVersionOf(dv);
  if (platformMembershipId) {
    checkProfile(auth, platformMembershipId);
  }

  const user = await loadUser(env, auth.sub);
  const profile = platformMembershipId
    ? await loadProfile(env, platformMembershipId, destinyVersion)
    : undefined;
  let userChanged = false;
  let profileChanged = false;

  const needProfile = () => {
    if (!profile) {
      throw new Error('This update needs a platformMembershipId');
    }
    profileChanged = true;
    return profile;
  };

  const results = updates.map(({ action, payload }) => {
    try {
      switch (action) {
        case 'setting':
          Object.assign(user.settings, payload);
          userChanged = true;
          break;
        case 'tag': {
          const p = needProfile();
          const merged = mergeAnnotation(p.tags[payload.id], payload);
          if (merged) {
            p.tags[payload.id] = merged;
          } else {
            delete p.tags[payload.id];
          }
          break;
        }
        case 'tag_cleanup': {
          const p = needProfile();
          for (const id of payload) {
            delete p.tags[id];
          }
          break;
        }
        case 'item_hash_tag': {
          const merged = mergeAnnotation(user.itemHashTags[payload.hash], payload);
          if (merged) {
            user.itemHashTags[payload.hash] = merged;
          } else {
            delete user.itemHashTags[payload.hash];
          }
          userChanged = true;
          break;
        }
        case 'loadout':
          if (!isValidLoadout(payload)) {
            throw new Error('Not a valid loadout');
          }
          needProfile().loadouts[payload.id] = payload;
          break;
        case 'delete_loadout':
          delete needProfile().loadouts[payload];
          break;
        case 'track_triumph': {
          const p = needProfile();
          const hash = Number(payload.recordHash);
          p.triumphs = p.triumphs.filter((h) => h !== hash);
          if (payload.tracked) {
            p.triumphs.push(hash);
          }
          break;
        }
        case 'search':
          recordSearch(user, destinyVersion, payload, (s) => ({
            usageCount: s.usageCount + 1,
            lastUsage: Date.now(),
          }));
          userChanged = true;
          break;
        case 'save_search':
          recordSearch(user, destinyVersion, payload, (s) => ({
            saved: Boolean(payload.saved),
            usageCount: Math.max(s.usageCount, 1),
            lastUsage: s.lastUsage || Date.now(),
          }));
          userChanged = true;
          break;
        case 'delete_search':
          deleteSearch(user, destinyVersion, payload);
          userChanged = true;
          break;
        default:
          throw new Error(`Unknown update ${action}`);
      }
      return { status: 'Success' };
    } catch (e) {
      return { status: 'InvalidArgument', message: String(e?.message ?? e) };
    }
  });

  if (profileChanged) {
    userChanged =
      (await saveProfile(env, user, platformMembershipId, destinyVersion, profile)) || userChanged;
  }
  if (userChanged) {
    await saveUser(env, auth.sub, user);
  }
  return json({ results });
}
