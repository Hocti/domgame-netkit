/**
 * netdir — a room directory for self-hosted multiplayer games.
 *
 * This entry point is the **client**, and it is browser-safe: `fetch` and timers, no node
 * builtins, no server code reachable from it. The directory itself is `netdir/server` (node) or
 * `netdir/router` (any runtime); a game importing this one never pulls either in.
 *
 * → README.md for what the directory is for and what it deliberately is not.
 */
export {
	directoryBaseUrl,
	health,
	listRooms,
	REQUEST_TIMEOUT_MS,
	RoomListing,
	type ListOpts,
	type RequestOpts,
	type RoomListingOpts,
} from './client.ts';
export { Registry, normaliseRemote, type RegistryOpts } from './registry.ts';
export { KvStore, MemoryStore, type DirStore, type KvBackend } from './store.ts';
export {
	parseAnnounce,
	parseDrop,
	PROTOCOL_VERSION,
	ROUTES,
	type AnnounceReq,
	type AnnounceRes,
	type DropReq,
	type DropRes,
	type ErrorRes,
	type HealthRes,
	type RoomsRes,
	type StateRes,
} from './protocol.ts';
export {
	DEFAULT_POLICY,
	DirError,
	type DirErrorCode,
	type DirPolicy,
	type DirRoom,
	type GameId,
	type RoomAddress,
	type RoomAnnounce,
	type RoomId,
	type RoomSecret,
	type StoredRoom,
} from './types.ts';
