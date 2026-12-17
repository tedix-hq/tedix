import { describe, expect, it } from "bun:test";
import * as z from "zod";
import {
	reviewCheckResultInstruction,
	validateCheckResult,
	verifyRepositoryLaneResult,
	type ExistingLaneResult,
} from "./lane-result";
import { CodexLaneResultJsonSchema } from "./lane-result-normalize";
import { parseCodexLaneResult, parseLaneResult } from "./lane-result-parse";
import type { LaneResult, LaneResultDeclaration } from "./lane-result-schema";
import {
	laneWaitResponse,
	laneWaitTerminal,
	reconcileLaneResultFence,
	LaneResultWorkMismatchError,
	type LaneWait,
} from "./lane-wait";

const wait: LaneWait = {
	outcome: "waiting_on_user",
	workItemId: "11111111-1111-4111-8111-111111111111",
	workVersion: 2,
	contractVersion: 1,
	outcomeText: "Confirm owner controls",
	interactionId: "22222222-2222-4222-8222-222222222222",
	requestVersion: 1,
	orgId: "33333333-3333-4333-8333-333333333333",
	userId: "fictional-owner",
};
const responseId = "44444444-4444-4444-8444-444444444444";
function interaction() {
	const at = "2026-10-31T12:00:00.000Z";
	return {
		request: {
			id: wait.interactionId,
			orgId: wait.orgId,
			workItemId: wait.workItemId,
			caseId: null,
			projectId: null,
			kind: "question",
			subject: "Confirm controls",
			prompt: "Confirm controls",
			requestedFromType: "user",
			requestedFromId: wait.userId,
			creatorType: "user",
			creatorId: "requester",
			creatorSessionId: null,
			state: "resolved",
			requestedAt: at,
			dueAt: null,
			expiresAt: null,
			resolvedAt: at,
			version: 2,
			metadata: {},
		},
		effectiveState: "resolved",
		canRespond: false,
		canCancel: false,
		responses: {
			data: [
				{
					id: responseId,
					requestId: wait.interactionId,
					responseKind: "answer",
					body: "Done; resume the check",
					artifactRef: null,
					artifactVersion: null,
					artifactDigest: null,
					resolvesRequest: true,
					respondedByType: "user",
					respondedById: wait.userId,
					respondedBySessionId: null,
					respondedAt: at,
					metadata: {},
				},
			],
			nextCursor: null,
			hasMore: false,
		},
	};
}

