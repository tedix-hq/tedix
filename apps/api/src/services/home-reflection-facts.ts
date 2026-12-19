import type { DbClient } from "@tedix/db/client";
import { hasActiveMemoryFactSource } from "@tedix/db/queries/home-reflection";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import {
	createFact,
	findFactBySourceHash,
	recordFactVerification,
} from "@tedix/db/queries/memory-graph/facts";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	buildBrainWriteQualityEnvelope,
	mergeBrainWriteMetadata,
} from "./brain-write-quality";
import { backgroundOrganizationMemoryRecorder } from "./organization-memory-binding";

/** Max facts written per org per cycle — prevents noise bursts. */
export const MAX_FACTS_PER_CYCLE = 50;

const PRODUCER_NAME = "home-reflection";
const DOMAIN_NAME = "operations";

export interface DecisionFact {
	content: string;
	tediId: string | null;
	childRunId: string | null;
	eventId: string;
	action: string;
}

export interface HomeReflectionBudget {
	factsWritten: number;
	factsSkipped: number;
	budgetHit: boolean;
}

async function contentHash(content: string): Promise<string> {
	const buf = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(content.trim().toLowerCase()),
	);
	return [...new Uint8Array(buf)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

export async function writeFact(
	db: DbClient,
	orgId: string,
	fact: DecisionFact,
): Promise<"written" | "skipped" | "budget-exceeded"> {
	const sourceUri = `home:reflection:${orgId}:${fact.eventId}`;

	// Per-event source dedup: skip if we already wrote this event
	const alreadyWritten = await hasActiveMemoryFactSource(db, {
		organizationId: orgId,
		source: sourceUri,
	});
	if (alreadyWritten) return "skipped";

	const hash = await contentHash(fact.content);

	// Content-hash dedup: exact same content already in memory — boost instead of insert
	const existingByHash = await findFactBySourceHash(
		db,
		{ organizationId: orgId },
		hash,
	);
	if (existingByHash) {
		await recordFactVerification(
			db,
			{ organizationId: orgId },
			existingByHash.id,
			1.01,
		);
		return "skipped";
	}

	const domain = await getOrCreateDomain(
		db,
		{ organizationId: orgId },
		DOMAIN_NAME,
	);
	const visibility = "org";
	// Confidence <= 0.7: operator can reverse a decision (probationary by default)
	const requestedConfidence = 0.65;

	const metadata: Record<string, unknown> = {
		producer: PRODUCER_NAME,
		sourceKind: "brain-reflection",
		expectedUse:
			"Surface operator intent patterns to future kernel planning and tedi allocation",
		confidenceReason:
			"Explicit operator action from audit log; decision is reversible",
		homeProducer: "home-reflection",
		decisionAction: fact.action,
		...(fact.childRunId ? { homeChildRunId: fact.childRunId } : {}),
		...(fact.tediId ? { decisionTediId: fact.tediId } : {}),
	};

	const writeQuality = buildBrainWriteQualityEnvelope({
		content: fact.content,
		domain: DOMAIN_NAME,
		confidence: requestedConfidence,
		priority: "active",
		source: sourceUri,
		sourceHash: hash,
		metadata,
	});
	const mergedMeta = mergeBrainWriteMetadata(metadata, writeQuality);

	const factId = crypto.randomUUID();
	const createdAt = new Date().toISOString();
	const created = await createFact(
		db,
		{
			id: factId,
			organizationId: orgId,
			tediId: fact.tediId ?? null,
			domainId: domain.id,
			content: fact.content,
			summary: fact.content.slice(0, 100),
			factType: "decision",
			confidence: writeQuality.confidenceApplied,
			validTo: null,
			archivedAt: null,
			priority: writeQuality.priorityApplied,
			status: "probation",
			validFrom: createdAt,
			source: sourceUri,
			sourceSessionId: null,
			sourceUrl: null,
			sourceHash: hash,
			metadata: toJsonRecord(mergedMeta),
			visibility,
			accessCount: 0,
		},
		backgroundOrganizationMemoryRecorder(
			db,
			"home-reflection-producer",
			"create",
		),
	).catch((error: unknown) => {
		if (error instanceof FactChangeBudgetExceeded) return null;
		throw error;
	});
	return created === null ? "budget-exceeded" : "written";
}
