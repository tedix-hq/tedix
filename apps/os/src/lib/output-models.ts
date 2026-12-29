export function safeImageSource(source: unknown): string | undefined {
	if (typeof source !== "string") return undefined;
	return /^(https:\/\/|data:image\/(?:png|jpeg|gif|webp|svg\+xml);)/i.test(
		source,
	)
		? source
		: undefined;
}

export function createOutputNodeId(prefix: string): string {
	return `${prefix}-${crypto.randomUUID()}`;
}
