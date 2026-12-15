import { isRecord } from "@tedix/api-contract/utils/is-record";
import { recordFrom } from "./codemode-ui-normalize";
import { plainRefusal } from "./codemode-flow-errors";
import {
	type FlowContext,
	type FlowToolDefinitions,
} from "./codemode-flow-context";

/** Tag flow.save stamps on its drafts; saved-flow lookups only match it. */
const SAVED_FLOW_TAG = "code-saved";
/** Upper bound on a saved flow's inputs schema, as serialized JSON. */
const MAX_INPUTS_SCHEMA_BYTES = 16_000;
/** Skill listing pages scanned when looking for saved flows. */
const SAVED_FLOW_PAGE_SIZE = 200;
const SAVED_FLOW_MAX_PAGES = 5;

type SavedFlow = {
	skillId: string;
	name: string;
	slug: string | null;
	description: string | null;
	revision: number | null;
	lifecycleState: string | null;
	inputs: Record<string, unknown> | null;
	updatedAt: string | null;
};

function savedFlowFrom(entry: Record<string, unknown>): SavedFlow | null {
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
	if (JSON.stringify(value).length > MAX_INPUTS_SCHEMA_BYTES)
		throw new Error(
			`flow.save inputs must be at most ${MAX_INPUTS_SCHEMA_BYTES} characters of JSON`,
		);
	return value;
}

export type FlowAuthoring = {
	tools: FlowToolDefinitions;
	recordDraft: (
		verb: "flow.run" | "flow.save",
		input: Record<string, unknown>,
		draft: {
			name: string;
			description: string;
			source: string;
			tag: "flow-ephemeral" | "code-saved";
			note: string[];
			inputSchema?: Record<string, unknown> | null;
		},
	) => Promise<{ skillId: string; revision: number | null }>;
	resolveSavedFlow: (
		verb: string,
		input: Record<string, unknown>,
	) => Promise<SavedFlow>;
};

