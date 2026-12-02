import { hashValue } from "@tedix/agent-governance/hash";
import {
	TEDI_CORE_MEMORY_VERSIONS_KEPT,
	TEDI_MEMORY_NOTE_COUNT_LIMIT,
	TEDI_MEMORY_NOTE_VERSIONS_KEPT,
} from "@tedix/api-contract/schemas/tedi-memory";
import type {
	Actor,
	MemoryAdapter,
	MemoryEntry,
	MemoryProvenance,
	MemoryRevision,
	MemoryWriteInput,
} from "@tedix/agent-governance/types";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore, jsonParameter } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	tediMemoryDocuments as schemaTediMemoryDocuments,
	type TediMemoryDocumentRow,
} from "../schema/tedi-memory";
import {
	appendTediMemoryDocumentVersion,
	getCurrentTediMemoryDocument,
	listCurrentTediMemoryNotes,
	type AppendTediMemoryVersionParams,
} from "./tedi-memory";

export class TediMemoryRevisionError extends Error {
	constructor(
		readonly code: "NOT_FOUND" | "CONFLICT",
		message: string,
	) {
		super(message);
	}
}

type Scope = { organizationId: string; tediId: string };
// The slash cannot occur in a native note name, including a note named core.
export const tediMemoryKey = (kind: "core" | "note", name: string) =>
	kind === "core" ? "core/" : name;
const document = (key: string) => ({
	kind: key === "core/" ? ("core" as const) : ("note" as const),
	name: key === "core/" ? "core" : key,
});
const valueOf = (
	row: Pick<
		TediMemoryDocumentRow,
		"kind" | "sections" | "description" | "content" | "removed"
	>,
) =>
	row.kind === "core"
		? (row.sections ?? {})
		: row.removed
			? null
			: { description: row.description ?? "", content: row.content ?? "" };

