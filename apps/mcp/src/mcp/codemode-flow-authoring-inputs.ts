import { isRecord } from "@tedix/api-contract/utils/is-record";

/** Tag flow.save stamps on its drafts; saved-flow lookups only match it. */
export const SAVED_FLOW_TAG = "code-saved";
const MAX_INPUTS_SCHEMA_LENGTH = 16_000;

export type SavedFlow = {
	skillId: string;
	name: string;
	slug: string | null;
	description: string | null;
	revision: number | null;
	lifecycleState: string | null;
	inputs: Record<string, unknown> | null;
	updatedAt: string | null;
};

export function savedFlowFrom(
	entry: Record<string, unknown>,
): SavedFlow | null {
	const tags = Array.isArray(entry.tags) ? entry.tags : [];
	if (typeof entry.id !== "string" || !tags.includes(SAVED_FLOW_TAG))
		return null;
	return {
		skillId: entry.id,
		name: typeof entry.title === "string" ? entry.title : entry.id,
		slug: typeof entry.slug === "string" ? entry.slug : null,
		description:
			typeof entry.description === "string" ? entry.description : null,
		revision: typeof entry.revision === "number" ? entry.revision : null,
		lifecycleState:
			typeof entry.lifecycleState === "string" ? entry.lifecycleState : null,
		// Summary listings null inputSchema; a full skill read carries it.
		inputs: isRecord(entry.inputSchema) ? entry.inputSchema : null,
		updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : null,
	};
}

/** Check a flow.save inputs schema: a JSON Schema object for the run params. */
function inputsSchemaFrom(value: unknown): Record<string, unknown> | null {
	if (value === undefined) return null;
	if (!isRecord(value) || value.type !== "object")
		throw new Error(
			'flow.save requires `inputs` to be a JSON Schema object for the run params, e.g. { type: "object", properties: { day: { type: "string" } }, required: ["day"] }',
		);
	if (JSON.stringify(value).length > MAX_INPUTS_SCHEMA_LENGTH)
		throw new Error(
			`flow.save inputs must be at most ${MAX_INPUTS_SCHEMA_LENGTH} characters of JSON`,
		);
	return value;
}

export function saveInputsFrom(input: Record<string, unknown>) {
	const name = typeof input.name === "string" ? input.name.trim() : "";
	if (!name) throw new Error("flow.save requires `name`");
	const source = typeof input.source === "string" ? input.source : "";
	// Only an explicit module in the flow shape is saved; sandbox code is
	// never wrapped or translated, so it cannot move to the tedi's access.
	if (!/\bexport\s+default\b/.test(source) || !/\brun\s*\(/.test(source))
		throw new Error(
			"flow.save requires `source` as a workflow module: export default { async run(event, step, env) { ... } }",
		);
	return {
		name: name.slice(0, 80),
		source,
		inputSchema: inputsSchemaFrom(input.inputs),
	};
}

export function matchingSavedFlow(
	verb: string,
	name: string,
	flows: SavedFlow[],
): SavedFlow {
	const wanted = name.toLowerCase();
	const matches = flows.filter(
		(flow) => flow.name.toLowerCase() === wanted || flow.slug === name,
	);
	if (matches.length === 0)
		throw new Error(
			`${verb}: no saved flow named ${JSON.stringify(name)} that you can read; list saved flows with flow.saved()`,
		);
	if (matches.length > 1)
		throw new Error(
			`${verb}: ${matches.length} saved flows are named ${JSON.stringify(name)} (${matches.map((flow) => flow.skillId).join(", ")}); pass skillId instead`,
		);
	return matches[0]!;
}

export function acknowledgeUsedByFrom(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
		throw new Error(
			"flow.remove acknowledgeUsedBy must be an array of strings",
		);
	return value;
}
