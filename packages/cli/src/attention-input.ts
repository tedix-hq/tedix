export function attentionUsage(): string {
	return `tedix deck list [--project <uuid>] [--limit <n>] [--json]
tedix deck show <card-id> [--json]
tedix deck decide <card-id> '<decision-json>' [--json]
tedix deck decided [--limit <n>] [--json]
tedix deck snooze <card-id> --until <time|duration> [--json]
tedix feed [for-you] [--project <uuid>] [--limit <n>] [--json]

List decisions made for you with decided (--limit 1–100, default 25).
Optional final JSON on list, show, or feed selects {"gadgetId":"…","timeZone":"Europe/Berlin"}.
Decisions save factory feedback or bounded, unprotected interaction responses using the typed decision JSON.
Critical decisions, governed approvals, handoffs and executable effects require the OS card or Home approval flow.
Interaction decisions require the expected version from show.
Snooze hides an open interaction addressed to you until a future ISO datetime or a duration such as 2h.
Reads use your authenticated recipient, not another person's identity. They do not record impressions.
A partial projection prints complete=false; it is not an exact total.`;
}

export function parseJsonInput<T>(
	label: string,
	json: string,
	schema: {
		safeParse(
			value: unknown,
		):
			| { success: true; data: T }
			| { success: false; error: { issues: readonly ZodIssueLike[] } };
	},
	merge: (value: unknown) => unknown = (value) => value,
): T {
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		throw new Error(`${label} is not valid JSON`);
	}
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be a JSON object`);
	const parsed = schema.safeParse(merge(value));
	if (parsed.success) return parsed.data;
	const issue = parsed.error.issues[0];
	const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
	throw new Error(
		`${label} is invalid: ${where}${issue?.message ?? "Invalid input"}`,
	);
}

interface ZodIssueLike {
	path: readonly PropertyKey[];
	message: string;
}
