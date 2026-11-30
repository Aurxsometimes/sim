// POST /sync/delete_all_data -> DeleteAllResponse (removes everything SIM Sync has for you)
import { json, requireUser } from './_lib.js';

export async function onRequestPost({ request, env }) {
  const auth = await requireUser(request, env);
  const remove = (sql) => env.DB.prepare(sql).bind(auth.sub);
  const [users, loadouts, tags, hashTags, triumphs, searches] = await env.DB.batch([
    // Keep the user row (marked as copied) so old KV data isn't brought back
    remove(`UPDATE users SET settings = '{}', kv_copied = 1 WHERE bungie_id = ?`),
    remove(`DELETE FROM loadouts WHERE bungie_id = ?`),
    remove(`DELETE FROM tags WHERE bungie_id = ?`),
    remove(`DELETE FROM hash_tags WHERE bungie_id = ?`),
    remove(`DELETE FROM triumphs WHERE bungie_id = ?`),
    remove(`DELETE FROM searches WHERE bungie_id = ?`),
  ]);
  return json({
    deleted: {
      settings: users.meta.changes,
      loadouts: loadouts.meta.changes,
      tags: tags.meta.changes,
      itemHashTags: hashTags.meta.changes,
      triumphs: triumphs.meta.changes,
      searches: searches.meta.changes,
    },
  });
}
