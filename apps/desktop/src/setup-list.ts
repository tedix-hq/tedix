export class SetupListError extends Error {
	constructor(tool: string) {
		super(
			`Could not read ${tool}'s plugin list. Update ${tool} and try again.`,
		);
	}
}

export function readSetupList<Entry extends { name: string }>(
	output: string,
	tool: string,
	key?: "marketplaces",
): Entry[] {
	let response: unknown;
	try {
		response = JSON.parse(output);
	} catch {
		throw new SetupListError(tool);
	}
	const entries = key
		? (response as { marketplaces?: unknown } | null)?.[key]
		: response;
	if (
		!Array.isArray(entries) ||
		!entries.every((entry) => typeof entry?.name === "string")
	) {
		throw new SetupListError(tool);
	}
	return entries;
}
