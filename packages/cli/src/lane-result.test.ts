import type { DispatcherCall } from "./lane-dispatch-gateway";
import type { Receipt } from "./lane-receipts";
import { LaneResultProof } from "./lane-result-proof";
import {
	LaneResultRevisionError,
	resultRefusalReason,
} from "./lane-result-proof-helpers";
import { describe, expect, it } from "bun:test";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import * as z from "zod";
import {
	reviewCheckResultInstruction,
	validateCheckResult,
	verifyRepositoryLaneResult,
} from "./lane-result";
import { CodexLaneResultJsonSchema } from "./lane-result-normalize";
import { parseCodexLaneResult, parseLaneResult } from "./lane-result-parse";
import { boundedReply } from "./lane-transcript-parsers";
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
const {
	outcome: _,
	interactionId,
	requestVersion,
	orgId,
	userId,
	...base
} = wait;
const first = "a".repeat(40);
const second = "b".repeat(40);
const single = `commits ${first}`;
const multiple = `commits ${first}, ${second}`;
const verdict = {
	...base,
	outcome: "review_verdict",
	verdict: "pass",
} as const;
const parseLine = (json: string) =>
	parseLaneResult(`TEDIX_LANE_RESULT ${json}`);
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
	it("accepts one Check result attached to the preceding sentence", () => {
		const result = {
			...verdict,
			verdict: "fail",
			coversVersion: single,
		} as const;
		const message = `The review found a defect.TEDIX_LANE_RESULT ${JSON.stringify(result)}`;
		expect(validateCheckResult(parseLaneResult(message), single)).toEqual(
			result,
		);
		expect(() =>
			parseLaneResult(
				`${message}\nTEDIX_LANE_RESULT ${JSON.stringify(result)}`,
			),
		).toThrow("one bounded");
	});

	it("rejects settlement fields for a different declared outcome", () => {
		const reply = JSON.stringify({
			...base,
			outcome: "completed",
			remaining: "The result is incomplete.",
		});
		expect(() => parseLine(reply)).toThrow("remaining");
		expect(() => parseCodexLaneResult(reply)).toThrow("remaining");
	});

	it("joins a list of texts in a plain text field and keeps every other field strict", () => {
		const parse = (fields: Record<string, unknown>) =>
			parseLine(
				JSON.stringify({ ...base, outcome: "landed_unverified", ...fields }),
			);
		expect(
			parse({ unverified: ["The live page", "The speed"], note: ["One"] }),
		).toMatchObject({
			unverified: "The live page\nThe speed",
			note: "One",
		});
		for (const fields of [
			{ unverified: [] },
			{ unverified: ["The live page", 3] },
			{ unverified: "The live page", commitSha: [first] },
			{ unverified: "The live page", outcomeText: [base.outcomeText] },
			{ unverified: "The live page", outcome: ["landed_unverified"] },
		])
			expect(() => parse(fields)).toThrow();
	});

	it("round trips every outcome through the Codex output schema", () => {
		const schema = z.fromJSONSchema(CodexLaneResultJsonSchema);
		const results: LaneResult[] = [
			{
				...base,
				outcome: "completed",
				note: "Verified in the runner.",
				summary: "The task is complete.",
				evidenceRefs: ["tedix://example/evidence"],
				existingCommits: [first],
			},
			{ ...base, outcome: "incomplete", remaining: "Tests have not passed" },
			{
				...base,
				outcome: "landed_unverified",
				unverified: "CI is pending",
				existingCommits: [first],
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
				commitSha: first,
				runId: 123,
				workflowName: "Tests",
				minimumCommit: second,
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

	it("offers Attempt evidence to Codex without oneOf and rejects malformed evidence", () => {
		// Strict Structured Outputs refuses the whole request when oneOf appears.
		expect(JSON.stringify(CodexLaneResultJsonSchema)).not.toContain('"oneOf"');
		const schema = z.fromJSONSchema(CodexLaneResultJsonSchema);
		const reply = (attemptEvidence: unknown) => ({
			...Object.fromEntries(
				CodexLaneResultJsonSchema.required.map((key) => [key, null]),
			),
			...base,
			outcome: "completed",
			attemptEvidence,
		});
		const uri = "tedix://example/evidence";
		for (const evidence of [
			{ claimKey: "delivery", kind: "skill_revision", uri },
			{ claimKey: "verification", kind: "test_report", uri },
		]) {
			const output = reply(evidence);
			expect(schema.safeParse(output).success).toBe(true);
			expect(parseCodexLaneResult(JSON.stringify(output))).toEqual({
				...base,
				outcome: "completed",
				attemptEvidence: evidence,
			} as LaneResult);
		}
		for (const evidence of [
			{ claimKey: "verification", kind: "skill_revision", uri },
			{ claimKey: "delivery", kind: "test_report" },
			{ claimKey: "other", kind: "test_report", uri },
			{ claimKey: "verification", kind: "test_report", uri, extra: true },
		]) {
			const output = reply(evidence);
			expect(schema.safeParse(output).success).toBe(false);
			expect(() => parseCodexLaneResult(JSON.stringify(output))).toThrow();
		}
	});

	it("normalizes verdict casing and SHA lists in both reply formats", () => {
		const result = {
			...verdict,
			verdict: " FAIL ",
			coversVersion: [second.toUpperCase(), first],
		};
		for (const parse of [parseCodexLaneResult, parseLine]) {
			expect(parse(JSON.stringify(result))).toEqual({
				...result,
				verdict: "fail",
				coversVersion: multiple,
			});
			expect(() =>
				parse(JSON.stringify({ ...result, coversVersion: ["abc"] })),
			).toThrow();
			expect(() =>
				parse(JSON.stringify({ ...result, verdict: "MAYBE" })),
			).toThrow();
		}
	});

	it("settles only the runner's exact delivery version", () => {
		const attempt = "attempt 4f90bb5c-17d1-43c0-802a-089f8a78736c";
		const check = (coversVersion: unknown, reviewVersion: string) =>
			validateCheckResult(
				parseCodexLaneResult(JSON.stringify({ ...verdict, coversVersion })),
				reviewVersion,
			);
		for (const [coversVersion, reviewVersion] of [
			[undefined, single],
			[null, attempt],
			[first, single],
			[`COMMITS ${second.toUpperCase()},${first}`, multiple],
		] as const) {
			expect(check(coversVersion, reviewVersion)).toEqual({
				...verdict,
				coversVersion: reviewVersion,
			});
		}
		for (const coversVersion of [
			second,
			multiple,
			first.slice(0, 7),
			attempt,
		]) {
			expect(() => check(coversVersion, single)).toThrow(
				"Invalid Check result",
			);
		}
	});

	it("shows a valid result example for each Check reply format", () => {
		for (const schemaResult of [true, false]) {
			const example = reviewCheckResultInstruction(
				true,
				schemaResult,
				single,
				base,
			)
				.split("\n")
				.at(-1)!;
			if (schemaResult)
				expect(
					z
						.fromJSONSchema(CodexLaneResultJsonSchema)
						.safeParse(JSON.parse(example)).success,
				).toBe(true);
			const parsed = schemaResult
				? parseCodexLaneResult(example)
				: parseLaneResult(example);
			expect(validateCheckResult(parsed, single)).toMatchObject({
				...base,
				verdict: "pass",
				coversVersion: single,
			});
		}
	});

	it("keeps each review finding whole up to the limit", () => {
		const atLimit = "b".repeat(4000);
		const result = {
			...verdict,
			verdict: "fail",
			coversVersion: "result-1",
			findings: ["a".repeat(4001), atLimit],
		} satisfies LaneResultDeclaration;
		const suffix = "… (cut at 4000 characters)";
		const expected = {
			...result,
			findings: ["a".repeat(4000 - suffix.length) + suffix, atLimit],
		};
		const json = JSON.stringify(result);
		expect(parseCodexLaneResult(json)).toEqual(expected);
		expect(parseLine(json)).toEqual(expected);

		for (const fixture of ['["ok","retry","no"]\n', "\u0000"]) {
			const escaped = {
				...result,
				findings: Array.from({ length: 4 }, (_, index) => {
					const start = `Finding ${index + 1} quotes .TEDIX_LANE_RESULT {}\n`;
					return (start + fixture.repeat(3950)).slice(0, 3949) + "x";
				}),
			};
			const json = JSON.stringify(escaped);
			expect(parseCodexLaneResult(json)).toEqual(escaped);
			expect(parseLine(json)).toEqual(escaped);
			const reply = `${"prose ".repeat(5000)}\nTEDIX_LANE_RESULT ${json}`;
			const recorded = LaneTelemetryInputSchema.shape.finalMessage.parse(
				boundedReply(reply),
			);
			expect(parseLaneResult(recorded)).toEqual(escaped);
		}

		const overBudget = JSON.stringify({
			...result,
			findings: [atLimit, atLimit, atLimit, atLimit, "x"],
		});
		expect(() => parseCodexLaneResult(overBudget)).toThrow("16000");
		expect(() => parseLine(overBudget)).toThrow("16000");
	});

	it("settles a drifted echo with the admitted fence but fails one naming another Work Item", () => {
		const admitted = { ...base, workVersion: 3 };
		const drifted: LaneResult = {
			...verdict,
			workVersion: 4,
			outcomeText: "Owner controls confirmed",
		};
		const warnings: string[] = [];
		expect(
			reconcileLaneResultFence(drifted, admitted, (m) => warnings.push(m)),
		).toEqual({ ...drifted, ...admitted });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("workVersion expected 3, got 4");
		expect(warnings[0]).toContain(
			'outcomeText expected "Confirm owner controls", got "Owner controls confirmed"',
		);
		expect(warnings[0]).not.toContain("contractVersion");

		const { contractVersion, ...unversioned } = verdict;
		const omitted = validateCheckResult(
			parseLine(JSON.stringify(unversioned)),
			undefined,
		);
		warnings.length = 0;
		expect(
			reconcileLaneResultFence(omitted, base, (m) => warnings.push(m)),
		).toEqual(verdict);
		expect(warnings).toEqual([
			expect.stringContaining("contractVersion expected 1, got undefined"),
		]);

		expect(() =>
			reconcileLaneResultFence(
				{ ...drifted, workItemId: wait.orgId },
				admitted,
				() => {},
			),
		).toThrow(LaneResultWorkMismatchError);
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
		type Interaction = ReturnType<typeof interaction>;
		const cases: ((v: Interaction) => void)[] = [
			(v) => void (v.request.workItemId = responseId),
			(v) => void (v.request.orgId = responseId),
			(v) => void (v.request.id = responseId),
			(v) => void (v.request.version = 1),
			(v) => void (v.request.state = "cancelled"),
			(v) => void (v.effectiveState = "open"),
			(v) => void (v.responses.hasMore = true),
			(v) => void (v.responses.data[0]!.resolvesRequest = false),
			(v) => void (v.responses.data[0]!.respondedById = "another-user"),
			(v) => void (v.responses.data[0]!.respondedByType = "external_agent"),
			(v) => void (v.responses.data[0]!.responseKind = "handoff_declined"),
		];
		for (const change of cases) {
			const value = interaction();
			change(value);
			expect(laneWaitResponse(wait, value)).toBeUndefined();
		}
	});
});

describe("target repository results", () => {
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
	const result = {
		...base,
		outcome: "completed" as const,
		repositoryProof: {
			repository: "example/operations",
			commitSha: proof.head_sha,
		},
	};
	const newer = {
		...proof,
		id: 124,
		status: "in_progress",
		conclusion: null,
		head_sha: "d".repeat(40),
	};
	/** GitHub with main at c → d → e; runs are listed newest first. */
	function github(runs: (typeof proof | typeof newer)[] = [proof]) {
		const main = ["c", "d", "e"].map((letter) => letter.repeat(40));
		return async (executable: string, args: string[]) => {
			if (executable === "git") return "git@github.com:example/product.git";
			const { pathname, searchParams } = new URL(
				args[1]!,
				"https://api.github.com",
			);
			const id = /\/actions\/runs\/(\d+)$/.exec(pathname)?.[1];
			if (id) return JSON.stringify(runs.find((run) => run.id === Number(id)));
			if (pathname.endsWith("/runs")) {
				const head = searchParams.get("head_sha");
				const success = searchParams.get("status") === "success";
				return JSON.stringify({
					workflow_runs: runs
						.filter(
							(run) =>
								(!head || run.head_sha === head) &&
								(!success || run.conclusion === "success"),
						)
						.slice(0, Number(searchParams.get("per_page"))),
				});
			}
			if (pathname.endsWith("/git/ref/heads/main"))
				return JSON.stringify({ object: { sha: main.at(-1) } });
			const [from, to] = pathname
				.split("/compare/")[1]!
				.split("...")
				.map((sha) => main.indexOf(sha));
			return JSON.stringify({
				status:
					from! < 0 || to! < 0
						? "diverged"
						: from === to
							? "identical"
							: from! < to!
								? "ahead"
								: "behind",
			});
		};
	}

	it.each([
		{ workflowName: "Deploy tests" },
		{ runId: 123 },
		{ runId: "123" },
		{ runId: null, workflowName: null },
	])(
		"verifies the landed commit with optional CI fields %j",
		async (fields) => {
			const parsed = parseCodexLaneResult(
				JSON.stringify({
					...result,
					repositoryProof: { ...result.repositoryProof, ...fields },
				}),
			);
			if (
				parsed.outcome !== "completed" ||
				parsed.contractVersion === undefined
			)
				throw new Error("Expected a complete declaration");
			await expect(
				verifyRepositoryLaneResult(
					"/fictional",
					{ ...parsed, contractVersion: parsed.contractVersion },
					github(),
				),
			).resolves.toMatchObject({
				mode: "repository_commit",
				commitSha: proof.head_sha,
				runId: proof.id,
				evidenceUri: "https://github.com/example/operations/actions/runs/123",
			});
		},
	);

	it("rejects repositories outside the checkout owner and non-ancestral commits", async () => {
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
				github(),
			),
		).rejects.toThrow("allowed GitHub owner");
		await expect(
			verifyRepositoryLaneResult(
				"/fictional",
				{
					...result,
					repositoryProof: {
						...result.repositoryProof,
						commitSha: "f".repeat(40),
					},
				},
				github([{ ...proof, head_sha: "f".repeat(40) }]),
			),
		).rejects.toThrow("not on target main");
	});

	it("accepts a green run on or after the commit while newer runs exist", async () => {
		const verify = (
			runs: Parameters<typeof github>[0],
			fields: { commitSha?: string; runId?: number } = {},
		) =>
			verifyRepositoryLaneResult(
				"/fictional",
				{
					...result,
					repositoryProof: { ...result.repositoryProof, ...fields },
				},
				github(runs),
			);
		const failed = { ...proof, id: 125, conclusion: "failure" };
		const later = { ...proof, id: 126, head_sha: "d".repeat(40) };
		const fork = { ...proof, id: 127, head_sha: "f".repeat(40) };

		for (const fields of [{}, { runId: proof.id }])
			await expect(
				verify([later, newer, proof], fields),
			).resolves.toMatchObject({ runId: proof.id });
		for (const fields of [{}, { runId: later.id }])
			await expect(
				verify([newer, fork, later, failed], fields),
			).resolves.toMatchObject({
				commitSha: proof.head_sha,
				runId: later.id,
				runCommitSha: later.head_sha,
			});

		// A green run from before the commit, or a run that is not green, proves nothing.
		const afterProof = { commitSha: "d".repeat(40) };
		await expect(verify([newer, proof], afterProof)).rejects.toThrow(
			"No successful main workflow run contains",
		);
		await expect(
			verify([newer, proof], { ...afterProof, runId: proof.id }),
		).rejects.toThrow("does not contain the commit");
		await expect(verify([newer, proof], { runId: newer.id })).rejects.toThrow(
			"not a successful main workflow run",
		);
	});

	it("compares a commit with main once per proof and never with itself", async () => {
		const fork = { ...proof, id: 127, head_sha: "f".repeat(40) };
		const answer = github([fork, proof]);
		let comparisons: string[] = [];
		const verify = (runId?: number) => {
			comparisons = [];
			return verifyRepositoryLaneResult(
				"/fictional",
				{
					...result,
					repositoryProof: { ...result.repositoryProof, runId },
				},
				async (executable, args) => {
					const pair = args[1]!.split("/compare/")[1];
					if (pair) comparisons.push(pair);
					return answer(executable, args);
				},
			);
		};
		const commitToMain = `${proof.head_sha}...${"e".repeat(40)}`;

		// The repeated run ID shows that a second proof asks GitHub again.
		for (const runId of [undefined, proof.id, proof.id]) {
			await expect(verify(runId)).resolves.toMatchObject({ runId: proof.id });
			expect(comparisons).toEqual([commitToMain]);
		}
		await expect(verify(fork.id)).rejects.toThrow(
			"does not contain the commit",
		);
	});
});

