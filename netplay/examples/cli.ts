import { HostAuthority } from 'hostsession';

type Shared = { count: number };
type Intent = { add: number };
const authority = new HostAuthority<Shared, Intent, Intent>({
	hostId: 'local',
	mode: 'ui-open',
	activeRoster: ['local'],
	shared: { count: 0 },
	validate: (intent) => (Number.isFinite(intent.add) ? intent : undefined),
	reduce: (state, command) => ({ count: state.count + command.add }),
});

authority.submit('local', { add: 1 });
console.log(authority.snapshot.shared.count);
