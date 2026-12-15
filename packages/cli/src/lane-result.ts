import * as z from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GetWorkInteractionResultSchema } from "@tedix/api-contract/schemas/work-interactions";
import { ListWorkApprovalInboxResultSchema } from "@tedix/api-contract/schemas/work-approvals";
import { WorkRunBlockSchema } from "@tedix/api-contract/schemas/work-run-block";
import { safeParseServerResponse } from "./server-response";

const contractVersionSchema = z.number().int().positive();
const evidenceRefsSchema = z.array(z.string().trim().min(1).max(2000)).max(30);
const resultProse = z.string().trim().max(1800).optional();
const commonFields = {
	workItemId: z.uuid(),
	workVersion: z.number().int().positive(),
	contractVersion: contractVersionSchema.optional(),
	outcomeText: z.string().min(1).max(2000),
	evidenceRefs: evidenceRefsSchema.optional(),
	note: resultProse,
	summary: resultProse,
};
// Declarations are retained in laneResult metadata; landed commits are verified separately.
const proof = {
	commitSha: z
		.string()
		.regex(/^[a-f0-9]{40}$/)
		.optional(),
};
const repositoryProof = {
	repositoryProof: z
		.strictObject({
			repository: z
				.string()
				.regex(/^[\w.-]+\/[\w.-]+$/)
				.max(300),
			commitSha: z.string().regex(/^[a-f0-9]{40}$/),
			runId: z.number().int().positive().optional(),
			workflowName: z.string().min(1).max(300).optional(),
		})
		.optional(),
};
const existingCommits = {
	// The run changed nothing: these earlier commits on main already meet
	// the outcome. The runner checks each one before it counts.
	existingCommits: z
		.array(z.string().regex(/^[a-f0-9]{40}$/))
		.min(1)
		.max(10)
		.optional(),
};
const checkEvidenceText = z.string().trim().min(1).max(1800);
const checkEvidence = z.union([
	checkEvidenceText,
	z
		.array(checkEvidenceText)
		.min(1)
		.transform((entries) => entries.join("\n"))
		.pipe(checkEvidenceText),
]);
const checkFindingLimit = 600;
const checkFindingSuffix = "… (see the Attempt log)";
const checkFinding = z
	.string()
	.trim()
	.overwrite((finding) => {
		if (finding.length <= checkFindingLimit) return finding;
		const prefix = finding
			.slice(0, checkFindingLimit - checkFindingSuffix.length)
			.replace(/[\uD800-\uDBFF]$/u, "")
			.trimEnd();
		return prefix + checkFindingSuffix;
	})
	.min(1)
	.max(checkFindingLimit);
const laneResultDeclarationSchema = z.discriminatedUnion("outcome", [
	z.strictObject({
		...commonFields,
		...proof,
		...repositoryProof,
		...existingCommits,
		outcome: z.literal("completed"),
	}),
	z.strictObject({
		...commonFields,
		...proof,
		outcome: z.literal("incomplete"),
		remaining: z.string().min(1).max(1800),
	}),
	// The change is on main, but its result could not be confirmed.
	z.strictObject({
		...commonFields,
		...proof,
		...repositoryProof,
		...existingCommits,
		outcome: z.literal("landed_unverified"),
		unverified: z.string().min(1).max(1800),
	}),
	z.strictObject({
		...commonFields,
		outcome: z.literal("waiting_on_user"),
		interactionId: z.uuid(),
		requestVersion: z.number().int().positive(),
		orgId: z.uuid(),
		userId: z.string().min(1).max(300),
	}),
	z.strictObject({
		...commonFields,
		outcome: z.literal("blocked"),
		blocked: WorkRunBlockSchema,
	}),
	z.strictObject({
		...commonFields,
		outcome: z.literal("deferred"),
		reason: z.string().min(1).max(1800),
		until: z.iso.datetime().optional(),
		// A wait only a date can end; the runner records it as the Work's start date.
		notBefore: z.iso.datetime().optional(),
	}),
	// A review step's result is a verdict on the original Work, not a run outcome.
	z
		.strictObject({
			...commonFields,
			outcome: z.literal("review_verdict"),
			verdict: z.enum(["pass", "fail", "cannot_judge"]),
			// pass: what was checked. fail: the unmet parts of the contract.
			// cannot_judge: what evidence or access is missing.
			evidence: checkEvidence.optional(),
			findings: z.array(checkFinding).max(20).optional(),
			missing: z.string().trim().min(1).max(1800).optional(),
			missingCapability: z.string().trim().min(1).max(200).optional(),
			// Older prompts asked for this; Tedix now adds it to what is missing.
			recheckAt: z.iso.datetime().optional(),
			// cannot_judge when the result is landed but not live: the check waits,
			// without runs, for a Ship deploy containing this commit.
			blocked: WorkRunBlockSchema.optional(),
			// The result version the brief names; a verdict on another version is none.
			coversVersion: z.string().trim().min(1).max(1000).optional(),
		})
		.refine(
			(result) => result.verdict === "pass" || result.findings?.length !== 0,
			{
				path: ["findings"],
				message:
					"Omit findings or provide at least one finding for this verdict",
			},
		),
	z.strictObject({
		...commonFields,
		outcome: z.literal("already_satisfied"),
		// Retain older receipts so one missing approval cannot stop the whole dispatcher.
		ciApprovalId: z.uuid().optional(),
		commitSha: z.string().regex(/^[a-f0-9]{40}$/),
		runId: z.number().int().positive(),
		workflowName: z.string().min(1).max(300),
		minimumCommit: z.string().regex(/^[a-f0-9]{7,40}$/),
		rootCause: z.string().min(10).max(1000),
	}),
]);
export type LaneResultDeclaration = z.infer<typeof laneResultDeclarationSchema>;
export const LaneResultSchema = laneResultDeclarationSchema.and(
	z.object({ contractVersion: contractVersionSchema }),
);
export type LaneResult = z.infer<typeof LaneResultSchema>;

