import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import {
	buildCalibrationResults,
	CalibrationItemsSchema,
} from "../src/evidence-calibration";
import {
	type EvidenceItem,
	evaluateGroundingPolicy,
	evidenceItemId,
	exactQuoteMatch,
	extractScrapedMarkdown,
	judgeExchangeArtifactPath,
	PLATFORM_EVIDENCE_MANIFEST,
	readResearchCache,
	researchCachePath,
	scoreGrounding,
	selectCitedPassage,
	writeResearchCache,
} from "../src/evidence-core";
import {
	type EntailmentJudge,
	type EntailmentVerdict,
	resolveEntailmentLabel,
	runEntailmentJudge,
	sealedVerdict,
	verifyJudgeSpan,
} from "../src/evidence-entailment";
import { DISPATCH_SHIM } from "../src/runner";
import { WORKFLOW_FETCH_GATE_MODULE } from "../src/runner-fetch-gate";

const claim = "The heatwave caused the 41% increase in fan sales.";
const causalSpan = "The retailer said the heatwave drove fan sales up by 41%.";
const correlationPage =
	"Fan sales rose by 41% over the previous week. Separately, meteorologists reported a heatwave.";
const causalItem = { id: "causal", claim, passage: causalSpan };
const correlationItem = { id: "correlation", claim, passage: correlationPage };

test("exact quotes tolerate typographic differences but reject accidental or absent hits", () => {
	expect(
		exactQuoteMatch(
			"The retailer said “fans sold out in every store this week”.",
			'"FANS sold  out in every store this week"',
		),
	).toBe(true);
	expect(exactQuoteMatch(correlationPage, "rose by 41%")).toBe(false);
	expect(exactQuoteMatch(causalSpan, claim)).toBe(false);
});

test("the passage window excludes distant support for a claim", () => {
	const methods = "Rankings are derived from aggregated retailer feeds.";
	const page = `${causalSpan}\n\n${"filler. ".repeat(400)}\n\n${methods}`;
	const passage = selectCitedPassage(page, methods, 600);
	expect(passage).toContain(methods);
	expect(passage).not.toContain(causalSpan);
});

test("a judge cannot borrow a sibling's span or retry a rejected citation", async () => {
	const calls: string[][] = [];
	const judge: EntailmentJudge = async (items) => {
		calls.push(items.map((item) => item.id));
		return items.map(({ id }) => ({
			id,
			label: " Attributable ",
			span: causalSpan,
		}));
	};
	const { verdicts, stats } = await runEntailmentJudge(
		[causalItem, correlationItem],
		judge,
	);
	expect(calls).toEqual([["causal", "correlation"]]);
	expect(verdicts.get("causal")).toMatchObject({
		status: "attributable",
		span: causalSpan,
		spanVerified: true,
	});
	expect(verdicts.get("correlation")).toMatchObject({
		label: "attributable",
		status: "unsupported",
		reason: "judge_span_unverified",
		spanVerified: false,
	});
	expect(stats).toMatchObject({ unavailable: 0, spanRejected: 1 });
});

test("a short span or an unverifiable source cannot ground a claim", () => {
	const verdict = { id: "causal", label: "attributable", span: causalSpan };
	expect(resolveEntailmentLabel(verdict)?.status).toBe("unsupported");
	expect(
		resolveEntailmentLabel(
			{ ...verdict, span: "fan sales" },
			"batch",
			causalSpan,
		),
	).toMatchObject({ status: "unsupported", reason: "judge_span_unverified" });
});

test("long verbatim spans remain verifiable when bounded for storage", () => {
	const passage = `${causalSpan} ${correlationPage.repeat(20)}`;
	const check = verifyJudgeSpan(passage, passage);
	expect(check.ok).toBe(true);
	expect(check.span?.length).toBeLessThanOrEqual(600);
});

test.each([
	["unsure", "extrapolatory"],
	["contradictory", "contradictory"],
	["probably yes?", "unsupported"],
] as const)(
	"judge label %s resolves to %s without support",
	(label, status) => {
		expect(resolveEntailmentLabel({ id: "causal", label })).toMatchObject({
			status,
			spanVerified: false,
		});
	},
);