it("keeps the whole reason Tedix gave for refusing a result", () => {
	const issue =
		'NOT_READY: [\n  {\n    "path": ["output"],\n    "message": "expected object"\n  }\n]';
	const error = `Tedix CLI read failed (exit 2): ${JSON.stringify({ message: `MCP tool error: CONFLICT: ${issue}`, reason: "WORK_ERROR" })}`;
	expect(resultRefusalReason(error)).toBe(
		'NOT_READY: [ { "path": ["output"], "message": "expected object" } ]',
	);
	expect(resultRefusalReason(error.slice(0, -40))).toContain("output");
});

it("reads who revised the Work during a run when an event has no payload", async () => {
	const session = "t3:fictional-session";
	const own = { actorType: "external_agent", actorId: "machine" };
	const check = async (editor: Record<string, string>, landed = false) => {
		const now = Date.now();
		const receipt = {
			itemId: base.workItemId,
			version: base.workVersion,
			attemptId: "attempt",
			admissionState: "admitted",
			executorKey: "machine",
			session,
			phase: "settling",
			laneResult: {
				...base,
				outcome: "blocked",
				blocked: { kind: "capability", capability: "browser" },
			},
		} as Receipt;
		const call = async (args: string[]) => {
			if (args[1] === "get")
				return {
					workItem: {
						id: base.workItemId,
						title: "Fictional Work",
						disposition: "accepted",
						version: base.workVersion + 1,
						acceptanceContract: {
							version: base.contractVersion,
							doneLooksLike: base.outcomeText,
						},
					},
				};
			if (args[1] === "attempts")
				return {
					data: [
						{
							id: "attempt",
							workItemId: base.workItemId,
							admissionId: "admission",
							executorId: "machine",
							executorSessionId: "session-row",
							externalSessionKey: session,
							startedAt: new Date(now - 60_000).toISOString(),
							expiresAt: new Date(now + 60_000).toISOString(),
							metadata: { dispatchVersion: base.workVersion },
						},
					],
					nextCursor: null,
				};
			const compact = {
				workItemId: base.workItemId,
				eventType: "work.specification_updated",
			};
			// Like the gateway, return payloads and actors only for full reads.
			const full = JSON.parse(args.at(-1)!).detail === "full";
			return {
				events: [
					compact,
					full
						? {
								...compact,
								...editor,
								payload: { workItemVersion: base.workVersion + 1 },
							}
						: compact,
				],
				nextSequence: null,
			};
		};
		const proof = new LaneResultProof(
			call as unknown as DispatcherCall,
			() => {},
		);
		if (landed)
			return proof.checkCommitCustody(receipt, session, "a".repeat(40), now, {
				alreadyLanded: true,
			});
		await proof.checkResultFence(receipt);
		return receipt.settlementWorkVersion;
	};
	expect(await check({ ...own, actorSessionId: "session-row" })).toBe(
		base.workVersion + 1,
	);
	await expect(
		check({ actorType: "user", actorId: "fictional-owner" }),
	).rejects.toBeInstanceOf(LaneResultRevisionError);
	expect(
		await check({ actorType: "user", actorId: "fictional-owner" }, true),
	).toBe(true);
});
