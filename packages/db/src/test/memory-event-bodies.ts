import type {
	AgentSessionEventBody,
	AgentSessionEventBodyStore,
} from "../queries/agent-session-requests";

/** In-memory stand-in for the private session event body bucket. */
export function createMemoryEventBodies(): AgentSessionEventBodyStore {
	const objects = new Map<string, string>();
	let next = 0;
	return {
		async write(owner, body) {
			const key = `${owner.organizationId}/${owner.userId}/${next++}`;
			objects.set(key, JSON.stringify(body));
			return key;
		},
		async read(_owner, key) {
			const body = objects.get(key);
			if (body === undefined) throw new Error("Session event body missing");
			return JSON.parse(body) as AgentSessionEventBody;
		},
	};
}
