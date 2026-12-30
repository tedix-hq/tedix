import {
	threadAddress,
	threadSession,
	nativeSessionAddress,
} from "../integrations/t3-code/session";

export const nativeThreads = {
	t3: {
		address: threadAddress,
		name: threadSession[0],
		pattern: threadSession[1],
	},
};

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/** Sessions that open in the provider's own app on the computer they ran on. */
export const appSessions = {
	claude: appSession("Claude", "claude://resume?session=", uuid),
	chatgpt: appSession("ChatGPT", "codex://threads/", uuid),
	opencode: appSession("OpenCode", "opencode://session/", "ses[\\w-]+"),
};
function appSession(name: string, prefix: string, id: string) {
	const valid = new RegExp(`^${id}$`);
	return {
		name,
		/** The address for this session ID, or nothing when it is not one. */
		address: (value: unknown) =>
			typeof value === "string" && valid.test(value)
				? prefix + value
				: undefined,
		pattern: {
			test: (url: string) =>
				url.startsWith(prefix) && valid.test(url.slice(prefix.length)),
		},
	};
}

/** An address that opens a session in an installed app, and nothing else. */
export function isNativeThread(url: string) {
	return [...Object.values(nativeThreads), ...Object.values(appSessions)].some(
		({ pattern }) => pattern.test(url),
	);
}
const sessions = [
	threadSession,
	["Claude", /^https:\/\/claude\.ai\/chat\/[\w-]+$/],
	["ChatGPT", /^https:\/\/chatgpt\.com\/c\/[\w-]+$/],
	...Object.values(appSessions).map(
		({ name, pattern }) => [name, pattern] as const,
	),
] as const;

export function sessionDestination(value: unknown) {
	const href = nativeSessionAddress(value);
	if (!href) return;
	const provider = sessions.find(([, pattern]) => pattern.test(href));
	if (provider) return { name: provider[0], href };
}

/** Project a pending call without forwarding the machine's unfinished output. */
export function pendingSession(call: {
	tool: string;
	status: string;
	result?: string;
}) {
	if (call.tool !== "run_command" || call.status !== "claimed" || !call.result)
		return {};
	try {
		const destination = sessionDestination(JSON.parse(call.result)?.sessionUrl);
		if (destination)
			return {
				sessionUrl: destination.href,
				next: `Direct the person to Open in ${destination.name} on the job card in chat. The session is available. The final result is still pending.`,
			};
	} catch {
		/* Partial text is not a session receipt. */
	}
	return {};
}