describe("structured lane results", () => {
	it("accepts a Check result attached to the preceding sentence", () => {
		const { interactionId, requestVersion, orgId, userId, ...base } = wait;
		const version = `commits ${"a".repeat(40)}`;
		const result = {
			...base,
			outcome: "review_verdict",
			verdict: "fail",
			coversVersion: version,
		} as const;
		const message = `The review found a defect.TEDIX_LANE_RESULT ${JSON.stringify(result)}`;
		expect(validateCheckResult(parseLaneResult(message), version)).toEqual(
			result,
		);
		expect(() =>
			parseLaneResult(
				`${message}\nTEDIX_LANE_RESULT ${JSON.stringify(result)}`,
			),
		).toThrow("one bounded");
	});

	it("rejects settlement fields for a different declared outcome", () => {
		const { interactionId, requestVersion, orgId, userId, ...base } = wait;
		const reply = JSON.stringify({
			...base,
			outcome: "completed",
			note: "Work is ready.",
			remaining: "The result is incomplete.",
		});
		expect(() => parseLaneResult(`TEDIX_LANE_RESULT ${reply}`)).toThrow(
			"remaining",
		);
		expect(() => parseCodexLaneResult(reply)).toThrow("remaining");
	});

	it("round trips every outcome through the Codex output schema", () => {
		const { interactionId, requestVersion, orgId, userId, ...base } = wait;
		const schema = z.fromJSONSchema(CodexLaneResultJsonSchema);
		const results: LaneResult[] = [
			{
				...base,
				outcome: "completed",
				note: "Verified in the runner.",
				summary: "The task is complete.",
				evidenceRefs: ["tedix://example/evidence"],
				existingCommits: ["a".repeat(40)],
			},
			{ ...base, outcome: "incomplete", remaining: "Tests have not passed" },
			{
				...base,
				outcome: "landed_unverified",
				unverified: "CI is pending",
				existingCommits: ["a".repeat(40)],
			},
			wait,
			{
				...base,
				outcome: "deferred",
				reason: "Measurement window",
				notBefore: "2026-12-01T00:00:00Z",
			},
			{
				...base,
				outcome: "already_satisfied",
				ciApprovalId: interactionId,
				commitSha: "a".repeat(40),
				runId: 123,
				workflowName: "Tests",
				minimumCommit: "b".repeat(40),
				rootCause: "A previous fix is verified",
			},
		];
		for (const result of results) {
			const output = {
				...Object.fromEntries(
					CodexLaneResultJsonSchema.required.map((key) => [key, null]),
				),
				...result,
			};
			expect(schema.safeParse(output).success).toBe(true);
			expect(parseCodexLaneResult(JSON.stringify(output))).toEqual(result);
		}
	});
	it("accepts verdict casing and a full SHA list while requiring the exact delivery", () => {
		const first = "a".repeat(40);
		const second = "b".repeat(40);
		const reviewVersion = `commits ${first}, ${second}`;
		const { workItemId, workVersion, contractVersion, outcomeText } = wait;
		const result = {
			workItemId,
			workVersion,
			contractVersion,
			outcomeText,
			outcome: "review_verdict" as const,
			verdict: " FAIL ",
			coversVersion: [second.toUpperCase(), first],
		};
		for (const parse of [
			parseCodexLaneResult,
			(json: string) => parseLaneResult(`TEDIX_LANE_RESULT ${json}`),
		]) {
			const parsed = parse(JSON.stringify(result));
			expect(parsed).toEqual({
				...result,
				verdict: "fail",
				coversVersion: reviewVersion,
			});
			expect(() => validateCheckResult(parsed, reviewVersion)).not.toThrow();
			expect(() => validateCheckResult(parsed, `commits ${first}`)).toThrow(
				"Invalid Check result",
			);
			expect(() =>
				parse(JSON.stringify({ ...result, coversVersion: ["abc"] })),
			).toThrow();
			expect(() =>
				parse(JSON.stringify({ ...result, verdict: "MAYBE" })),
			).toThrow();
		}
	});

	it("uses the runner's delivery version for omitted and equivalent Check versions", () => {
		const first = "a".repeat(40);
		const second = "b".repeat(40);
		const single = `commits ${first}`;
		const multiple = `commits ${first}, ${second}`;
		const attempt = "attempt 4f90bb5c-17d1-43c0-802a-089f8a78736c";
		const { workItemId, workVersion, contractVersion, outcomeText } = wait;
		const result = {
			workItemId,
			workVersion,
			contractVersion,
			outcomeText,
			outcome: "review_verdict",
			verdict: "pass",
		} as const;
		for (const [coversVersion, reviewVersion] of [
			[undefined, single],
			[null, attempt],
			[first, single],
			[`COMMITS ${second.toUpperCase()},${first}`, multiple],
		] as const) {
			const parsed = parseCodexLaneResult(
				JSON.stringify({ ...result, coversVersion }),
			);
			expect(validateCheckResult(parsed, reviewVersion)).toEqual({
				...result,
				coversVersion: reviewVersion,
			});
		}
		for (const coversVersion of [
			second,
			multiple,
			first.slice(0, 7),
			attempt,
		]) {
			const parsed = parseCodexLaneResult(
				JSON.stringify({ ...result, coversVersion }),
			);
			expect(() => validateCheckResult(parsed, single)).toThrow(
				"Invalid Check result",
			);
		}
	});

	it("shows a valid result example for each Check reply format", () => {
		const { workItemId, workVersion, contractVersion, outcomeText } = wait;
		const fence = { workItemId, workVersion, contractVersion, outcomeText };
		const reviewVersion = `commits ${"a".repeat(40)}`;
		for (const schemaResult of [true, false]) {
			const instructions = reviewCheckResultInstruction(
				true,
				schemaResult,
				reviewVersion,
				fence,
			);
			const example = instructions.split("\n").at(-1)!;
			const parsed = schemaResult
				? parseCodexLaneResult(example)
				: parseLaneResult(example);
			if (schemaResult) {
				expect(
					z
						.fromJSONSchema(CodexLaneResultJsonSchema)
						.safeParse(JSON.parse(example)).success,
				).toBe(true);
			}
			expect(parsed).toMatchObject({
				...fence,
				verdict: "pass",
				coversVersion: reviewVersion,
			});
			expect(() => validateCheckResult(parsed, reviewVersion)).not.toThrow();
		}
	});

	it("keeps the Check verdict and truncates each oversized finding", () => {
		const atLimit = "b".repeat(600);
		const result = {
			workItemId: wait.workItemId,
			workVersion: wait.workVersion,
			outcomeText: wait.outcomeText,
			outcome: "review_verdict",
			verdict: "fail",
			coversVersion: "result-1",
			findings: ["a".repeat(601), atLimit, "c".repeat(800)],
		} satisfies LaneResultDeclaration;
		const suffix = "… (see the Attempt log)";
		const expected = {
			...result,
			findings: [
				"a".repeat(600 - suffix.length) + suffix,
				atLimit,
				"c".repeat(600 - suffix.length) + suffix,
			],
		};
		const json = JSON.stringify(result);
		expect(parseCodexLaneResult(json)).toEqual(expected);
		expect(parseLaneResult(`TEDIX_LANE_RESULT ${json}`)).toEqual(expected);
	});
	it("settles a verdict whose echo drifted but fails one naming another Work Item", () => {
		const admitted = {
			workItemId: wait.workItemId,
			workVersion: 3,
			contractVersion: 1,
			outcomeText: wait.outcomeText,
		};
		const verdict: LaneResult = {
			...admitted,
			workVersion: 4,
			outcomeText: "Owner controls confirmed",
			outcome: "review_verdict",
			verdict: "pass",
			evidence: "Checked the live owner controls",
		};
		const warnings: string[] = [];
		expect(
			reconcileLaneResultFence(verdict, admitted, (m) => warnings.push(m)),
		).toEqual({ ...verdict, ...admitted });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("workVersion expected 3, got 4");
		expect(warnings[0]).toContain(
			'outcomeText expected "Confirm owner controls", got "Owner controls confirmed"',
		);
		expect(warnings[0]).not.toContain("contractVersion");
		expect(() =>
			reconcileLaneResultFence(
				{ ...verdict, workItemId: wait.orgId },
				admitted,
				() => {},
			),
		).toThrow(LaneResultWorkMismatchError);
	});
	it("settles a structured Check verdict without an echoed contract version", () => {
		const { contractVersion, ...echo } = {
			workItemId: wait.workItemId,
			workVersion: wait.workVersion,
			outcomeText: wait.outcomeText,
			contractVersion: 7,
		};
		const verdict = {
			...echo,
			outcome: "review_verdict",
			verdict: "pass",
			evidence: "Checked the owner controls",
		} as const;
		const admitted = { ...echo, contractVersion };
		const warnings: string[] = [];
		const result = validateCheckResult(
			parseLaneResult(`TEDIX_LANE_RESULT ${JSON.stringify(verdict)}`),
			undefined,
		);
		expect(
			reconcileLaneResultFence(result, admitted, (message) =>
				warnings.push(message),
			),
		).toEqual({ ...verdict, contractVersion });
		expect(warnings).toEqual([
			expect.stringContaining("contractVersion expected 7, got undefined"),
		]);
	});
	it("releases only a complete resolving response from the exact human", () => {
		expect(laneWaitResponse(wait, interaction())).toBe(responseId);
		// A runner on an older CLI still sees the answer when the server adds fields.
		const newer = structuredClone(interaction()) as Record<string, any>;
		newer.addedByServer = true;
		newer.request.addedByServer = { since: "next release" };
		newer.responses.data[0].addedByServer = 1;
		expect(laneWaitResponse(wait, newer)).toBe(responseId);
		expect(laneWaitTerminal(wait, newer)).toBe(true);
		delete newer.request.version;
		expect(laneWaitResponse(wait, newer)).toBeUndefined();
		const cases = [
			(v: ReturnType<typeof interaction>) => {
				v.request.workItemId = responseId;
			},
			(v: ReturnType<typeof interaction>) => {
				v.request.orgId = responseId;
			},
			(v: ReturnType<typeof interaction>) => {
				v.request.id = responseId;
			},
			(v: ReturnType<typeof interaction>) => {
				v.request.version = 1;
			},
			(v: ReturnType<typeof interaction>) => {
				v.request.state = "cancelled";
			},
			(v: ReturnType<typeof interaction>) => {
				v.request.state = "expired";
			},
			(v: ReturnType<typeof interaction>) => {
				v.effectiveState = "open";
			},
			(v: ReturnType<typeof interaction>) => {
				v.responses.hasMore = true;
			},
			(v: ReturnType<typeof interaction>) => {
				v.responses.data[0]!.resolvesRequest = false;
			},
			(v: ReturnType<typeof interaction>) => {
				v.responses.data[0]!.respondedById = "another-user";
			},
			(v: ReturnType<typeof interaction>) => {
				v.responses.data[0]!.respondedByType = "external_agent";
			},
			(v: ReturnType<typeof interaction>) => {
				v.responses.data[0]!.responseKind = "handoff_declined";
			},
		];
		for (const change of cases) {
			const value = interaction();
			change(value);
			expect(laneWaitResponse(wait, value)).toBeUndefined();
		}
		expect(laneWaitResponse(wait, {})).toBeUndefined();
	});
});