// Structured Outputs requires an object root and every property to be required.
// Fields absent from an outcome use null; the strict outcome schema still decides
// which non-null fields are allowed and required when the dispatcher reads them.
// Nested objects (such as a blocked capability's optional note) follow the
// same rule: every property is required, and an optional one accepts null.
// The flat Codex parser drops those nulls again before the strict schema reads them.
const codexNullableNestedKeys = new Set<string>();
function requireNestedProperties(schema: unknown): void {
	if (Array.isArray(schema)) {
		for (const item of schema) requireNestedProperties(item);
		return;
	}
	if (typeof schema !== "object" || schema === null) return;
	const node = schema as {
		type?: unknown;
		properties?: Record<string, object>;
		required?: string[];
	};
	if (node.type === "object" && node.properties) {
		const required = new Set(node.required ?? []);
		for (const [key, property] of Object.entries(node.properties)) {
			if (required.has(key)) continue;
			node.properties[key] = { anyOf: [property, { type: "null" }] };
			codexNullableNestedKeys.add(key);
		}
		node.required = Object.keys(node.properties);
	}
	for (const [key, value] of Object.entries(node))
		if (key !== "required") requireNestedProperties(value);
}
const codexResultVariants = laneResultDeclarationSchema.options.map(
	(option) => {
		const variant = z.toJSONSchema(option, {
			target: "draft-7",
			io: "input",
			override: ({ jsonSchema }) => {
				delete jsonSchema.default;
			},
		});
		for (const property of Object.values(variant.properties ?? {}))
			requireNestedProperties(property);
		return variant;
	},
);
function dropNestedNulls(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(dropNestedNulls);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(
				([key, field]) => !(field === null && codexNullableNestedKeys.has(key)),
			)
			.map(([key, field]) => [key, dropNestedNulls(field)]),
	);
}
const codexResultKeys = [
	...new Set(
		codexResultVariants.flatMap((variant) => Object.keys(variant.properties!)),
	),
];
export const laneResultKeyInstruction = [
	`Use only these result keys. All outcomes can use ${Object.keys(commonFields).join(", ")}, and outcome. The optional note and summary strings are included in the Attempt summary. outcomeText echoes the accepted outcome.`,
	...codexResultVariants.map(({ properties }) => {
		const fields = properties!;
		const outcome = (fields.outcome as { const: string }).const;
		const additional = Object.keys(fields).filter(
			(key) => key !== "outcome" && !Object.hasOwn(commonFields, key),
		);
		return `For ${outcome}, additional keys are ${additional.join(", ")}.`;
	}),
].join("\n");

export const CodexLaneResultJsonSchema = {
	type: "object" as const,
	additionalProperties: false,
	properties: Object.fromEntries(
		codexResultKeys.map((key) => {
			const schemas = new Map(
				codexResultVariants.flatMap((variant) => {
					const schema = variant.properties![key];
					return typeof schema === "object"
						? [[JSON.stringify(schema), schema] as const]
						: [];
				}),
			);
			if (
				codexResultVariants.some((variant) => !variant.required?.includes(key))
			)
				schemas.set('"null"', { type: "null" });
			const variants = [...schemas.values()];
			return [key, variants.length === 1 ? variants[0]! : { anyOf: variants }];
		}),
	),
	required: codexResultKeys,
};

