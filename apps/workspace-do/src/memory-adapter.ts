import { CallNotApplied } from "./call-failure";
import { hashValue } from "@tedix/agent-governance/hash";
import { PERSONAL_AGENT_DEFAULTS } from "@tedix/api-contract/schemas/user-settings";
import {
	AREA_BRIEF_KEY,
	AREA_LESSON_PREFIX,
	type WorkspaceBrief,
	type WorkspaceMemoryChange,
	type WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	Actor,
	MemoryAdapter,
	MemoryEntry,
	MemoryProvenance,
	MemoryRevision,
	MemoryWriteInput,
} from "@tedix/agent-governance/types";
import type { MemoryPolicy } from "@tedix/api-contract/schemas/memory-policy";
import {
	CHAT_LESSON_PREFIX,
	CURATED_MEMORY_PREFIX,
	curatedValue,
	DAY_MS,
	excludedByPolicy,
	isCuratedActive,
} from "./workspace-memory-policy";
import type { WorkspaceStorage } from "./runtime";
import { linkWorkspaceMemoryChangeRecord } from "@tedix/db/queries/durable-sqlite/workspace-memory";
import {
	hasCuratedSource,
	listCuratedHeads,
	listCuratedHistory,
	readCuratedRevision,
	readPreviousRevision,
} from "./memory-curated-queries";
import {
	countApprovedKeys,
	hasRevisions,
	insertRevision,
	latestRevisionNumber,
	listEntries,
	listRecentReviewedLessons,
	listRevisions,
	readEntry,
	readKeyRevision,
	readPendingHeadKey,
	readRevision,
	selectPendingBriefRevisions,
	updateRevisionReview,
} from "./memory-queries";
import { MEMORY_SCHEMA } from "./memory-schema";

const MEMORY_MODE = "workspace-memory-mode";

/** Workspace-local revisions; graph memory retains its separate owner storage. */
export class SqlMemoryAdapter implements MemoryAdapter {
	constructor(private readonly storage: WorkspaceStorage) {
		storage.run(MEMORY_SCHEMA);
	}

	private async append(
		input: MemoryWriteInput,
		allow: (revision: number) => boolean,
		rolledBackFrom?: string,
	): Promise<MemoryRevision | null> {
		if (typeof input.key !== "string" || !input.key.trim())
			throw new CallNotApplied("Memory key must be nonempty");
		// Snapshot before hashing: a caller cannot change the persisted value during the await.
		const encoded = JSON.stringify(input);
		const snapshot = JSON.parse(encoded) as MemoryWriteInput;
		if (!("value" in snapshot))
			throw new CallNotApplied("Memory value must be JSON");
		const hash = await hashValue(snapshot.value);
		const head = latestRevisionNumber(this.storage, snapshot.key);
		if (!allow(head)) return null;
		const revision: MemoryRevision = {
			...snapshot,
			revisionId: crypto.randomUUID(),
			key: snapshot.key,
			revision: head + 1,
			value: snapshot.value,
			hash,
			writtenAt: snapshot.writtenAt ?? new Date().toISOString(),
			provenance: snapshot.provenance,
			review: snapshot.review ?? "pending",
			...(rolledBackFrom ? { rolledBackFrom } : {}),
		};
		// No await between allocating the revision and inserting it.
		insertRevision(this.storage, revision);
		return revision;
	}

	/** Called inside the workspace object's storage transaction. */
	importRevisions(revisions: MemoryRevision[]): { conflict: string | null } {
		for (const key of new Set(revisions.map((revision) => revision.key))) {
			if (key.startsWith(CURATED_MEMORY_PREFIX)) return { conflict: key };
			if (hasRevisions(this.storage, key)) return { conflict: key };
		}
		for (const revision of revisions) insertRevision(this.storage, revision);
		return { conflict: null };
	}

	memoryMode(privateLearning = false): WorkspaceMemoryMode {
		return (
			this.storage.get<{ mode: WorkspaceMemoryMode }>(MEMORY_MODE)?.mode ??
			(privateLearning
				? PERSONAL_AGENT_DEFAULTS.privateLearning.mode
				: "manual")
		);
	}

	setMemoryMode(mode: WorkspaceMemoryMode, author: string) {
		this.storage.put(MEMORY_MODE, {
			mode,
			author,
			writtenAt: new Date().toISOString(),
		});
		return { mode };
	}

