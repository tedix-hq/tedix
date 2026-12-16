import * as z from "zod";
import { CalibrationItemsSchema } from "./evidence-calibration";

export const EvidenceInputSchema = z.object({
	subjectId: z.string().min(1).max(200).optional(),
	productId: z.string().min(1).max(200).optional(),
	url: z.string().url().max(2_048),
	quote: z.string().min(1).max(2_000),
	title: z.string().max(500).optional(),
	publishedDate: z.string().max(64).optional(),
	claim: z.string().max(2_000).optional(),
});

const WorkflowContextSchema = z.object({
	stepName: z.string(),
	stepCount: z.number(),
	stepType: z.string(),
	attempt: z.number(),
	phase: z.string(),
	ordinal: z.number(),
});

export const VerifyRequestSchema = z.object({
	items: z.array(EvidenceInputSchema).min(1).max(50),
	workflow: WorkflowContextSchema,
});

const ClaimInputSchema = z.object({
	id: z.string().min(1).max(200),
	kind: z.enum(["observation", "causal", "recommendation"]),
	evidenceIds: z.array(z.string().min(1).max(200)).max(50),
	text: z.string().max(2_000).optional(),
});

export const ScoreRequestSchema = z.object({
	claims: z.array(ClaimInputSchema).max(200),
	// Accepted for ergonomics only. Nothing but the `id` is honored: every
	// status is re-read from the sealed host-written record below.
	evidence: z
		.array(z.object({ id: z.string().min(1).max(200) }).loose())
		.max(200)
		.optional(),
});

export const CalibrateRequestSchema = z.object({
	// Item shape + bounds live in evidence-calibration (pure, unit-testable in Bun);
	// the workflow-context requirement is the same one verify/score carry.
	items: CalibrationItemsSchema,
	workflow: WorkflowContextSchema,
});

// Research cache — memoize the expensive, variable DISCOVERY phase (firecrawl
// search + agents) so a repeat run in the same week reuses identical evidence
// instead of re-rolling it. Not a trust boundary: it stores public web research,
// not verdicts (verify/score still run host-side on whatever comes out). `workflow`
// rides along on every env.EVIDENCE call; the cache ignores it.
export const CacheGetRequestSchema = z.object({
	key: z.string().min(1).max(400),
	/** Treat entries older than this as a miss (freshness bound). */
	maxAgeMs: z
		.number()
		.int()
		.positive()
		.max(90 * 24 * 3_600_000)
		.optional(),
	workflow: WorkflowContextSchema.optional(),
});

export const CachePutRequestSchema = z.object({
	key: z.string().min(1).max(400),
	value: z.unknown(),
	workflow: WorkflowContextSchema.optional(),
});
