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
export function isNativeThread(url: string) {
	return Object.values(nativeThreads).some(({ pattern }) => pattern.test(url));
}
const sessions = [
	threadSession,
	["Claude", /^https:\/\/claude\.ai\/chat\/[\w-]+$/],
	["ChatGPT", /^https:\/\/chatgpt\.com\/c\/[\w-]+$/],
	["OpenCode", /^https:\/\/opncd\.ai\/s\/[\w-]+$/],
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
