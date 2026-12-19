import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
	getLedgerEvaluationCase,
	hashLedgerEvaluationCase,
} from "../src/ledger-model-evaluation";
import {
	cliFailureEvidence,
	ManagedEvaluationDenied,
	type CliFailureEvidence,
} from "./ledger-qualification-cli-envelope";
import {
	MODELS,
	validateIdentity,
	type Job,
	type ManagedResult,
} from "./ledger-qualification-contract";

export interface RecordResult {
	job: Job;
	evaluationId: string;
	state: "started" | "completed";
	systemHash: string;
	inputHash: string;
	response?: ManagedResult;
	grade?: ReturnType<
		NonNullable<ReturnType<typeof getLedgerEvaluationCase>>["grade"]
	>;
	gradingVersion?: number;
	gradeHistory?: Array<{
		gradingVersion: number | null;
		grade: RecordResult["grade"] | null;
		replacedAt: string;
	}>;
	error?: string;
	denied?: boolean;
	interrupted?: boolean;
	cliFailure?: CliFailureEvidence;
}

export interface ReviewedLedgerContinuation {
	schemaVersion: 2;
	decision: "continue_unrelated_no_replay";
	failedReceipts: Array<{ file: string; sha256: string; evaluationId: string }>;
	preflight: {
		workspace: "connect";
		organization: string;
		callable: string;
		endpoint: "workAgentSessions/evaluateLedgerModel";
		toolName: string;
		transport: "mcp_tools_call";
		responseSha256: string;
		responseFile: string;
		observedAt: string;
		code: "BAD_REQUEST";
		message: "Unknown evaluation case or prompt variant";
		executionId: string | null;
		traceId: string | null;
	};
}
export async function validateContinuation(
	directory: string,
	review: ReviewedLedgerContinuation,
	organization?: string,
	callable?: string,
	toolName?: string,
): Promise<RecordResult[]> {
	const exact = (value: unknown, keys: string[]) =>
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		JSON.stringify(Object.keys(value).sort()) === JSON.stringify(keys.sort());
	const uuid = (value: unknown) =>
		typeof value === "string" &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
			value,
		);
	if (
		!exact(review, [
			"schemaVersion",
			"decision",
			"failedReceipts",
			"preflight",
		]) ||
		!Array.isArray(review.failedReceipts) ||
		review.failedReceipts.length < 1 ||
		review.failedReceipts.length > 16 ||
		review.failedReceipts.some(
			(receipt) =>
				!exact(receipt, ["file", "sha256", "evaluationId"]) ||
				!uuid(receipt.evaluationId) ||
				!/^[a-f0-9]{64}\.json$/.test(receipt.file) ||
				!/^[a-f0-9]{64}$/.test(receipt.sha256),
		) ||
		new Set(review.failedReceipts.map((receipt) => receipt.file)).size !==
			review.failedReceipts.length ||
		new Set(review.failedReceipts.map((receipt) => receipt.evaluationId))
			.size !== review.failedReceipts.length ||
		!exact(review.preflight, [
			"workspace",
			"organization",
			"callable",
			"endpoint",
			"toolName",
			"transport",
			"responseSha256",
			"responseFile",
			"observedAt",
			"code",
			"message",
			"executionId",
			"traceId",
		]) ||
		review.schemaVersion !== 2 ||
		review.decision !== "continue_unrelated_no_replay" ||
		!organization ||
		!callable ||
		!toolName ||
		review.preflight.endpoint !== "workAgentSessions/evaluateLedgerModel" ||
		review.preflight.toolName !== toolName ||
		review.preflight.transport !== "mcp_tools_call" ||
		!/^[a-f0-9]{64}$/.test(review.preflight.responseSha256) ||
		typeof review.preflight.responseFile !== "string" ||
		!isAbsolute(review.preflight.responseFile) ||
		review.preflight.organization !== organization ||
		review.preflight.callable !== callable ||
		review.preflight.workspace !== "connect" ||
		review.preflight.code !== "BAD_REQUEST" ||
		review.preflight.message !== "Unknown evaluation case or prompt variant" ||
		!Number.isFinite(Date.parse(review.preflight.observedAt)) ||
		(review.preflight.executionId !== null &&
			!uuid(review.preflight.executionId)) ||
		(review.preflight.traceId !== null && !uuid(review.preflight.traceId))
	)
		throw new Error(
			"Invalid reviewed continuation or same-actor preflight binding",
		);
	const preflightBytes = await readFile(review.preflight.responseFile);
	if (
		createHash("sha256").update(preflightBytes).digest("hex") !==
		review.preflight.responseSha256
	)
		throw new Error("Reviewed native preflight response hash mismatch");
	const preflightResult = JSON.parse(preflightBytes.toString("utf8")) as Record<
		string,
		unknown
	>;
	const preflightMeta = preflightResult?._meta as
		| Record<string, unknown>
		| undefined;
	const preflightError = preflightResult?.structuredContent as
		| Record<string, unknown>
		| undefined;
	const transportError = preflightMeta?.["tedix/error"] as
		| Record<string, unknown>
		| undefined;
	if (
		!preflightResult ||
		preflightResult.isError !== true ||
		(preflightResult.resultType !== undefined &&
			preflightResult.resultType !== "complete") ||
		cliFailureEvidence(null, preflightResult).kind !== "indeterminate" ||
		preflightError?.code !== "BAD_REQUEST" ||
		preflightError.message !== review.preflight.message ||
		transportError?.code !== "BAD_REQUEST" ||
		transportError.status !== 400 ||
		cliFailureEvidence(null, preflightError).kind !== "indeterminate" ||
		(preflightError.executionId ?? null) !== review.preflight.executionId ||
		(preflightMeta?.["com.tedix/traceId"] ?? preflightError.traceId ?? null) !==
			review.preflight.traceId
	)
		throw new Error(
			"Reviewed native preflight does not prove the fixed-case validation error",
		);
	const failures: RecordResult[] = [];
	for (const receipt of review.failedReceipts) {
		const bytes = await readFile(join(directory, receipt.file), "utf8");
		if (createHash("sha256").update(bytes).digest("hex") !== receipt.sha256)
			throw new Error("Reviewed failed receipt hash mismatch");
		const failed = JSON.parse(bytes) as RecordResult;
		if (
			failed.evaluationId !== receipt.evaluationId ||
			failed.state !== "completed" ||
			failed.grade?.passed !== false ||
			!failed.interrupted ||
			failed.cliFailure?.kind !== "indeterminate"
		)
			throw new Error(
				"Only an indeterminate failed receipt can receive reviewed continuation",
			);
		if (
			failed.cliFailure?.approvalId ||
			["FORBIDDEN", "UNAUTHORIZED"].includes(failed.cliFailure?.errorCode ?? "")
		)
			throw new Error("Authorization and approval failures remain blocked");
		const fixture = getLedgerEvaluationCase(
			failed.job.surface,
			failed.job.caseId,
			failed.job.promptVariant,
		);
		if (!fixture || !MODELS.includes(failed.job.modelRef))
			throw new Error("Invalid reviewed failed job");
		const hashes = await hashLedgerEvaluationCase(fixture);
		const key = createHash("sha256")
			.update(JSON.stringify({ job: failed.job, ...hashes }))
			.digest("hex");
		if (
			`${key}.json` !== receipt.file ||
			failed.systemHash !== hashes.systemHash ||
			failed.inputHash !== hashes.inputHash
		)
			throw new Error("Reviewed failed job identity mismatch");
		if (failed.response) {
			validateIdentity(failed.response, failed.job, failed.evaluationId);
			if (
				failed.response.systemHash !== hashes.systemHash ||
				failed.response.inputHash !== hashes.inputHash ||
				cliFailureEvidence(null, failed.response).kind !== "indeterminate" ||
				/HTTP (401|403)\b/.test(String(failed.response.error))
			)
				throw new Error(
					"Reviewed response identity or authorization remains blocked",
				);
		}
		failures.push(failed);
	}
	const reviewedFiles = new Set(
		review.failedReceipts.map((receipt) => receipt.file),
	);
	for (const file of await readdir(directory)) {
		if (!/^[a-f0-9]{64}\.json$/.test(file) || reviewedFiles.has(file)) continue;
		const other = JSON.parse(
			await readFile(join(directory, file), "utf8"),
		) as RecordResult;
		await validateStoredReceipt(other, file);
		if (other.denied || other.interrupted || other.state !== "completed")
			throw new Error(
				"Another denied, indeterminate or unsettled receipt remains blocked",
			);
	}
	return failures;
}

