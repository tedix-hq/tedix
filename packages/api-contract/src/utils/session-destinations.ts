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
