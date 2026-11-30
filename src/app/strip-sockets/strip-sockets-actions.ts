import { Observable } from 'app/utils/observable';
import type { SocketKind } from './strip-sockets';

export interface StripSocketsRequest {
  /** Search query picking which items to strip */
  query: string;
  /** Socket kinds to have selected when the sheet opens */
  preselect?: SocketKind[];
}

/**
 * The currently active request that the Strip Sockets dialog (sheet)
 * is working with in its "selecting sockets" state.
 */
export const stripSocketsQuery$ = new Observable<StripSocketsRequest | undefined>(undefined);

/**
 * Show the "Strip Sockets" dialog (sheet).
 */
export function stripSockets(query: string, preselect?: SocketKind[]) {
  stripSocketsQuery$.next({ query, preselect });
}

/** Mods and ornaments: what "remove all mods and ornaments" strips. */
export const MODS_AND_ORNAMENTS: SocketKind[] = [
  'ornaments',
  'weaponmods',
  'armormods',
  'discountedmods',
];
