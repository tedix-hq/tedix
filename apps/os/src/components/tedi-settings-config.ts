export function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

export function modelOverride(current: unknown, primary: string) {
	const runtime = recordValue(current);
	const agents = recordValue(runtime.agents);
	const defaults = recordValue(agents.defaults);
	// The mark says the earlier choice ran on the own provider; this is a new one.
	const { ownRef: _, ...model } = recordValue(defaults.model);
	return {
		...runtime,
		agents: {
			...agents,
			defaults: { ...defaults, model: { ...model, primary } },
		},
	};
}

export function prettyJson(value: unknown): string {
	return JSON.stringify(value ?? {}, null, 2);
}