type AdmittedFence = Pick<
	LaneResultDeclaration,
	"workItemId" | "workVersion" | "outcomeText"
>;

function normalizeResultField(
	value: unknown,
	schema: z.core.JSONSchema.BaseSchema | boolean | undefined,
	path: string,
	ignored: string[],
): unknown {
	if (!schema || typeof schema === "boolean") return value;
	if (
		schema.type === "integer" &&
		typeof value === "string" &&
		/^\d+$/.test(value.trim())
	)
		return Number(value);
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const kind = (value as { kind?: unknown }).kind;
	const shape =
		schema.properties ??
		schema.anyOf?.find((option) => {
			const discriminator =
				typeof option === "object" && option.properties?.kind;
			return typeof discriminator === "object" && discriminator.const === kind;
		})?.properties;
	if (!shape) return value;
	const fields = Object.entries(value).filter(([key]) => {
		if (Object.hasOwn(shape, key)) return true;
		ignored.push(`${path}.${key}`);
		return false;
	});
	return Object.fromEntries(
		fields.map(([key, field]) => [
			key,
			normalizeResultField(field, shape[key], `${path}.${key}`, ignored),
		]),
	);
}

function normalizeCheckVersion(value: unknown): unknown {
	const commits =
		typeof value === "string"
			? value
					.trim()
					.replace(/^commits\s+/i, "")
					.split(/\s*,\s*|\s+/)
			: value;
	if (!Array.isArray(commits) || commits.length === 0) return value;
	if (
		!commits.every(
			(sha) => typeof sha === "string" && /^[a-f0-9]{40}$/i.test(sha),
		)
	)
		return value;
	// Tedix records the delivery as a sorted list of commit SHAs.
	return `commits ${commits
		.map((sha) => sha.toLowerCase())
		.sort()
		.join(", ")}`;
}

function parseResult(
	value: unknown,
	flat: boolean,
	warn: (message: string) => void,
	admitted?: AdmittedFence,
): LaneResultDeclaration {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return laneResultDeclarationSchema.parse(value);
	let record: object = value;
	if (admitted) {
		// The runner already knows the admitted fence; a reply that leaves it
		// out is an echo slip, not a different Work.
		const omitted = (
			["workItemId", "workVersion", "outcomeText"] as const
		).filter((key) => (record as Record<string, unknown>)[key] === undefined);
		if (omitted.length) {
			const filled = Object.fromEntries(
				omitted.map((key) => [key, admitted[key]]),
			);
			record = { ...record, ...filled };
			warn(
				`TEDIX_LANE_RESULT omitted ${omitted.join(", ")}; filled from the admitted Work`,
			);
		}
	}
	const outcome = (record as { outcome?: unknown }).outcome;
	const variant = codexResultVariants.find(
		(variant) =>
			(variant.properties!.outcome as { const?: unknown }).const === outcome,
	);
	const own = variant?.properties;
	if (!own) return laneResultDeclarationSchema.parse(record);
	if (outcome === "review_verdict") {
		const { verdict, coversVersion } = record as Record<string, unknown>;
		record = {
			...record,
			verdict:
				typeof verdict === "string" ? verdict.trim().toLowerCase() : verdict,
			coversVersion: normalizeCheckVersion(coversVersion),
		};
	} else {
		const { evidence, evidenceRefs, ...rest } = record as Record<
			string,
			unknown
		>;
		if (evidence != null) {
			// Outside a review, agents sometimes send links under the older name.
			const alias = evidenceRefsSchema.safeParse(
				typeof evidence === "string" ? [evidence] : evidence,
			);
			if (alias.success)
				record = { ...rest, evidenceRefs: evidenceRefs ?? alias.data };
		}
	}
	const ignored: string[] = [];
	const fields = Object.entries(record)
		.filter(([key, field]) => {
			if (flat && field === null && codexResultKeys.includes(key)) return false;
			// A field that does not apply may be written as null, as the brief allows.
			if (field === null && !variant.required?.includes(key)) return false;
			// A non-null field for another outcome must fail the strict schema.
			if (codexResultKeys.includes(key)) return true;
			ignored.push(key);
			return false;
		})
		.map(([key, field]) => [
			key,
			normalizeResultField(
				flat ? dropNestedNulls(field) : field,
				own[key],
				key,
				ignored,
			),
		]);
	const result = laneResultDeclarationSchema.parse(Object.fromEntries(fields));
	if (ignored.length)
		warn(
			`Ignored unsupported TEDIX_LANE_RESULT fields ${JSON.stringify(ignored).slice(0, 400)}`,
		);
	return result;
}

