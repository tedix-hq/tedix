import type { JsonValue } from "@tedix/api-contract/schemas/common";

/** Project metadata key that binds a project to its factory lane. */
const FACTORY_METADATA_KEY = "factory";

export interface FactoryBinding {
	slug: string;
	name: string;
	skillId: string | null;
	objectiveId: string | null;
	healthWorkItemId: string | null;
	workspaceId: string | null;
	template: string;
	cadence: string;
	/** Hour step of an hourly cadence; null for daily and twice-daily. */
	everyHours: number | null;
	maxProposals: number;
	/** The Output each run writes into; the id stays null until a run creates it. */
	output: { id: string | null; title: string | null; kind: string } | null;
	/** Related sites and skills, configured once rather than embedded in lane source. */
	resourceIds?: Record<string, string>;
}

const text = (value: unknown): string | null =>
	typeof value === "string" && value.length > 0 ? value : null;

/** Read a project's factory binding; null when the project is not a factory. */
export function readFactoryBinding(
	metadata: Record<string, JsonValue> | null | undefined,
): FactoryBinding | null {
	const raw = metadata?.[FACTORY_METADATA_KEY];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const record = raw as Record<string, JsonValue>;
	const slug = text(record.slug);
	if (!slug) return null;
	return {
		slug,
		name: text(record.name) ?? slug,
		skillId: text(record.skillId),
		objectiveId: text(record.objectiveId),
		healthWorkItemId: text(record.healthWorkItemId),
		workspaceId: text(record.workspaceId),
		template: text(record.template) ?? "report",
		cadence: text(record.cadence) ?? "daily",
		everyHours:
			typeof record.everyHours === "number" ? record.everyHours : null,
		maxProposals:
			typeof record.maxProposals === "number" ? record.maxProposals : 0,
		output: readOutputBinding(record.output),
		...(record.resourceIds === undefined
			? {}
			: { resourceIds: readResourceIds(record.resourceIds) }),
	};
}

function readResourceIds(raw: JsonValue): Record<string, string> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error(
			"FACTORY_RESOURCE_IDS_INVALID: expected named resource ids",
		);
	const entries = Object.entries(raw);
	if (
		entries.length > 50 ||
		entries.some(
			([key, value]) =>
				key.length > 80 ||
				!key ||
				typeof value !== "string" ||
				!value ||
				value.length > 200,
		)
	)
		throw new Error(
			"FACTORY_RESOURCE_IDS_INVALID: expected at most 50 bounded resource ids",
		);
	return Object.fromEntries(entries) as Record<string, string>;
}

function readOutputBinding(
	raw: JsonValue | undefined,
): FactoryBinding["output"] {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const id = text(raw.id);
	const title = text(raw.title);
	if (!id && !title) return null;
	return { id, title, kind: text(raw.kind) ?? "document" };
}

/** Persistable form of a binding, for `projects.metadata.factory`. */
export function factoryBindingMetadata(
	binding: FactoryBinding,
): Record<string, JsonValue> {
	return { ...binding };
}

/** Idempotency key of a factory's standing health Work Item. */
export function factoryHealthIntentId(slug: string): string {
	return `factory:${slug}:health`;
}