const existing: ExistingLaneResult = {
	workItemId: wait.workItemId,
	workVersion: 2,
	contractVersion: 1,
	outcomeText:
		"The failing tests are fixed or the proven culprit is reverted, and the full test suite is green on main again.",
	outcome: "already_satisfied",
	ciApprovalId: responseId,
	commitSha: "b".repeat(40),
	runId: 123,
	workflowName: "Deploy gate (push) and full test run",
	minimumCommit: "a".repeat(40),
	rootCause: "Fixture parity mismatch",
};

function repositoryFixture() {
	const proof = {
		id: 123,
		workflow_id: 456,
		run_attempt: 1,
		name: "Deploy tests",
		status: "completed",
		conclusion: "success",
		head_branch: "main",
		head_sha: "c".repeat(40),
	};
	const latest = { workflow_runs: [{ ...proof }] };
	const commands: string[][] = [];
	return {
		proof,
		latest,
		commands,
		compareStatus: "ahead",
		async run(executable: string, args: string[]) {
			commands.push([executable, ...args]);
			if (executable === "git") return "git@github.com:example/product.git";
			const path = args[1]!;
			if (path.includes("/actions/runs/")) return JSON.stringify(proof);
			if (
				path.includes(`/actions/runs?branch=main&head_sha=${proof.head_sha}&`)
			)
				return JSON.stringify({ workflow_runs: [proof] });
			if (path.includes("/actions/workflows/")) return JSON.stringify(latest);
			if (path.includes("/git/ref/heads/main"))
				return JSON.stringify({ object: { sha: "d".repeat(40) } });
			if (path.includes("/compare/"))
				return JSON.stringify({ status: this.compareStatus });
			throw new Error(`Unexpected command: ${path}`);
		},
	};
}