export function parseCodexLaneResult(
	message: string,
	warn = console.warn,
): LaneResultDeclaration {
	return parseResult(JSON.parse(message), true, warn);
}
export type LaneWait = Extract<LaneResult, { outcome: "waiting_on_user" }>;
export type LaneDeferral = Extract<LaneResult, { outcome: "deferred" }>;
export type ExistingLaneResult = Extract<
	LaneResult,
	{ outcome: "already_satisfied" }
>;
type RepositoryCapableLaneResult = Extract<
	LaneResult,
	{ outcome: "completed" | "landed_unverified" }
>;

export function formatLaneResultValidationError(error: unknown): string {
	if (error instanceof z.ZodError) {
		const reasons: string[] = [];
		for (const issue of error.issues) {
			if (issue.code === "unrecognized_keys" && "keys" in issue) {
				const keys = (issue.keys as string[])
					.map((key) => `"${key}"`)
					.join(", ");
				reasons.push(
					`Unsupported key(s) ${keys} in TEDIX_LANE_RESULT; remove unsupported keys and put prose summaries above the JSON line.`,
				);
			} else if (issue.path[0] === "outcome") {
				reasons.push(
					'Invalid "outcome" discriminator; expected "completed", "incomplete", "landed_unverified", "waiting_on_user", "blocked", "deferred", "review_verdict", or "already_satisfied".',
				);
			} else if (issue.path.length > 0) {
				reasons.push(`Field "${issue.path.join(".")}": ${issue.message}.`);
			} else {
				reasons.push(issue.message);
			}
		}
		if (reasons.length) return [...new Set(reasons)].join(" ");
	}
	if (error instanceof SyntaxError)
		return `Invalid JSON in TEDIX_LANE_RESULT line (${error.message}); emit one single-line plain-text TEDIX_LANE_RESULT <json> with valid JSON.`;
	if (error instanceof Error) return error.message;
	return String(error);
}

const LANE_RESULT_PREFIX = "TEDIX_LANE_RESULT";
const MAX_LANE_RESULT_LINE = 6000;