/** Personal store, isolated by organization and tedi; document versions are revisions. */
export class TediMemoryAdapter implements MemoryAdapter {
	constructor(
		private readonly db: DbQueryClient,
		private readonly scope: Scope,
	) {}
	private predicate() {
		const tediMemoryDocuments = coreTable(this.db, schemaTediMemoryDocuments);
		return and(
			eq(tediMemoryDocuments.organizationId, this.scope.organizationId),
			eq(tediMemoryDocuments.tediId, this.scope.tediId),
		);
	}
	private documentPredicate(key: string) {
		const tediMemoryDocuments = coreTable(this.db, schemaTediMemoryDocuments);
		const { kind, name } = document(key);
		return and(
			this.predicate(),
			eq(tediMemoryDocuments.kind, kind),
			eq(tediMemoryDocuments.name, name),
		);
	}
	private async revision(row: TediMemoryDocumentRow): Promise<MemoryRevision> {
		if (row.revision) return structuredClone(row.revision);
		const value = valueOf(row);
		return {
			revisionId: row.id,
			key: tediMemoryKey(row.kind, row.name),
			revision: row.version,
			value,
			hash: await hashValue(value),
			writtenAt: row.createdAt,
			review: "pending",
			provenance: {
				actor: {
					id: row.authorId,
					kind: row.authorType === "reflection" ? "tedi" : row.authorType,
					organizationId: row.organizationId,
				},
				source: {
					surface:
						row.authorType === "reflection"
							? "tedi_memory_reflection"
							: "tedi_memory",
				},
			},
		};
	}
	/** Native writers retain their CAS, summaries and version-retention limits. */
	async appendDocument(
		params: AppendTediMemoryVersionParams,
		input?: MemoryWriteInput,
	): Promise<MemoryRevision | null> {
		if (
			params.organizationId !== this.scope.organizationId ||
			params.tediId !== this.scope.tediId
		)
			throw new Error("Memory document is outside this store");
		const revision = input
			? {
					...structuredClone(input),
					revisionId: params.id,
					revision: params.baseVersion + 1,
					hash: await hashValue(input.value),
					writtenAt: input.writtenAt ?? params.createdAt,
					review: input.review ?? "pending",
				}
			: await this.revision({
					...params,
					version: params.baseVersion + 1,
					revision: null,
					sections: params.sections ?? null,
					description: params.description ?? null,
					content: params.content ?? null,
					removed: params.removed ?? false,
				});
		return (await appendTediMemoryDocumentVersion(this.db, {
			...params,
			revision,
		}))
			? revision
			: null;
	}
	async write(input: MemoryWriteInput): Promise<MemoryRevision> {
		const target = { ...this.scope, ...document(input.key) };
		const current = await getCurrentTediMemoryDocument(this.db, target);
		return this.writeVersion(
			input,
			current?.version ?? 0,
			Number.MAX_SAFE_INTEGER,
		);
	}
	private async writeVersion(
		input: MemoryWriteInput,
		baseVersion: number,
		keepVersions: number,
	): Promise<MemoryRevision> {
		const target = { ...this.scope, ...document(input.key) };
		const value = input.value as {
			description?: unknown;
			content?: unknown;
		} | null;
		const description =
			typeof value?.description === "string" ? value.description : null;
		const content = typeof value?.content === "string" ? value.content : null;
		const sections =
			target.kind === "core" ? (input.value as Record<string, string>) : null;
		const revision = await this.appendDocument(
			{
				...target,
				id: crypto.randomUUID(),
				baseVersion,
				sections,
				description,
				content,
				removed: input.value === null,
				charCount:
					target.kind === "core"
						? Object.values(sections ?? {}).join("").length
						: (content?.length ?? 0),
				authorId: input.provenance.actor.id,
				authorType: input.provenance.actor.kind === "tedi" ? "tedi" : "user",
				changeSummary: input.rolledBackFrom
					? "Restored memory revision"
					: "Wrote memory revision",
				createdAt: input.writtenAt ?? new Date().toISOString(),
				keepVersions,
			},
			input,
		);
		if (!revision)
			throw new TediMemoryRevisionError(
				"CONFLICT",
				"Memory document changed concurrently",
			);
		return revision;
	}
	async history(key: string): Promise<MemoryRevision[]> {
		const tediMemoryDocuments = coreTable(this.db, schemaTediMemoryDocuments);
		const rows = await this.db
			.select()
			.from(tediMemoryDocuments)
			.where(this.documentPredicate(key))
			.orderBy(asc(tediMemoryDocuments.version));
		return Promise.all(rows.map((row) => this.revision(row)));
	}
	async read(key: string): Promise<MemoryEntry | null> {
		const history = await this.history(key);
		const current = history.at(-1);
		if (!current) return null;
		const approved = [...history]
			.reverse()
			.find((r) => r.review === "approved");
		return { key, current, ...(approved ? { approved } : {}) };
	}
	async list(prefix = ""): Promise<MemoryEntry[]> {
		const tediMemoryDocuments = coreTable(this.db, schemaTediMemoryDocuments);
		const rows = await this.db
			.selectDistinct({
				kind: tediMemoryDocuments.kind,
				name: tediMemoryDocuments.name,
			})
			.from(tediMemoryDocuments)
			.where(this.predicate())
			.orderBy(asc(tediMemoryDocuments.name));
		return Promise.all(
			rows
				.map((row) => tediMemoryKey(row.kind, row.name))
				.filter((key) => key.startsWith(prefix))
				.sort()
				.map(async (key) => (await this.read(key))!),
		);
	}
	async review(
		revisionId: string,
		decision: "approve" | "reject",
		reviewer: Actor,
		note?: string,
		receipt?: { key: string; changeRecordId: string },
	): Promise<MemoryRevision> {
		const tediMemoryDocuments = coreTable(this.db, schemaTediMemoryDocuments);
		const scope = receipt
			? this.documentPredicate(receipt.key)
			: this.predicate();
		const [row] = await this.db
			.select()
			.from(tediMemoryDocuments)
			.where(and(scope, eq(tediMemoryDocuments.id, revisionId)));
		if (!row)
			throw new TediMemoryRevisionError(
				"NOT_FOUND",
				`Unknown memory revision ${revisionId}`,
			);
		const revision = await this.revision(row);
		if (revision.review !== "pending")
			throw new TediMemoryRevisionError(
				"CONFLICT",
				`Revision ${revisionId} was already ${revision.review}`,
			);
		revision.review = decision === "approve" ? "approved" : "rejected";
		revision.reviewedBy = reviewer.id;
		revision.reviewedAt = new Date().toISOString();
		if (note) revision.reviewNote = note;
		if (receipt) revision.reviewChangeRecordId = receipt.changeRecordId;
		const [saved] = await this.db
			.update(tediMemoryDocuments)
			.set({ revision })
			.where(
				and(
					scope,
					eq(tediMemoryDocuments.id, revisionId),
					row.revision === null
						? isNull(tediMemoryDocuments.revision)
						: coreStore(this.db) === "postgres"
							? sql`${tediMemoryDocuments.revision} = ${jsonParameter(this.db, row.revision)}`
							: sql`${tediMemoryDocuments.revision} = ${JSON.stringify(row.revision)}`,
				),
			)
			.returning({ id: tediMemoryDocuments.id });
		if (!saved)
			throw new TediMemoryRevisionError(
				"CONFLICT",
				"Memory review changed concurrently",
			);
		return revision;
	}
	async rollback(
		key: string,
		toRevisionId: string,
		provenance: MemoryProvenance,
		options?: { enforceDocumentLimits: true },
	): Promise<MemoryRevision> {
		const history = await this.history(key);
		const current = history.at(-1);
		const target = history.find((r) => r.revisionId === toRevisionId);
		if (!current || !target)
			throw new TediMemoryRevisionError(
				"NOT_FOUND",
				`Revision ${toRevisionId} is not a revision of ${key}`,
			);
		const kind = document(key).kind;
		if (options && target === current)
			throw new TediMemoryRevisionError(
				"CONFLICT",
				"Choose an earlier memory revision",
			);
		if (
			options &&
			kind === "note" &&
			current.value === null &&
			target.value !== null &&
			(await listCurrentTediMemoryNotes(this.db, this.scope)).length >=
				TEDI_MEMORY_NOTE_COUNT_LIMIT
		)
			throw new TediMemoryRevisionError(
				"CONFLICT",
				"Remove or merge another note before restoring this one",
			);
		const input = {
			key,
			value: target.value,
			provenance,
			review:
				target.review === "approved"
					? ("approved" as const)
					: ("pending" as const),
			rolledBackFrom: target.revisionId,
		};
		const limit =
			kind === "core"
				? TEDI_CORE_MEMORY_VERSIONS_KEPT
				: TEDI_MEMORY_NOTE_VERSIONS_KEPT;
		return this.writeVersion(
			input,
			current.revision,
			options ? limit : Number.MAX_SAFE_INTEGER,
		);
	}
}