test("the judge retries omitted items, isolates persistent gaps, and repairs a missing span", async () => {
	const items = ["first", "retry", "solo", "repair", "next"].map((id) => ({
		...causalItem,
		id,
	}));
	const calls: string[][] = [];
	const judge: EntailmentJudge = async (batch) => {
		calls.push(batch.map((item) => item.id));
		const reply: EntailmentVerdict[] = [];
		for (const { id, passage } of batch) {
			if (id === "retry" && calls.length === 1) continue;
			if (id === "solo" && batch.length > 1) continue;
			reply.push({
				id,
				label: "attributable",
				span: id === "repair" && calls.length === 1 ? undefined : passage,
			});
		}
		return reply;
	};
	const { verdicts, stats } = await runEntailmentJudge(items, judge);
	expect(calls.every((batch) => batch.length <= 4)).toBe(true);
	expect(verdicts.get("retry")?.recovery).toBe("retry");
	expect(verdicts.get("solo")?.recovery).toBe("item_fallback");
	expect(verdicts.get("repair")?.recovery).toBe("span_repair");
	expect(items.every(({ id }) => verdicts.get(id)?.spanVerified)).toBe(true);
	expect(stats).toMatchObject({
		recoveredByRetry: 1,
		recoveredByItemFallback: 1,
		spanRepaired: 1,
	});
});

test.each([
	["missing", null],
	[
		"throwing",
		async () => {
			throw new Error("judge unavailable");
		},
	],
] as const)("a %s judge leaves the item unverified", async (_name, judge) => {
	const { verdicts, stats } = await runEntailmentJudge([causalItem], judge);
	expect(verdicts.size).toBe(0);
	expect(stats.unavailable).toBe(1);
});

test("the sealed exchange distinguishes a rejected citation from a refusal", () => {
	const items = [causalItem, correlationItem];
	expect(
		sealedVerdict(
			{ id: "causal", label: "attributable", span: causalSpan },
			items,
		),
	).toMatchObject({ span: causalSpan, spanVerified: true });
	expect(
		sealedVerdict(
			{ id: "correlation", label: "attributable", span: causalSpan },
			items,
		),
	).toMatchObject({
		spanVerified: false,
		spanRejection: "judge_span_unverified",
	});
	expect(
		sealedVerdict({ id: "causal", label: " Attributable " }, items),
	).toMatchObject({ spanVerified: false, spanRejection: "judge_span_missing" });
	expect(
		sealedVerdict({ id: "correlation", label: "extrapolatory" }, items),
	).toEqual({
		id: "correlation",
		label: "extrapolatory",
		span: null,
		spanVerified: null,
	});
});

test("artifact identities distinguish colliding items and repeated judge exchanges", () => {
	const ordinal = evidenceItemId(0);
	expect(evidenceItemId(1)).not.toBe(ordinal);
	expect(evidenceItemId(0, "abcdef0123456789")).not.toBe(ordinal);
	expect(evidenceItemId(0, "abcdef0123456789")).not.toBe(
		evidenceItemId(0, "12345678abcdef00"),
	);

	const promptHash = "abcdef0123456789abcdef";
	const first = judgeExchangeArtifactPath(1, promptHash);
	expect(judgeExchangeArtifactPath(2, promptHash)).not.toBe(first);
	expect(judgeExchangeArtifactPath(1, "12345678abcdef009876")).not.toBe(first);
});

function evidence(
	id: string,
	fields: Pick<EvidenceItem, "status" | "reason" | "stage"> &
		Partial<EvidenceItem>,
): EvidenceItem {
	return {
		id,
		subjectId: null,
		url: `https://example.test/${id}`,
		title: null,
		publishedDate: null,
		quote: causalSpan,
		claim,
		sha256: "deadbeef",
		fetchedAt: "2026-07-13T00:00:00.000Z",
		verified: fields.status === "attributable",
		digest: `digest-${id}`,
		...fields,
	};
}

