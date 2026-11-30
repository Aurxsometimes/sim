// GET /sync/platform_info -> global settings (same defaults as DIM's server)
import { defaultGlobalSettings } from '@destinyitemmanager/dim-api-types';
import { json } from './_lib.js';

export function onRequestGet() {
  return json({ settings: { ...defaultGlobalSettings, dimApiEnabled: true } });
}