describe("target repository results", () => {
	const result = {
		workItemId: wait.workItemId,
		workVersion: 2,
		contractVersion: 1,
		outcomeText: "Land the fix in the operations repository",
		outcome: "completed" as const,
		repositoryProof: {
			repository: "example/operations",
			commitSha: "b".repeat(40),
			runId: 123,
			workflowName: "Deploy tests",
		},
	};
	it.each([
		{},
		{ workflowName: "Deploy tests" },
		{ runId: 123 },
		{ runId: null, workflowName: null },
	])(
		"verifies the landed commit with optional CI fields %j",
		async (fields) => {
			const f = repositoryFixture();
			const declaration = {
				...result,
				repositoryProof: {
					repository: result.repositoryProof.repository,
					commitSha: f.proof.head_sha,
					...fields,
				},
			};
			const parsed = parseCodexLaneResult(JSON.stringify(declaration));
			if (
				parsed.outcome !== "completed" ||
				parsed.contractVersion === undefined
			)
				throw new Error("Expected a complete declaration");
			await expect(
				verifyRepositoryLaneResult(
					"/fictional",
					{ ...parsed, contractVersion: parsed.contractVersion },
					f.run.bind(f),
				),
			).resolves.toMatchObject({
				mode: "repository_commit",
				commitSha: f.proof.head_sha,
				runId: f.proof.id,
				evidenceUri: "https://github.com/example/operations/actions/runs/123",
			});
		},
	);
	it("rejects repositories outside the checkout owner and non-ancestral commits", async () => {
		const f = repositoryFixture();
		await expect(
			verifyRepositoryLaneResult(
				"/fictional",
				{
					...result,
					repositoryProof: {
						...result.repositoryProof,
						repository: "other/operations",
					},
				},
				f.run.bind(f),
			),
		).rejects.toThrow("allowed GitHub owner");
		f.compareStatus = "diverged";
		await expect(
			verifyRepositoryLaneResult("/fictional", result, f.run.bind(f)),
		).rejects.toThrow("not on target main");
	});
});