test("grounding and policy use checked evidence rather than the raw judge label", () => {
	const summary = scoreGrounding({
		claims: [
			{ id: "observation", kind: "observation", evidenceIds: ["exact"] },
			{ id: "grounded", kind: "causal", evidenceIds: ["repaired"] },
			{
				id: "fabricated",
				kind: "causal",
				evidenceIds: ["rejected", "unlinked", "contradiction"],
			},
			{ id: "unknown", kind: "causal", evidenceIds: ["unknown-id"] },
			{ id: "uncited", kind: "recommendation", evidenceIds: [] },
		],
		evidence: [
			evidence("exact", {
				stage: "exact",
				status: "attributable",
				reason: "exact_quote_found",
			}),
			evidence("repaired", {
				stage: "entailment",
				status: "attributable",
				reason: "entailment_supported",
				judge: {
					label: "attributable",
					model: "test",
					recovery: "span_repair",
					spanVerified: true,
				},
			}),
			evidence("rejected", {
				stage: "entailment",
				status: "unsupported",
				reason: "judge_span_unverified",
				judge: {
					label: "attributable",
					model: "test",
					recovery: "batch",
					spanVerified: false,
				},
			}),
			evidence("unanswered", {
				stage: "entailment",
				status: "unsupported",
				reason: "entailment_unavailable",
			}),
			evidence("unlinked", {
				stage: "entailment",
				status: "extrapolatory",
				reason: "entailment_extrapolatory",
				judge: { label: "extrapolatory", model: "test", recovery: "retry" },
			}),
			evidence("contradiction", {
				stage: "entailment",
				status: "contradictory",
				reason: "entailment_contradictory",
				judge: {
					label: "contradictory",
					model: "test",
					recovery: "item_fallback",
				},
			}),
		],
	});
	expect(summary).toMatchObject({
		exactMatches: 1,
		entailedMatches: 1,
		causalGroundingScore: 1 / 3,
		groundingScore: 2 / 5,
		judge: {
			requested: 5,
			unavailable: 1,
			recoveredByRetry: 1,
			recoveredByItemFallback: 1,
			spanRejected: 1,
			spanRepaired: 1,
		},
		unsupported: [
			{
				claimId: "fabricated",
				statuses: ["unsupported", "extrapolatory", "contradictory"],
				reason: "no_attributable_evidence",
			},
			{ claimId: "unknown", statuses: [], reason: "no_attributable_evidence" },
			{ claimId: "uncited", statuses: [], reason: "no_evidence_cited" },
		],
	});
	const policy = { required: true, minCausalScore: 1 };
	expect(evaluateGroundingPolicy(policy, null)).toMatchObject({
		verdict: "warn",
		code: "grounding_score_not_called",
	});
	const warning = evaluateGroundingPolicy(policy, summary);
	expect(warning).toMatchObject({
		verdict: "warn",
		code: "grounding_below_min_causal_score",
	});
	expect(warning.message).toContain("fabricated");
	expect(
		evaluateGroundingPolicy({ ...policy, minCausalScore: 1 / 3 }, summary)
			.verdict,
	).toBe("ok");
});

test("an empty claim list has a defined score", () => {
	expect(scoreGrounding({ claims: [], evidence: [] })).toMatchObject({
		causalGroundingScore: 1,
		groundingScore: 1,
	});
});

test.each([
	["bare", "# md", "# md"],
	["object", { markdown: "# md" }, "# md"],
	["wrapped", { data: { markdown: "# md" } }, "# md"],
	["unrecognized", { nope: 1 }, ""],
] as const)(
	"extracts markdown from a %s scrape response",
	(_name, result, expected) => {
		expect(extractScrapedMarkdown(result)).toBe(expected);
	},
);

test("calibration preserves input order and exposes rejected and missing verdicts", async () => {
	const missing = { ...causalItem, id: "missing" };
	const items = [correlationItem, missing, causalItem];
	expect(CalibrationItemsSchema.safeParse(items).success).toBe(true);
	const { verdicts } = await runEntailmentJudge(items, async () => [
		{ id: "causal", label: "attributable", span: causalSpan },
		{ id: "correlation", label: "attributable", span: causalSpan },
	]);
	expect(buildCalibrationResults(items, verdicts)).toMatchObject([
		{
			id: "correlation",
			label: "attributable",
			status: "unsupported",
			reason: "judge_span_unverified",
		},
		{
			id: "missing",
			label: null,
			status: "unsupported",
			reason: "entailment_unavailable",
		},
		{
			id: "causal",
			status: "attributable",
			span: causalSpan,
			spanVerified: true,
		},
	]);
});

test.each([
	["empty", []],
	[
		"over 30 items",
		Array.from({ length: 31 }, (_, i) => ({ ...causalItem, id: String(i) })),
	],
	["missing passage", [{ id: "missing", claim }]],
	["oversized passage", [{ ...causalItem, passage: "x".repeat(4_001) }]],
	["duplicate ids", [causalItem, { ...correlationItem, id: causalItem.id }]],
] as const)("rejects a calibration set with %s", (_name, input) => {
	expect(CalibrationItemsSchema.safeParse(input).success).toBe(false);
});

