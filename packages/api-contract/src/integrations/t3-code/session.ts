export const threadSession = [
	"T3 Code",
	/^t3code:\/\/threads\/[\w-]+\/(?:mcp%3A)?[\w-]+$/i,
] as const;

export function threadAddress(environment: string, id: string) {
	return `t3code://threads/${encodeURIComponent(environment)}/${encodeURIComponent(id)}`;
}

export function nativeSessionAddress(value: unknown) {
	if (typeof value !== "string") return;
	const match = /^t3-thread:\/\/v2\/([\w-]+)\/((?:mcp:)?[\w-]+)$/.exec(value);
	return match ? threadAddress(match[1]!, match[2]!) : value;
}