export function buildFlowAuthoring(ctx: FlowContext): FlowAuthoring {
	const { namespaceGroups, assertAuthorized, call } = ctx;

	/**
	 * Record `source` as a draft skill through skills.record_skills — the one
	 * path flow.run and flow.save share, so the near-duplicate gate, slug rules
	 * and validation stay the library's.
	 */
	const recordDraft = async (
		verb: "flow.run" | "flow.save",
		input: Record<string, unknown>,
		draft: {
			name: string;
			description: string;
			source: string;
			tag: "flow-ephemeral" | "code-saved";
			note: string[];
			inputSchema?: Record<string, unknown> | null;
		},
	): Promise<{ skillId: string; revision: number | null }> => {
		const { name, description } = draft;
		// The capability manifest rides SKILL.md frontmatter. JSON is valid
		// YAML, so the declared object embeds verbatim — the platform validator
		// stays the single authority on its shape.
		const capabilities = recordFrom(input.capabilities) ?? {};
		const content =
			typeof input.skillDoc === "string" && input.skillDoc.trim()
				? input.skillDoc
				: [
						"---",
						// JSON strings are valid YAML double-quoted scalars, so a ": ",
						// quote, or newline in the value cannot break the frontmatter.
						`name: ${JSON.stringify(name)}`,
						`description: ${JSON.stringify(description)}`,
						`capabilities: ${JSON.stringify(capabilities)}`,
						"---",
						"",
						`# ${name}`,
						"",
						description,
						"",
						...draft.note,
						"",
					].join("\n");
		let recorded: unknown;
		try {
			recorded = await call("skills", "record_skills", {
				title: name,
				description,
				content,
				files: { "scripts/workflow.ts": draft.source },
				tags: [draft.tag],
				lifecycleState: "draft",
				validate: "error",
				...(draft.inputSchema ? { inputSchema: draft.inputSchema } : {}),
			});
		} catch (error) {
			// The library's near-duplicate gate is the wrong shape for ephemeral
			// RERUNS (a retry is a near-dupe of itself by definition), but silently
			// mutating the 90%-similar skill it names would be worse — that could
			// be a real library asset. Turn the refusal into the rerun path instead.
			const message = error instanceof Error ? error.message : String(error);
			const suggested = message.match(
				/improve_skills\(\{ id: "([0-9a-f-]{36})"/,
			)?.[1];
			if (suggested) {
				throw new Error(
					`${verb}: an equivalent skill already exists (${suggested}). Rerun it as-is with flow.run({ skillId: "${suggested}", params }), or change the automation body if this is genuinely new. Original: ${message}`,
				);
			}
			throw error;
		}
		// Handlers nest the created row (live shape: { entry: {...} }); tolerate
		// top-level and the sibling wrappers too.
		const recordedRow = recordFrom(recorded) ?? {};
		const nested =
			recordFrom(recordedRow.entry) ??
			recordFrom(recordedRow.skill) ??
			recordFrom(recordedRow.data) ??
			recordedRow;
		const foundId = nested.id ?? nested.skillId ?? recordedRow.id;
		if (typeof foundId !== "string" || !foundId) {
			throw new Error(
				`${verb}: draft was recorded without an id — inspect skills.record_skills output directly`,
			);
		}
		return {
			skillId: foundId,
			revision: typeof nested.revision === "number" ? nested.revision : null,
		};
	};

	/**
	 * Saved flows the caller can read: skill listing pages (summary view, so
	 * no procedure bodies) filtered to the code-saved tag. Listing access is
	 * the skills read rule the library already applies.
	 */
	const findSavedFlows = async (
		verb: string,
		query: string | undefined,
		wanted: number,
	): Promise<{ flows: SavedFlow[]; truncated: boolean }> => {
		if (!namespaceGroups.get("skills")?.fns.list_skills_by_org)
			throw new Error(
				`${verb} requires skills.list_skills_by_org on this gateway`,
			);
		assertAuthorized("skills", "list_skills_by_org");
		const flows: SavedFlow[] = [];
		for (let page = 0; page < SAVED_FLOW_MAX_PAGES; page++) {
			let result: Record<string, unknown> | null;
			try {
				result = recordFrom(
					await call("skills", "list_skills_by_org", {
						...(query ? { query } : {}),
						excludeArchived: true,
						summary: true,
						limit: SAVED_FLOW_PAGE_SIZE,
						offset: page * SAVED_FLOW_PAGE_SIZE,
					}),
				);
			} catch (error) {
				throw plainRefusal(verb, error);
			}
			const entries = Array.isArray(result?.entries) ? result.entries : [];
			for (const raw of entries) {
				const row = recordFrom(raw);
				const flow = row ? savedFlowFrom(row) : null;
				if (flow) flows.push(flow);
			}
			const total = typeof result?.total === "number" ? result.total : 0;
			const scanned = page * SAVED_FLOW_PAGE_SIZE + entries.length;
			if (entries.length < SAVED_FLOW_PAGE_SIZE || scanned >= total)
				return {
					flows: flows.slice(0, wanted),
					truncated: flows.length > wanted,
				};
			if (flows.length > wanted)
				return { flows: flows.slice(0, wanted), truncated: true };
		}
		return { flows: flows.slice(0, wanted), truncated: true };
	};

	/** Full read of one saved flow, which carries its inputs schema. */
	const readSavedFlow = async (
		verb: string,
		skillId: string,
	): Promise<SavedFlow> => {
		if (!namespaceGroups.get("skills")?.fns.get_skills)
			throw new Error(`${verb} requires skills.get_skills on this gateway`);
		assertAuthorized("skills", "get_skills");
		let result: Record<string, unknown> | null;
		try {
			result = recordFrom(await call("skills", "get_skills", { id: skillId }));
		} catch (error) {
			throw plainRefusal(verb, error);
		}
		const entry = recordFrom(result?.entry) ?? null;
		const flow = entry ? savedFlowFrom(entry) : null;
		if (!flow)
			throw new Error(
				`${verb}: ${skillId} is not a saved flow (no skill tagged ${SAVED_FLOW_TAG}); list saved flows with flow.saved()`,
			);
		return flow;
	};

	/** Resolve a saved flow by its name (title, case-insensitive) or slug. */
	const resolveSavedFlow = async (
		verb: string,
		input: Record<string, unknown>,
	): Promise<SavedFlow> => {
		const skillId =
			typeof input.skillId === "string" ? input.skillId.trim() : "";
		if (skillId) return readSavedFlow(verb, skillId);
		const name = typeof input.name === "string" ? input.name.trim() : "";
		if (!name) throw new Error(`${verb} requires \`name\` or \`skillId\``);
		const wanted = name.toLowerCase();
		const { flows } = await findSavedFlows(
			verb,
			name.slice(0, 120),
			SAVED_FLOW_PAGE_SIZE,
		);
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
		return readSavedFlow(verb, matches[0]!.skillId);
	};

	const tools: FlowToolDefinitions = {
		save: {
			description:
				"Save a workflow module you wrote as a draft skill (tag code-saved) without running it, with an optional inputs JSON Schema for its params. Returns { skillId, revision }; run it later with flow.run({ name, params }). Promotion stays an explicit request to org skill reviewers.",
			execute: async (rawInput: unknown) => {
				const input = recordFrom(rawInput) ?? {};
				const name = typeof input.name === "string" ? input.name.trim() : "";
				if (!name) throw new Error("flow.save requires `name`");
				const source = typeof input.source === "string" ? input.source : "";
				// Only an explicit module in the flow shape is saved; sandbox code is
				// never wrapped or translated, so it cannot move to the tedi's access.
				if (!/\bexport\s+default\b/.test(source) || !/\brun\s*\(/.test(source))
					throw new Error(
						"flow.save requires `source` as a workflow module: export default { async run(event, step, env) { ... } }",
					);
				const inputSchema = inputsSchemaFrom(input.inputs);
				if (!namespaceGroups.get("skills")?.fns.record_skills)
					throw new Error(
						"flow.save requires skills.record_skills on this gateway",
					);
				assertAuthorized("skills", "record_skills");
				return recordDraft("flow.save", input, {
					name: name.slice(0, 80),
					description:
						typeof input.description === "string" && input.description.trim()
							? input.description.trim()
							: "Workflow saved via flow.save.",
					source,
					tag: SAVED_FLOW_TAG,
					note: [
						"Saved with flow.save: a draft that runs only when started with",
						"flow.run({ name }), under the normal draft rules.",
					],
					inputSchema,
				}).catch((error: unknown) => {
					throw plainRefusal("flow.save", error);
				});
			},
		},
		saved: {
			description:
				"List saved flows (flow.save drafts tagged code-saved) the caller can read, newest first, each with its inputs schema. Archived flows are left out.",
			execute: async (rawInput: unknown) => {
				const input = recordFrom(rawInput) ?? {};
				const query =
					typeof input.query === "string" && input.query.trim()
						? input.query.trim().slice(0, 120)
						: undefined;
				const limit =
					typeof input.limit === "number" && input.limit > 0
						? Math.min(Math.floor(input.limit), 50)
						: 20;
				const { flows, truncated } = await findSavedFlows(
					"flow.saved",
					query,
					limit,
				);
				// The listing is a summary view; one read per flow adds inputs.
				return {
					flows: await Promise.all(
						flows.map((flow) => readSavedFlow("flow.saved", flow.skillId)),
					),
					truncated,
				};
			},
		},
		remove: {
			description:
				"Remove a saved flow by name or skillId. It is archived, not deleted: an organization owner or admin can restore it. Only owners and admins can remove; anyone else gets a plain refusal.",
			execute: async (rawInput: unknown) => {
				const input = recordFrom(rawInput) ?? {};
				const acknowledgeUsedBy = input.acknowledgeUsedBy;
				if (
					acknowledgeUsedBy !== undefined &&
					!(
						Array.isArray(acknowledgeUsedBy) &&
						acknowledgeUsedBy.every((value) => typeof value === "string")
					)
				)
					throw new Error(
						"flow.remove acknowledgeUsedBy must be an array of strings",
					);
				if (!namespaceGroups.get("skills")?.fns.archive_skill)
					throw new Error(
						"flow.remove requires skills.archive_skill on this gateway",
					);
				assertAuthorized("skills", "archive_skill");
				const saved = await resolveSavedFlow("flow.remove", input);
				let archived: Record<string, unknown> | null;
				try {
					archived = recordFrom(
						await call("skills", "archive_skill", {
							id: saved.skillId,
							...(acknowledgeUsedBy ? { acknowledgeUsedBy } : {}),
						}),
					);
				} catch (error) {
					throw plainRefusal("flow.remove", error);
				}
				const entry = recordFrom(archived?.entry);
				return {
					skillId: saved.skillId,
					name: saved.name,
					removed: true,
					lifecycleState:
						typeof entry?.lifecycleState === "string"
							? entry.lifecycleState
							: "archived",
				};
			},
		},
	};

	return { tools, recordDraft, resolveSavedFlow };
}