	async write(input: MemoryWriteInput): Promise<MemoryRevision> {
		if (
			typeof input.key === "string" &&
			(input.key.startsWith(CURATED_MEMORY_PREFIX) ||
				input.key.startsWith(CHAT_LESSON_PREFIX))
		)
			throw new CallNotApplied(
				"Personal workspace memory is managed by its owner.",
			);
		const revision = await this.append(
			input,
			() => this.memoryMode() !== "off",
		);
		if (!revision)
			throw new CallNotApplied("Workspace memory learning is off.");
		return revision;
	}

	writeFirstProposal(
		input: Omit<MemoryWriteInput, "review">,
		allow: () => boolean = () => true,
	) {
		return this.append(
			{ ...input, review: "pending" },
			// Automatic mode also proposes when memory policy requires review.
			(head) => head === 0 && this.memoryMode() !== "off" && allow(),
		);
	}

	appendCurated(
		input: Omit<MemoryWriteInput, "review">,
		allow: (revision: number) => boolean,
		rolledBackFrom?: string,
	) {
		return this.append({ ...input, review: "approved" }, allow, rolledBackFrom);
	}

	curatedHeads(): MemoryRevision[] {
		return listCuratedHeads(this.storage);
	}

	/** In recall: saved, unexpired and not held back by a policy exclusion. */
	curatedInRecall(
		revision: MemoryRevision,
		policy: Pick<MemoryPolicy, "extraExclusions">,
		now?: string,
	) {
		const { topic, lesson } = curatedValue(revision);
		return (
			isCuratedActive(revision, now) &&
			!excludedByPolicy(`${topic}\n${lesson}`, policy)
		);
	}

	/** Lessons in recall now, which `activeNoteLimit` bounds. */
	activeCuratedCount(policy: Pick<MemoryPolicy, "extraExclusions">) {
		return this.curatedHeads().filter((revision) =>
			this.curatedInRecall(revision, policy),
		).length;
	}

	curatedRecall(
		ownerId: string,
		policy: Pick<MemoryPolicy, "extraExclusions">,
	): MemoryEntry[] {
		return this.curatedHeads()
			.filter(
				(revision) =>
					curatedValue(revision).ownerId === ownerId &&
					this.curatedInRecall(revision, policy),
			)
			.map((revision) => ({
				key: revision.key,
				current: revision,
				approved: revision,
			}));
	}

	curatedHistory(
		ownerId: string,
		scope: { since: string; until: string } | { source: string },
		limit = 40,
	): MemoryRevision[] {
		return listCuratedHistory(this.storage, ownerId, scope, limit);
	}

	hasCuratedSource(ownerId: string, sourceId: string): boolean {
		return hasCuratedSource(this.storage, ownerId, sourceId);
	}

	curatedRevision(
		ownerId: string,
		revisionId: string,
	): MemoryRevision | undefined {
		return readCuratedRevision(this.storage, ownerId, revisionId);
	}

	curatedPrevious(revision: MemoryRevision): MemoryRevision | undefined {
		return readPreviousRevision(this.storage, revision);
	}

	recentReviewedLessons(): MemoryRevision[] {
		return listRecentReviewedLessons(this.storage);
	}

	async brief(owner?: {
		id: string;
		policy: MemoryPolicy;
		privateLearning?: boolean;
	}): Promise<WorkspaceBrief> {
		const ownerId = owner?.id;
		const approvedKeys = countApprovedKeys(this.storage);
		const pending = selectPendingBriefRevisions(this.storage);
		const project = (revision: MemoryRevision) => ({
			key: revision.key,
			revisionId: revision.revisionId,
			revision: revision.revision,
			value: revision.value as JsonValue,
			writtenAt: revision.writtenAt,
			reviewedAt: revision.reviewedAt,
			source: revision.provenance.source.surface,
		});
		const approved = (await this.read(AREA_BRIEF_KEY))?.approved;
		const now = new Date();
		const since = new Date(
			now.getTime() - (owner?.policy.digestDays ?? 0) * DAY_MS,
		).toISOString();
		const heads = ownerId
			? this.curatedHeads().filter(
					(revision) => curatedValue(revision).ownerId === ownerId,
				)
			: [];
		const activeIds = new Set(
			heads
				.filter(
					(revision) =>
						owner &&
						this.curatedInRecall(revision, owner.policy, now.toISOString()),
				)
				.map((revision) => revision.revisionId),
		);
		const describe = (revision: MemoryRevision): WorkspaceMemoryChange => {
			const { topic, lesson, sourceId, reason, expiresAt } =
				curatedValue(revision);
			const active = activeIds.has(revision.revisionId);
			const head = heads.some(
				(entry) => entry.revisionId === revision.revisionId,
			);
			return {
				topic,
				lesson,
				sourceId,
				reason,
				expiresAt,
				head,
				active,
				heldBack:
					head && !active && isCuratedActive(revision, now.toISOString()),
				author: revision.provenance.actor.id,
				revisionId: revision.revisionId,
				writtenAt: revision.writtenAt,
			};
		};
		const current = heads.map(describe);
		const history = owner
			? this.curatedHistory(
					owner.id,
					{
						since,
						until: new Date(now.getTime() + 1).toISOString(),
					},
					owner.policy.digestLimit,
				).map(describe)
			: [];
		const expired = current
			.filter(
				(entry) =>
					entry.lesson !== null &&
					entry.expiresAt >= since &&
					entry.expiresAt <= now.toISOString(),
			)
			.map((entry) => ({
				...entry,
				writtenAt: entry.expiresAt,
				reason: `Expired after ${Math.round(
					(Date.parse(entry.expiresAt) - Date.parse(entry.writtenAt)) / DAY_MS,
				)} days.`,
			}));
		return {
			approvedBrief: approved ? project(approved) : null,
			approvedKeys: approvedKeys + activeIds.size,
			memoryMode: ownerId ? this.memoryMode(owner?.privateLearning) : "manual",
			canManageMemory: Boolean(ownerId),
			memoryDigest: [...history, ...expired]
				.sort((a, b) => b.writtenAt.localeCompare(a.writtenAt))
				.slice(0, owner?.policy.digestLimit ?? 0),
			memoryLessons: current,
			memoryPolicy: owner?.policy ?? null,
			activeLessonCount: activeIds.size,
			pendingCount: pending.total,
			pending: pending.revisions.map(project),
		};
	}