test("evidence verification has only the platform scrape and judge capabilities", () => {
	expect(PLATFORM_EVIDENCE_MANIFEST.mcp).toEqual({
		firecrawl: ["firecrawl_scrape"],
		tedi: ["run_tedi_turn"],
	});
	expect(PLATFORM_EVIDENCE_MANIFEST.network).toBe(false);
	expect(PLATFORM_EVIDENCE_MANIFEST.expectedAnnotations.destructive).toBe(
		false,
	);
});

test("the dispatch shim exposes evidence only through engine-owned step coordinates", async () => {
	class PermanentError extends Error {}
	const context = new AsyncLocalStorage();
	// Load the generated modules with the same helpers and step context in Bun.
	const importedHelpers = DISPATCH_SHIM.match(
		/import \{([^{}]+)\} from "\.\/workflow-fetch-gate\.js";/,
	)![1]!;
	const stripImports = (source: string) =>
		source.replace(/import [\s\S]*? from [^;]+;/g, "");
	const helpers = new Function(
		"NonRetryableError",
		"workflowCallContext",
		`${stripImports(WORKFLOW_FETCH_GATE_MODULE).replace(/export /g, "")}; return {${importedHelpers}};`,
	)(PermanentError, context);
	const bridgeCalls: unknown[] = [];
	const bindings = {
		__RUN_CONTEXT__: { runId: "run", executionEpoch: 0 },
		__MCP_BRIDGE__: { call: async () => undefined },
		__ARTIFACT_BRIDGE__: { record: async () => undefined },
		__EVIDENCE_BRIDGE__: {
			verify: async (input: unknown) => {
				bridgeCalls.push(input);
			},
			seal: async () => {
				throw new Error("tenant reached the seal method");
			},
		},
	};
	const userMod = {
		async run(_event, step, env) {
			expect(env.__EVIDENCE_BRIDGE__).toBeUndefined();
			expect(env.EVIDENCE.seal).toBeUndefined();
			await expect(env.EVIDENCE.verify({})).rejects.toThrow(
				"EVIDENCE_OUTSIDE_STEP",
			);
			expect(bridgeCalls).toHaveLength(0);
			await step.do("verify claim", async () => {
				await expect(env.EVIDENCE.score({})).rejects.toThrow(
					"EVIDENCE_BRIDGE_MISSING",
				);
				await env.EVIDENCE.verify({ workflow: { stepName: "spoofed" } });
			});
		},
	};
	const Workflow = new Function(
		"WorkflowEntrypoint",
		"NonRetryableError",
		"workflowCallContext",
		"userMod",
		...Object.keys(helpers),
		`${stripImports(DISPATCH_SHIM)
			.replace(/export class /g, "class ")
			.replace(
				"export default TenantSkillWorkflow;",
				"",
			)}; return TenantSkillWorkflow;`,
	)(
		class {
			env = bindings;
		},
		PermanentError,
		context,
		userMod,
		...Object.values(helpers),
	);
	await new Workflow().run(
		{ payload: {} },
		{
			do: async (name, configOrCallback, callback) =>
				(callback ?? configOrCallback)({
					attempt: 1,
					step: { name, count: 1 },
				}),
		},
	);
	expect(bridgeCalls).toMatchObject([
		{ workflow: { stepName: "verify claim" } },
	]);
});

test("research cache keys stay under the host skill's prefix", () => {
	const suffix = "../../another-skill/result";
	expect(researchCachePath("own-skill", suffix)).toMatch(
		/^research-cache\/own-skill\/[^/]+\.json$/,
	);
	expect(researchCachePath("another-skill", suffix)).not.toBe(
		researchCachePath("own-skill", suffix),
	);
	expect(researchCachePath("own-skill", "a-different-key")).not.toBe(
		researchCachePath("own-skill", suffix),
	);
});

test("research cache returns fresh data and treats stale or unreadable data as a miss", () => {
	const nowMs = 1_000_000;
	const value = { products: [{ name: "PANINI" }] };
	const body = writeResearchCache({
		skillId: "skill",
		key: "week",
		value,
		nowMs,
	});
	expect(
		readResearchCache(body, { nowMs: nowMs + 1_000, maxAgeMs: 60_000 }),
	).toEqual({ hit: true, value, ageMs: 1_000 });
	expect(
		readResearchCache(body, { nowMs: nowMs + 120_000, maxAgeMs: 60_000 }),
	).toMatchObject({ hit: false, value: null });
	expect(readResearchCache(body, { nowMs: nowMs + 120_000 }).hit).toBe(true);
	expect(readResearchCache("{not json", { nowMs }).hit).toBe(false);
});