function separateAttachedLaneResult(message: string): string {
	return message.replace(/\.(?=TEDIX_LANE_RESULT \{)/g, ".\n");
}

/** Bound the reply for telemetry without cutting off its result declaration. */
export function boundLaneResultMessage(message: string): string {
	message = separateAttachedLaneResult(message);
	const limit = 24_000;
	if (message.length <= limit) return message;
	const prose: string[] = [];
	const declarations: string[] = [];
	for (const line of message.split("\n")) {
		if (!line.startsWith(LANE_RESULT_PREFIX)) prose.push(line);
		else if (declarations.length < 2)
			declarations.push(line.slice(0, MAX_LANE_RESULT_LINE + 1));
	}
	if (!declarations.length) return message.slice(0, limit);
	const declaration = declarations.join("\n");
	return `${prose.join("\n").slice(0, limit - declaration.length - 1)}\n${declaration}`;
}

export function parseLaneResult(
	message: string,
	warn = console.warn,
	admitted?: AdmittedFence,
): LaneResultDeclaration | undefined {
	const lines = separateAttachedLaneResult(message)
		.split("\n")
		.filter((line) => line.startsWith(LANE_RESULT_PREFIX));
	if (!lines.length) return;
	if (
		lines.length !== 1 ||
		lines[0]!.length > MAX_LANE_RESULT_LINE ||
		!lines[0]!.startsWith(`${LANE_RESULT_PREFIX} `)
	)
		throw new Error("Expected one bounded TEDIX_LANE_RESULT JSON line");
	return parseResult(
		JSON.parse(lines[0]!.slice(LANE_RESULT_PREFIX.length + 1)),
		false,
		warn,
		admitted,
	);
}

export class LaneResultWorkMismatchError extends Error {}

/**
 * Checks the echoed fence against the admitted Work revision. A different
 * workItemId is a cross-item mistake and throws. Drift in workVersion,
 * contractVersion or outcomeText is an echo error, not a different contract:
 * the agent was briefed with the admitted values, and settlement compares the
 * admitted revision with the live Work before it writes, so a real contract
 * change still stops settlement there. The admitted values replace the echo
 * and `warn` names each drifted field.
 */
export function reconcileLaneResultFence(
	result: LaneResultDeclaration,
	admitted: Pick<LaneResult, "workItemId" | "workVersion" | "outcomeText"> & {
		contractVersion: number | undefined;
	},
	warn: (message: string) => void,
): LaneResult {
	const show = (value: string | number | undefined) =>
		String(JSON.stringify(value)).slice(0, 120);
	const mismatches = (
		["workItemId", "workVersion", "contractVersion", "outcomeText"] as const
	)
		.filter((field) => result[field] !== admitted[field])
		.map(
			(field) =>
				`${field} expected ${show(admitted[field])}, got ${show(result[field])}`,
		);
	if (result.workItemId !== admitted.workItemId)
		throw new LaneResultWorkMismatchError(
			`Structured lane result names another Work Item: ${mismatches.join("; ")}`,
		);
	const { contractVersion } = admitted;
	if (contractVersion === undefined)
		throw new LaneResultWorkMismatchError(
			"The admitted Work has no acceptance contract to settle a result against",
		);
	if (mismatches.length)
		warn(
			`Structured lane result echo drifted from the admitted Work contract; settling with the admitted values: ${mismatches.join("; ")}`,
		);
	return { ...result, ...admitted, contractVersion };
}

/** A closed card, a missing inbox row, or an agent's reply is not human consent. */
export function laneWaitResponse(
	wait: LaneWait,
	value: unknown,
): string | undefined {
	const parsed = safeParseServerResponse(GetWorkInteractionResultSchema, value);
	if (!parsed.success) return;
	const { request, responses, effectiveState } = parsed.data;
	if (
		request.id !== wait.interactionId ||
		request.orgId !== wait.orgId ||
		request.workItemId !== wait.workItemId ||
		request.requestedFromType !== "user" ||
		request.requestedFromId !== wait.userId ||
		request.version <= wait.requestVersion ||
		request.state !== "resolved" ||
		effectiveState !== "resolved" ||
		responses.hasMore ||
		responses.nextCursor !== null
	)
		return;
	return responses.data.find(
		(response) =>
			response.requestId === request.id &&
			response.resolvesRequest &&
			response.respondedByType === "user" &&
			response.respondedById === wait.userId &&
			["handoff_accepted", "answer", "input_provided"].includes(
				response.responseKind,
			),
	)?.id;
}

/**
 * A request that is no longer open can never produce the verified human
 * response a wait needs: it was cancelled, expired, or closed some other way.
 * The wait releases so the lane re-checks the Work instead of holding forever.
 */
export function laneWaitTerminal(wait: LaneWait, value: unknown): boolean {
	const parsed = safeParseServerResponse(GetWorkInteractionResultSchema, value);
	if (!parsed.success) return false;
	const { request, effectiveState } = parsed.data;
	return (
		request.id === wait.interactionId &&
		request.orgId === wait.orgId &&
		request.workItemId === wait.workItemId &&
		effectiveState !== "open"
	);
}

export class LaneOutcomeReadError extends Error {}

const ciRunSchema = z.object({
	id: z.number().int().positive(),
	workflow_id: z.number().int().positive(),
	run_attempt: z.number().int().positive(),
	name: z.string(),
	status: z.string(),
	conclusion: z.string().nullable(),
	head_branch: z.string(),
	head_sha: z.string().regex(/^[a-f0-9]{40}$/),
});

export const githubRepository = (remote: string) =>
	/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
		remote,
	)?.[1];

const command = async (repo: string, executable: string, args: string[]) =>
	(
		await promisify(execFile)(executable, args, {
			cwd: repo,
			encoding: "utf8",
			timeout: 30_000,
			maxBuffer: 16 * 1024 * 1024,
		})
	).stdout.trim();

/** The approval ledger pins criteria separately from the accepted outcome text. */
const CiRecoveryCriteriaSchema = z.strictObject({
	contractVersion: z.number().int().positive(),
	outcomeText: z.string().min(1).max(2000),
	repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
	workflowId: z.number().int().positive(),
	workflowName: z.string().min(1).max(300),
	workflowPath: z.string().regex(/^\.github\/workflows\/[\w.-]+\.ya?ml$/),
	runId: z.number().int().positive(),
	runAttempt: z.number().int().positive(),
	runName: z.string().min(1).max(300),
	runCommitSha: z.string().regex(/^[a-f0-9]{40}$/),
	minimumCommit: z.string().regex(/^[a-f0-9]{40}$/),
	// Push gates cannot stand in for scheduled or explicitly requested full runs.
	event: z.enum(["schedule", "workflow_dispatch"]),
	requiredJobs: z.array(z.string().min(1).max(300)).min(1).max(500),
});

