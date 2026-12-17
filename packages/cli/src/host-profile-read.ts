export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function records(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value)
		? value
				.map(asRecord)
				.filter((item): item is Record<string, unknown> => item !== undefined)
		: [];
}

export function profileRead(value: unknown): boolean {
	if (typeof asRecord(value)?.id === "string" && asRecord(value)?.id)
		return true;
	if (Array.isArray(value))
		return records(value).some(
			(item) => item.type === "text" && profileRead(item.text),
		);
	if (typeof value === "string") {
		try {
			return profileRead(JSON.parse(value));
		} catch {
			return false;
		}
	}
	return false;
}

/** The email or id a profile read returned. */
export function profileAccount(value: unknown): string | undefined {
	const record = asRecord(value);
	if (record && typeof record.id === "string" && record.id)
		return typeof record.email === "string" && record.email
			? record.email
			: record.id;
	if (Array.isArray(value))
		for (const item of records(value))
			if (item.type === "text") {
				const found = profileAccount(item.text);
				if (found) return found;
			}
	if (typeof value === "string")
		try {
			return profileAccount(JSON.parse(value));
		} catch {
			return undefined;
		}
	return undefined;
}
