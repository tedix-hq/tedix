import { createHash } from "node:crypto";
import type {
	Fact,
	MemoryFactHistoryInputSchema,
	MemoryFactRollbackInputSchema,
} from "@tedix/api-contract/schemas/memory-graph";
import type {
	CorrectMemoryInputSchema,
	ForgetMemoryInputSchema,
	MemoryBrowseInputSchema,
} from "@tedix/api-contract/schemas/memory-browser";
import type { MemoryRevisionReceiptSchema } from "@tedix/api-contract/schemas/memory-revision";
import type * as z from "zod";
import { now, OUTPUT_DOCUMENT, RpcError } from "./local-fixtures/core";

const texts = [
	"Always discover the namespace first before calling a connected tool.",
	"Keep customer-facing drafts short and include the source of each claim.",
	"Confirm the current organization before making changes.",
	"Check the latest evidence before closing a work item.",
	"Use the staging workspace to validate changes before release.",
];
const sampleFacts: Fact[] = Array.from({ length: 47 }, (_, i) => ({
	id: `fixture-memory-${i + 1}`,
	organizationId: "fixture-orchard",
	content: `${texts[i % texts.length]}${i >= texts.length ? ` Reference ${i + 1}.` : ""}`,
	summary: `${texts[i % texts.length]}${i >= texts.length ? ` Reference ${i + 1}.` : ""}`,
	factType: "technical",
	confidence: 0.55 + (i % 5) * 0.1,
	source: "conversation://fixture-planning",
	domainId: i % 2 === 0 ? "fixture-engineering" : "fixture-operations",
	visibility: "org",
	memoryScope: "org",
	accessCount: 2,
	usageCount: 1,
	createdAt: "2026-01-01T10:00:00.000Z",
	updatedAt: new Date(Date.UTC(2026, 9, 20, 10, 0, -i)).toISOString(),
	lastAccessedAt: "2026-01-01T10:00:00.000Z",
	metadata: {
		evidence: {
			source: "conversation://fixture-planning",
			quote: texts[i % texts.length]!,
		},
		history: [
			{
				reason: "Verified against the workspace guide",
				at: "2026-10-20T10:00:00.000Z",
			},
		],
	},
}));

Object.assign(sampleFacts[5]!, {
	content: "Maya reviews the usefulness and tone of Reddit reply drafts.",
	summary: null,
	source: `doc://${OUTPUT_DOCUMENT}?revision=1`,
	metadata: null,
});
Object.assign(sampleFacts[6]!, {
	content: "The Reddit review includes six subreddits.",
	summary: null,
	source: `doc://${OUTPUT_DOCUMENT}`,
	metadata: null,
});
Object.assign(sampleFacts[7]!, {
	content: "Refunds above 500 EUR need a second approver.",
	summary: null,
	source: "doc://policies/refunds.md",
	sourceUrl: "https://example.com/policies/refunds",
	metadata: null,
});

const sampleGaps: Fact[] = sampleFacts.slice(0, 9).map((fact, i) => ({
	...fact,
	id: `fixture-memory-gap-${i + 1}`,
	factType: "gap",
	summary: null,
	content: `What evidence supports this memory? ${fact.content}`,
}));

type RevisionReceipt = z.output<typeof MemoryRevisionReceiptSchema>;
type Revision = { content: string; receipt: RevisionReceipt };
const facts = new Map<string, Fact>();
const history = new Map<string, Revision[]>();

export function resetMemoryPageFixtures() {
	facts.clear();
	history.clear();
	for (const fact of [...sampleFacts, ...sampleGaps]) facts.set(fact.id, fact);
}
resetMemoryPageFixtures();

function findFact(factId: string) {
	const fact = facts.get(factId);
	if (!fact) throw new RpcError("NOT_FOUND", "Memory not found");
	return fact;
}

function revisionFor(
	fact: Fact,
	revision: number,
	review: RevisionReceipt["review"],
	rolledBackFrom?: string,
): Revision {
	return {
		content: fact.content,
		receipt: {
			revisionId: `${fact.id}:${revision}`,
			revision,
			hash: createHash("sha256")
				.update(JSON.stringify(fact.content))
				.digest("hex"),
			writtenAt: fact.updatedAt ?? fact.createdAt ?? "",
			review,
			...(rolledBackFrom ? { rolledBackFrom } : {}),
			provenance: {},
		},
	};
}

function factHistory(fact: Fact) {
	return history.get(fact.id) ?? [revisionFor(fact, 1, "pending")];
}

function saveRevision(fact: Fact, updated: Fact, restoredFrom?: string) {
	const previous = factHistory(fact);
	const revision = revisionFor(
		updated,
		previous.length + 1,
		restoredFrom ? "pending" : "approved",
		restoredFrom,
	);
	facts.set(fact.id, updated);
	history.set(fact.id, [revision, ...previous]);
	return revision.receipt;
}

const relatedPairs = [
	["fixture-memory-1", "fixture-memory-3"],
	["fixture-memory-2", "fixture-memory-4"],
] as const;