	async reviewBrief(
		revisionId: string,
		decision: "approve" | "reject",
		reviewer: Actor,
	) {
		const key = readPendingHeadKey(this.storage, revisionId);
		if (
			key === undefined ||
			(key !== AREA_BRIEF_KEY && !key.startsWith(AREA_LESSON_PREFIX))
		)
			return { reviewed: false };
		await this.review(revisionId, decision, reviewer);
		return { reviewed: true };
	}

	async read(key: string): Promise<MemoryEntry | null> {
		if (key.startsWith(CURATED_MEMORY_PREFIX)) return null;
		return readEntry(this.storage, key);
	}

	// SQLite's LIMIT -1 preserves the full list for callers such as memory export.
	async list(prefix = "", limit = -1): Promise<MemoryEntry[]> {
		return listEntries(this.storage, prefix, limit);
	}

	async history(key: string): Promise<MemoryRevision[]> {
		if (key.startsWith(CURATED_MEMORY_PREFIX)) return [];
		return listRevisions(this.storage, key);
	}

	recordChange(revision: MemoryRevision, changeRecordId: string): void {
		linkWorkspaceMemoryChangeRecord(
			this.storage,
			revision.revisionId,
			changeRecordId,
		);
		revision.provenance.changeRecordId = changeRecordId;
	}

	async review(
		revisionId: string,
		decision: "approve" | "reject",
		reviewer: Actor,
		note?: string,
	): Promise<MemoryRevision> {
		const revision = readRevision(this.storage, revisionId);
		if (!revision)
			throw new CallNotApplied(`Unknown memory revision ${revisionId}`);
		if (
			revision.key.startsWith(CURATED_MEMORY_PREFIX) ||
			revision.review !== "pending"
		)
			throw new CallNotApplied(
				`Revision ${revisionId} was already ${revision.review}`,
			);
		revision.review = decision === "approve" ? "approved" : "rejected";
		revision.reviewedBy = reviewer.id;
		revision.reviewedAt = new Date().toISOString();
		if (note) revision.reviewNote = note;
		updateRevisionReview(this.storage, revision);
		return revision;
	}

	async rollback(
		key: string,
		toRevisionId: string,
		provenance: MemoryProvenance,
	): Promise<MemoryRevision> {
		if (
			key.startsWith(CURATED_MEMORY_PREFIX) ||
			key.startsWith(CHAT_LESSON_PREFIX)
		)
			throw new CallNotApplied(
				"Personal workspace memory is managed by its owner.",
			);
		const target = readKeyRevision(this.storage, key, toRevisionId);
		if (!target)
			throw new CallNotApplied(
				`Revision ${toRevisionId} is not a revision of ${key}`,
			);
		const revision = await this.append(
			{
				key,
				value: target.value,
				provenance,
				review: target.review === "approved" ? "approved" : "pending",
			},
			() => this.memoryMode() !== "off",
			toRevisionId,
		);
		if (!revision)
			throw new CallNotApplied("Workspace memory learning is off.");
		return revision;
	}
}