export async function verifyExistingLaneResult(
	repo: string,
	result: ExistingLaneResult,
	run: (executable: string, args: string[]) => string | Promise<string> = (
		executable,
		args,
	) => command(repo, executable, args),
	authorization?: { orgId: string; response: unknown },
) {
	const approval = safeParseServerResponse(
		ListWorkApprovalInboxResultSchema.extend({
			data: z.array(
				ListWorkApprovalInboxResultSchema.shape.data.element.pick({
					proposal: true,
					effectiveStatus: true,
					decision: true,
				}),
			),
		}),
		authorization?.response,
	);
	if (!approval.success)
		throw new LaneOutcomeReadError(
			"CI recovery approval receipt is unavailable",
		);
	const rows = approval.data;
	const row = rows.data[0];
	if (
		rows.hasMore ||
		rows.nextCursor !== null ||
		rows.data.length !== 1 ||
		!row ||
		row.proposal.id !== result.ciApprovalId ||
		row.proposal.orgId !== authorization?.orgId ||
		row.proposal.workItemId !== result.workItemId ||
		row.proposal.workItemVersion !== result.workVersion ||
		row.proposal.action !== "admission" ||
		row.proposal.authorityKey !== "ci:recovery" ||
		row.effectiveStatus !== "approved" ||
		row.proposal.status !== "approved" ||
		row.decision?.decision !== "approved" ||
		row.decision.proposalId !== row.proposal.id ||
		row.decision.resolvedProposalVersion !== row.proposal.version ||
		row.decision.deciderType !== row.proposal.approverType ||
		row.decision.deciderId !== row.proposal.approverId
	)
		throw new Error(
			"CI recovery requires the exact approved Work revision receipt",
		);
	const criteria = CiRecoveryCriteriaSchema.parse(
		row.proposal.proposal.ciRecovery,
	);
	if (
		criteria.contractVersion !== result.contractVersion ||
		criteria.outcomeText !== result.outcomeText ||
		criteria.runId !== result.runId ||
		criteria.workflowName !== result.workflowName ||
		criteria.minimumCommit !== result.minimumCommit
	)
		throw new Error("CI recovery declaration differs from approved criteria");
	const repository = githubRepository(
		await run("git", ["remote", "get-url", "origin"]),
	);
	if (repository !== criteria.repository)
		throw new Error("CI recovery approval does not match the checkout origin");
	let proof;
	let workflow;
	let jobs;
	let latestFullRuns;
	const fullRunSchema = ciRunSchema.extend({
		event: z.string(),
		path: z.string(),
		run_number: z.number().int().positive(),
	});
	try {
		await run("git", [
			"fetch",
			"--no-tags",
			"origin",
			"refs/heads/main:refs/remotes/origin/main",
		]);
		proof = fullRunSchema.parse(
			JSON.parse(
				await run("gh", [
					"api",
					`repos/${repository}/actions/runs/${result.runId}`,
				]),
			),
		);
		workflow = z
			.object({ id: z.number(), name: z.string(), path: z.string() })
			.parse(
				JSON.parse(
					await run("gh", [
						"api",
						`repos/${repository}/actions/workflows/${criteria.workflowId}`,
					]),
				),
			);
		latestFullRuns = (
			await Promise.all(
				["schedule", "workflow_dispatch"].map(
					async (event) =>
						z
							.object({ workflow_runs: z.array(fullRunSchema).max(1) })
							.parse(
								JSON.parse(
									await run("gh", [
										"api",
										`repos/${repository}/actions/workflows/${criteria.workflowId}/runs?branch=main&event=${event}&per_page=1`,
									]),
								),
							).workflow_runs,
				),
			)
		).flat();
		// Read this attempt only; a successful job from an earlier attempt is not proof.
		jobs = z
			.object({
				total_count: z.number().int().nonnegative(),
				jobs: z.array(
					z.object({
						name: z.string(),
						status: z.string(),
						conclusion: z.string().nullable(),
					}),
				),
			})
			.parse(
				JSON.parse(
					await run("gh", [
						"api",
						"--paginate",
						"--slurp",
						`repos/${repository}/actions/runs/${result.runId}/attempts/${criteria.runAttempt}/jobs?per_page=100`,
					]),
				).reduce(
					(
						all: { total_count: number; jobs: unknown[] },
						page: { total_count: number; jobs: unknown[] },
					) => ({
						total_count: page.total_count,
						jobs: [...all.jobs, ...page.jobs],
					}),
					{ total_count: 0, jobs: [] },
				),
			);
	} catch (error) {
		throw new LaneOutcomeReadError(String(error));
	}
	const sha = proof.head_sha;
	if (
		!latestFullRuns.some(
			(latest) =>
				latest.id === proof.id &&
				latest.run_attempt === proof.run_attempt &&
				latest.head_sha === sha &&
				latest.status === "completed" &&
				latest.conclusion === "success",
		) ||
		latestFullRuns.some(
			(latest) =>
				latest.run_number > proof.run_number ||
				(latest.run_number === proof.run_number && latest.id !== proof.id),
		) ||
		proof.id !== criteria.runId ||
		proof.workflow_id !== criteria.workflowId ||
		proof.run_attempt !== criteria.runAttempt ||
		proof.name !== criteria.runName ||
		proof.event !== criteria.event ||
		proof.path !== criteria.workflowPath ||
		workflow.id !== criteria.workflowId ||
		workflow.name !== criteria.workflowName ||
		workflow.path !== criteria.workflowPath ||
		sha !== criteria.runCommitSha ||
		proof.status !== "completed" ||
		proof.conclusion !== "success" ||
		proof.head_branch !== "main" ||
		jobs.total_count !== jobs.jobs.length ||
		criteria.requiredJobs.some((name) => {
			const matches = jobs.jobs.filter((job) => job.name === name);
			return (
				matches.length !== 1 ||
				matches[0]!.status !== "completed" ||
				matches[0]!.conclusion !== "success"
			);
		})
	)
		throw new Error(
			"CI recovery does not match the approved successful full-run identity and jobs",
		);
	for (const [ancestor, descendant] of [
		[result.commitSha, sha],
		[criteria.minimumCommit, sha],
		[sha, "refs/remotes/origin/main"],
	]) {
		try {
			await run("git", ["merge-base", "--is-ancestor", ancestor!, descendant!]);
		} catch {
			throw new Error(
				"Existing CI commits do not satisfy the accepted ancestry",
			);
		}
	}
	return {
		mode: "verified_existing" as const,
		commitSha: result.commitSha,
		runId: result.runId,
		runAttempt: proof.run_attempt,
		runCommitSha: sha,
		evidenceUri: `https://github.com/${repository}/actions/runs/${result.runId}`,
		rootCause: result.rootCause,
		ciApprovalId: result.ciApprovalId,
	};
}

