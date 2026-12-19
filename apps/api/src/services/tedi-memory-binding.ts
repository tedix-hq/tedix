import { evaluateCall } from "@tedix/agent-governance/compliance";
import type {
	AccountabilityAdapter,
	Actor,
	MemoryProvenance,
	MemoryRevision,
	Source,
} from "@tedix/agent-governance/types";
import { guardedCall } from "@tedix/agent-governance/wrap-binding";
import {
	TediMemoryAdapter,
	tediMemoryKey,
} from "@tedix/db/queries/tedi-memory-adapter";
import type {
	AppendTediMemoryVersionParams,
	TediMemoryDocumentParams,
} from "@tedix/db/queries/tedi-memory/documents";
import type { TediMemoryStore } from "@tedix/db/queries/tedi-memory-store";
import {
	appendChangeRecord,
	getChangeRecord,
	listChangeRecords,
} from "./organization-log";

/** Called after the existing memory authorization and content checks. */
export async function storeTediMemoryRevision(
	store: TediMemoryStore,
	params: AppendTediMemoryVersionParams,
): Promise<boolean> {
	const actor = {
		id: params.authorId,
		kind: params.authorType === "reflection" ? "tedi" : params.authorType,
		organizationId: params.organizationId,
	};
	const source = {
		surface:
			params.authorType === "reflection"
				? "tedi_memory_reflection"
				: "tedi_memory",
	};
	const adapter = new TediMemoryAdapter(store, params);
	const result = await recordTediMemoryChange(
		params,
		actor,
		source,
		"write",
		{
			sections: params.sections,
			description: params.description,
			content: params.content,
			removed: params.removed,
		},
		(provenance) =>
			adapter.appendDocument(params, {
				key: tediMemoryKey(params.kind, params.name),
				value:
					params.kind === "core"
						? (params.sections ?? {})
						: params.removed
							? null
							: {
									description: params.description ?? "",
									content: params.content ?? "",
								},
				provenance,
			}),
	);
	return result !== null;
}

async function recordTediMemoryChange<T extends MemoryRevision | null>(
	params: TediMemoryDocumentParams,
	actor: Actor,
	source: Source,
	operation: "write" | "review" | "rollback",
	args: unknown,
	execute: (
		provenance: MemoryProvenance & { changeRecordId: string },
	) => Promise<T>,
): Promise<T> {
	const changeRecordId = crypto.randomUUID();
	const accountability: AccountabilityAdapter = {
		append: async (record) =>
			Object.freeze(
				await appendChangeRecord(params.organizationId, {
					...record,
					id: changeRecordId,
				}),
			),
		get: (id) => getChangeRecord(params.organizationId, id),
		list: (query) => listChangeRecords(params.organizationId, query ?? {}),
		export: async () => ({
			exportedAt: new Date().toISOString(),
			records: await listChangeRecords(params.organizationId, {}),
		}),
	};
	const { result } = await guardedCall(
		{
			actor,
			source,
			resource: `memory:tedi:${params.tediId}:${params.kind}:${params.name}`,
			operation,
			args,
			riskTier: "bounded_write",
			blastRadius: "single_resource",
		},
		() => execute({ actor, source, changeRecordId }),
		{
			compliance: {
				check: async (call) =>
					evaluateCall({
						riskTier: call.riskTier,
						blastRadius: call.blastRadius,
						approval: "not_required",
					}),
				record: async () => {},
			},
			accountability,
			classify: (revision) =>
				revision
					? { status: "applied" }
					: {
							status: "not_applied",
							error: "Memory document changed concurrently",
						},
			after: async (revision) =>
				revision
					? { revisionId: revision.revisionId, hash: revision.hash }
					: undefined,
		},
	);
	return result;
}

export function reviewTediMemoryRevision(
	store: TediMemoryStore,
	document: TediMemoryDocumentParams,
	actor: Actor,
	revisionId: string,
	decision: "approve" | "reject",
) {
	const adapter = new TediMemoryAdapter(store, document);
	const key = tediMemoryKey(document.kind, document.name);
	return recordTediMemoryChange(
		document,
		actor,
		{ surface: "tedi_memory" },
		"review",
		{ revisionId, decision },
		({ changeRecordId }) =>
			adapter.review(revisionId, decision, actor, undefined, {
				key,
				changeRecordId,
			}),
	);
}

export function rollbackTediMemoryRevision(
	store: TediMemoryStore,
	document: TediMemoryDocumentParams,
	actor: Actor,
	revisionId: string,
) {
	const adapter = new TediMemoryAdapter(store, document);
	const key = tediMemoryKey(document.kind, document.name);
	return recordTediMemoryChange(
		document,
		actor,
		{ surface: "tedi_memory" },
		"rollback",
		{ revisionId },
		(provenance) =>
			adapter.rollback(key, revisionId, provenance, {
				enforceDocumentLimits: true,
			}),
	);
}