export const memoryPageHandlers = {
	"memoryGraph/browse": memoryBrowseFixture,
	"memoryGraph/listDomains": memoryDomainFixture,
	"memoryGraph/correct": (input: z.input<typeof CorrectMemoryInputSchema>) => {
		const content =
			typeof input?.content === "string" ? input.content.trim() : "";
		if (!content || content.length > 4000)
			throw new RpcError("BAD_REQUEST", "Enter the corrected memory text");
		const fact = findFact(input.factId);
		const at = now();
		const updated: Fact = {
			...fact,
			content,
			summary: null,
			reviewStatus: "confirmed",
			lastVerifiedAt: at,
			updatedAt: at,
		};
		saveRevision(fact, updated);
		return { fact: updated };
	},
	"memoryGraph/forget": ({
		factId,
	}: z.input<typeof ForgetMemoryInputSchema>) => {
		findFact(factId);
		facts.delete(factId);
		history.delete(factId);
		return { factId };
	},
	"memoryGraph/listRevisions": ({
		factId,
		beforeRevision,
		includeContent,
		limit = 20,
	}: z.input<typeof MemoryFactHistoryInputSchema>) => ({
		revisions: factHistory(findFact(factId))
			.filter(
				({ receipt: { revision } }) =>
					beforeRevision === undefined || revision < beforeRevision,
			)
			.slice(0, limit)
			.map(({ receipt, content }) =>
				includeContent === true ? { ...receipt, content } : receipt,
			),
	}),
	"memoryGraph/rollbackRevision": ({
		factId,
		revisionId,
	}: z.input<typeof MemoryFactRollbackInputSchema>) => {
		const fact = findFact(factId);
		const prior = factHistory(fact).find(
			({ receipt }) => receipt.revisionId === revisionId,
		);
		if (!prior) throw new RpcError("NOT_FOUND", "Memory revision not found");
		return saveRevision(
			fact,
			{
				...fact,
				content: prior.content,
				summary: null,
				reviewStatus: "pending",
				updatedAt: now(),
			},
			revisionId,
		);
	},
	"memoryGraph/graph/traverse": ({
		startFactId,
		maxNodes = 80,
	}: {
		startFactId: string;
		maxNodes?: number;
	}) => {
		const start = facts.get(startFactId);
		if (!start) return { facts: [], edges: [] };
		// Sample edges are disjoint pairs, so traversing one hop reaches the whole component.
		const pair = relatedPairs.find(
			([source, target]) => source === startFactId || target === startFactId,
		);
		const other =
			pair && maxNodes > 1
				? facts.get(pair[0] === startFactId ? pair[1] : pair[0])
				: undefined;
		return {
			facts: (other ? [start, other] : [start]).map((fact, depth) => ({
				factId: fact.id,
				content: fact.content,
				summary: fact.summary ?? null,
				factType: fact.factType,
				confidence: fact.confidence,
				depth,
			})),
			edges:
				pair && other
					? [
							{
								sourceFactId: pair[0],
								targetFactId: pair[1],
								relationType: "related_to",
								strength: 0.8,
								context: null,
							},
						]
					: [],
		};
	},
};

export function memoryLifecycleFixture() {
	// All sample facts are active, with two reads each and no probation records.
	const rows = [...facts.values()];
	return {
		totalFacts: facts.size,
		goldCount: 0,
		probationCount: 0,
		tiers: (["active_mid", "active_high"] as const).map((tier) => {
			const high = tier === "active_high";
			const tierRows = rows.filter((fact) => fact.confidence >= 0.7 === high);
			return {
				tier,
				label: high ? "Active (high confidence)" : "Active (moderate)",
				count: tierRows.length,
				avgConfidence:
					tierRows.reduce((total, row) => total + row.confidence, 0) /
					(tierRows.length || 1),
			};
		}),
		confidenceHistogram: Array.from({ length: 10 }, (_, index) => ({
			bucket: `${index * 10}-${(index + 1) * 10}%`,
			count: rows.filter(
				({ confidence }) => Math.min(9, Math.floor(confidence * 10)) === index,
			).length,
		})),
	};
}

export function memoryBrowseFixture(
	input: z.input<typeof MemoryBrowseInputSchema>,
) {
	const candidates = input.factId
		? [...facts.values()]
		: input.view === "gaps"
			? sampleGaps
			: input.view === "contradictions"
				? sampleFacts.slice(0, 2)
				: input.view === "stale"
					? sampleFacts.slice(0, 14)
					: sampleFacts;
	const rows = candidates
		.map(({ id }) => facts.get(id))
		.filter((fact) => fact !== undefined)
		.filter(
			(fact) =>
				(!input.factId || fact.id === input.factId) &&
				(!input.search ||
					fact.content.toLowerCase().includes(input.search.toLowerCase())) &&
				(!input.domainId || fact.domainId === input.domainId) &&
				(input.minConfidence === undefined ||
					fact.confidence >= input.minConfidence),
		);
	rows.sort(
		(a, b) =>
			(input.orderBy === "confidence" ? b.confidence - a.confidence : 0) ||
			b.updatedAt!.localeCompare(a.updatedAt!),
	);
	const offset = input.offset ?? 0;
	const limit = input.limit ?? 20;
	return {
		facts: rows
			.slice(offset, offset + limit)
			.map((fact) => ({ ...fact, own: false })),
		nextOffset: offset + limit < rows.length ? offset + limit : null,
	};
}
function memoryDomainFixture() {
	return {
		domains: ["Engineering", "Operations"].map((name) => {
			const id = `fixture-${name.toLowerCase()}`;
			return {
				id,
				name,
				organizationId: "fixture-orchard",
				description: null,
				parentDomainId: null,
				factCount: [...facts.values()].filter((fact) => fact.domainId === id)
					.length,
				createdAt: null,
			};
		}),
	};
}