/** Verifies a result landed in another repository owned beside this checkout. */
export async function verifyRepositoryLaneResult(
	repo: string,
	result: RepositoryCapableLaneResult,
	run: (executable: string, args: string[]) => string | Promise<string> = (
		executable,
		args,
	) => command(repo, executable, args),
) {
	const repositoryProof = result.repositoryProof;
	if (!repositoryProof) throw new Error("Repository proof is required");
	const source = githubRepository(
		await run("git", ["remote", "get-url", "origin"]),
	);
	if (!source)
		throw new Error("Repository proof requires the checkout's GitHub origin");
	const target = repositoryProof.repository;
	if (
		target.split("/")[0]!.toLowerCase() !== source.split("/")[0]!.toLowerCase()
	)
		throw new Error("Repository proof must target an allowed GitHub owner");

	const { commitSha, runId, workflowName } = repositoryProof;
	const readGitHub = async (path: string): Promise<unknown> =>
		JSON.parse(await run("gh", ["api", `repos/${target}/${path}`]));
	let proof: z.infer<typeof ciRunSchema>;
	let latest: z.infer<typeof ciRunSchema>;
	let main: string;
	try {
		if (runId === undefined) {
			const { workflow_runs } = z
				.object({ workflow_runs: z.array(ciRunSchema) })
				.parse(
					await readGitHub(
						`actions/runs?branch=main&head_sha=${commitSha}&status=success&per_page=100`,
					),
				);
			const discovered = workflow_runs.find(
				(candidate) =>
					candidate.head_sha === commitSha &&
					candidate.head_branch === "main" &&
					candidate.status === "completed" &&
					candidate.conclusion === "success" &&
					(workflowName === undefined || candidate.name === workflowName),
			);
			if (!discovered)
				throw new Error(
					`No successful main workflow run found for ${commitSha}`,
				);
			proof = discovered;
		} else {
			proof = ciRunSchema.parse(await readGitHub(`actions/runs/${runId}`));
		}
		latest = z
			.object({ workflow_runs: z.array(ciRunSchema).length(1) })
			.parse(
				await readGitHub(
					`actions/workflows/${proof.workflow_id}/runs?branch=main&per_page=1`,
				),
			).workflow_runs[0]!;
		main = z
			.object({ object: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) })
			.parse(await readGitHub("git/ref/heads/main")).object.sha;
	} catch (error) {
		throw new LaneOutcomeReadError(String(error));
	}
	if (
		(runId !== undefined && proof.id !== runId) ||
		(workflowName !== undefined && proof.name !== workflowName) ||
		proof.status !== "completed" ||
		proof.conclusion !== "success" ||
		proof.head_branch !== "main" ||
		latest.id !== proof.id ||
		latest.run_attempt !== proof.run_attempt ||
		latest.status !== "completed" ||
		latest.conclusion !== "success" ||
		latest.head_sha !== proof.head_sha
	)
		throw new Error(
			"Repository proof is not the latest successful main workflow run",
		);
	for (const [ancestor, descendant] of [
		[commitSha, proof.head_sha],
		[proof.head_sha, main],
	]) {
		try {
			z
				.object({ status: z.enum(["ahead", "identical"]) })
				.parse(
					JSON.parse(
						await run("gh", [
							"api",
							`repos/${target}/compare/${ancestor}...${descendant}`,
						]),
					),
				).status;
		} catch (error) {
			if (error instanceof z.ZodError)
				throw new Error("Repository proof commits are not on target main");
			throw new LaneOutcomeReadError(String(error));
		}
	}
	return {
		mode: "repository_commit" as const,
		repository: target,
		commitSha,
		runId: proof.id,
		runAttempt: proof.run_attempt,
		runCommitSha: proof.head_sha,
		evidenceUri: `https://github.com/${target}/actions/runs/${proof.id}`,
	};
}

