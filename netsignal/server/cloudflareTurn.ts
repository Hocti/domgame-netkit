import type { TurnRes } from '../src/protocol.ts';
import { SignalError } from '../src/types.ts';
import type { RouterOpts } from './router.ts';

const TTL = 3600;
const unavailable = (): SignalError => new SignalError('unavailable', 'TURN credentials are unavailable', 503);

export function cloudflareTurn(
	id: string | undefined,
	secret: string | undefined,
	allowedOrigins: string | undefined
): RouterOpts['turn'] {
	const origins = new Set(
		allowedOrigins
			?.split(',')
			.map((value) => value.trim())
			.filter((value) => {
				const url = URL.parse(value);
				return url?.protocol === 'https:' && url.origin === value;
			})
	);
	if (!id || !secret || !origins.size) return undefined;
	return {
		origins,
		async issue(): Promise<TurnRes> {
			try {
				const response = await fetch(
					`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`,
					{
						method: 'POST',
						headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
						body: JSON.stringify({ ttl: TTL, customIdentifier: 'netsignal' }),
						redirect: 'error',
						signal: AbortSignal.timeout(2500),
					}
				);
				if (!response.ok) throw unavailable();
				const { iceServers } = (await response.json()) as TurnRes;
				const relays = iceServers.flatMap(({ urls, username, credential }) => {
					const turnUrls = [urls]
						.flat()
						.filter(
							(url) =>
								/^turns?:turn\.cloudflare\.com:\d+\?transport=(udp|tcp)$/.test(url) &&
								!url.includes(':53?')
						);
					return turnUrls.length && username && credential ? [{ urls: turnUrls, username, credential }] : [];
				});
				if (!relays.length) throw unavailable();
				return { iceServers: relays, ttl: TTL };
			} catch {
				throw unavailable();
			}
		},
	};
}