export async function validateStoredReceipt(
	stored: RecordResult,
	file: string,
) {
	const fixture = getLedgerEvaluationCase(
		stored.job.surface,
		stored.job.caseId,
		stored.job.promptVariant,
	);
	if (
		!fixture ||
		!MODELS.includes(stored.job.modelRef) ||
		!Number.isInteger(stored.job.repetition) ||
		stored.job.repetition < 0 ||
		stored.job.repetition > 2
	)
		throw new Error("Persisted evaluation identity mismatch");
	const hashes = await hashLedgerEvaluationCase(fixture);
	const key = createHash("sha256")
		.update(JSON.stringify({ job: stored.job, ...hashes }))
		.digest("hex");
	if (
		file !== `${key}.json` ||
		stored.systemHash !== hashes.systemHash ||
		stored.inputHash !== hashes.inputHash
	)
		throw new Error("Persisted evaluation identity mismatch");
	if (stored.response) {
		validateIdentity(stored.response, stored.job, stored.evaluationId);
		if (
			stored.response.systemHash !== hashes.systemHash ||
			stored.response.inputHash !== hashes.inputHash
		)
			throw new Error("Persisted evaluation response hash mismatch");
		if (
			cliFailureEvidence(null, stored.response).kind !== "indeterminate" ||
			/HTTP (401|403)\b/.test(String(stored.response.error))
		)
			throw new ManagedEvaluationDenied(
				"Stored evaluation response requires authorization review",
			);
	}
}