function checkVerdictRequirement(reviewVersion: unknown) {
	return typeof reviewVersion === "string" && reviewVersion
		? `Return outcome="review_verdict" and verdict="pass", "fail" or "cannot_judge". The runner fills in coversVersion. If you include it, it must identify ${JSON.stringify(reviewVersion)}.`
		: 'Return outcome="review_verdict" and verdict="pass", "fail" or "cannot_judge". Copy the delivery version into "coversVersion" if the Check names one.';
}

export function validateCheckResult(
	result: LaneResultDeclaration | undefined,
	reviewVersion: unknown,
) {
	if (
		result?.outcome !== "review_verdict" ||
		(typeof reviewVersion === "string" &&
			reviewVersion &&
			result.coversVersion !== undefined &&
			normalizeCheckVersion(result.coversVersion) !==
				normalizeCheckVersion(reviewVersion))
	)
		throw new Error(
			`Invalid Check result. ${checkVerdictRequirement(reviewVersion)}`,
		);
	return typeof reviewVersion === "string" && reviewVersion
		? { ...result, coversVersion: reviewVersion }
		: result;
}

export function reviewCheckResultInstruction(
	waitForDeploy: boolean,
	schemaResult: boolean,
	reviewVersion: unknown,
	fence: AdmittedFence & { contractVersion: number },
) {
	const format = schemaResult
		? "End with only the JSON object required by --output-schema. Use null for fields that do not apply."
		: "End with exactly one TEDIX_LANE_RESULT JSON line.";
	const example = JSON.stringify({
		...(schemaResult
			? Object.fromEntries(codexResultKeys.map((key) => [key, null]))
			: {}),
		...fence,
		outcome: "review_verdict",
		verdict: "pass",
		...(typeof reviewVersion === "string" && reviewVersion
			? { coversVersion: reviewVersion }
			: {}),
		evidence: "I verified the accepted outcome.",
	});
	const deploy = waitForDeploy
		? '; if the delivered commits are on main and the only unmet part is that they are not deployed or released yet, add "blocked": {"kind":"deploy","commitSha":"<full delivered commit>","surface":"<surface>"} and this check waits until that surface carries the commit, then runs again (a fix cannot deploy, so never return "fail" for that alone). For "surface" use "desktop" for a Tedix for Mac release, "cli" for a Tedix CLI release, one Ship surface such as "api", "mcp" or "os" when only that deploy proves it, or null when any Ship deploy proves it; Ship deploys never end a "desktop" or "cli" wait'
		: '; if only deployment is missing, describe it in "missing" and return "cannot_judge" without a deploy blocker';
	return (
		`This Work is an independent Check. Verify the live result yourself using the recorded evidence in the brief. Do not change files or commit. ${format} ${checkVerdictRequirement(reviewVersion)} For "pass", record what you checked in "evidence" and cite OS evidence links in "evidenceRefs". For "fail", list unmet parts of the accepted outcome in "findings". Name each class of problem once. Prefix findings that predate this Work with "[pre-existing]" and give only the ID of an open finding already listed in the brief. From the second Check on, check only what changed since the last verdict. Use "cannot_judge" only when blocked` +
		deploy +
		'; otherwise say in "missing" exactly what you lack (access, an ability, or time for data to build up, with the time from which it can be judged) and the owner decides whether to run this check again. Name a missing ability in "missingCapability" (e.g. "ci_run_read", "production_read", "live_ui") and file it as a Work Item. Never end with "someone else should check". Never use "completed", "landed_unverified", "incomplete", "commitSha" or "existingCommits" on a check. Only "fail" opens a Fix, so do not use it for missing access.' +
		`\n\nExample for a passing Check. Keep the Work and delivery fields as shown. Use your own verdict and describe what you checked.\n${schemaResult ? "" : `${LANE_RESULT_PREFIX} `}${example}`
	);
}
