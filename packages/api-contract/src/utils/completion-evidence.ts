import * as z from "zod";
import { CatalogAppDetailSchema } from "../schemas/catalog-apps";
import {
	type CompletionEvidence,
	CompletionEvidenceSchema,
	type CompletionEvidenceStatus,
} from "../schemas/execution-evidence";
import { TediSchema } from "../schemas/tedi";
import { asRecord } from "./is-record";

function stringValue(
	record: Record<string, unknown> | null,
	key: string,
): string | null {
	const value = record?.[key];
	return typeof value === "string" && value.length > 0 ? value : null;
}

const EVIDENCE_REF_KEYS = new Set([
	"artifactId",
	"commitOid",
	"deploymentId",
	"executionId",
	"jobId",
	"leaseId",
	"runId",
	"traceBundleId",
	"traceId",
	"workItemId",
]);

function evidenceRefs(
	record: Record<string, unknown> | null,
	depth = 0,
): string[] {
	if (!record || depth > 6) return [];
	const refs = [
		"artifactId",
		"commitOid",
		"deploymentId",
		"executionId",
		"jobId",
		"leaseId",
		"runId",
		"traceBundleId",
		"traceId",
		"workItemId",
	]
		.map((key) => stringValue(record, key))
		.filter((value): value is string => value !== null);
	for (const key of ["artifactRefs", "evidenceRefs"]) {
		const values = record[key];
		if (Array.isArray(values)) {
			refs.push(
				...values.filter(
					(value): value is string =>
						typeof value === "string" && value.length > 0,
				),
			);
		}
	}
	for (const [key, value] of Object.entries(record)) {
		if (EVIDENCE_REF_KEYS.has(key) || key === "artifactRefs") continue;
		if (Array.isArray(value)) {
			for (const item of value) {
				refs.push(...evidenceRefs(asRecord(item), depth + 1));
			}
			continue;
		}
		refs.push(...evidenceRefs(asRecord(value), depth + 1));
	}
	return [...new Set(refs)];
}

function isWorkEvidencePreviewResult(
	operation: string,
	record: Record<string, unknown>,
): boolean {
	if (operation !== "preview_evidence") return false;
	if (record.status === "available")
		return (
			typeof record.canonicalUri === "string" &&
			record.canonicalUri.length > 0 &&
			typeof record.mediaType === "string" &&
			record.mediaType.length > 0 &&
			typeof record.digest === "string" &&
			record.digest.length > 0 &&
			typeof record.text === "string" &&
			record.text.length <= 51_200 &&
			typeof record.truncated === "boolean"
		);
	if (record.status === "unavailable")
		return typeof record.reason === "string" && record.reason.length > 0;
	if (record.status !== "external" || record.trust !== "unverified_external")
		return false;
	if (typeof record.href !== "string" || record.href.length === 0) return false;
	try {
		const url = new URL(record.href);
		return url.protocol === "https:" && !url.username && !url.password;
	} catch {
		return false;
	}
}

function inferStatus(
	operation: string,
	record: Record<string, unknown> | null,
): CompletionEvidenceStatus {
	if (!record) return "succeeded";
	// The exact typed lookup reports the entity's lifecycle, not operation
	// completion. Keep all other signals on the original record authoritative.
	const entityLookup =
		(operation === "get_tedi" && TediSchema.safeParse(record).success) ||
		(operation === "get_catalog_app" &&
			["ENABLED", "DISABLED"].includes(String(record.status)) &&
			CatalogAppDetailSchema.safeParse(record).success);
	// Answering or withdrawing an approval returns the request in its new state.
	const approvalAnswer =
		z.uuid().safeParse(record.id).success &&
		((operation === "cancel_tedi_approvals" && record.status === "cancelled") ||
			(operation === "resolve_tedi_approvals" &&
				["approved", "rejected"].includes(String(record.status))));
	const status =
		entityLookup || approvalAnswer
			? null
			: stringValue(record, "status")?.toLowerCase();
	// Interaction mutations return the request's lifecycle in `state`. A
	// cancelled request is the successful result of cancellation, not a
	// cancelled tool call. Explicit operation failure flags still apply below.
	const interactionLifecycle =
		[
			"create_work_interaction",
			"cancel_work_interaction",
			"review_work_interaction",
			"route_work_ownership_request",
		].includes(operation) &&
		z.uuid().safeParse(record.id).success &&
		z.uuid().safeParse(record.orgId).success &&
		["user", "tedi", "external_agent"].includes(
			String(record.requestedFromType),
		) &&
		stringValue(record, "requestedFromId") !== null &&
		typeof record.version === "number" &&
		Number.isInteger(record.version) &&
		record.version > 0 &&
		["open", "resolved", "cancelled", "expired"].includes(String(record.state));
	const state = interactionLifecycle
		? null
		: stringValue(record, "state")?.toLowerCase();
	if (
		record.canceled === true ||
		status === "canceled" ||
		status === "cancelled" ||
		state === "canceled" ||
		state === "cancelled"
	)
		return "canceled";
	if (
		record.timedOut === true ||
		record.ok === false ||
		record.success === false ||
		record.isError === true ||
		record.error ||
		(typeof record.exitCode === "number" && record.exitCode !== 0) ||
		(record.terminal === true && record.exitCode == null) ||
		status === "failed" ||
		status === "failure" ||
		status === "error" ||
		status === "timeout" ||
		status === "timed_out" ||
		status === "timed-out" ||
		status === "blocked" ||
		status === "denied" ||
		state === "failed" ||
		state === "failure" ||
		state === "error" ||
		state === "timeout" ||
		state === "timed_out" ||
		state === "timed-out" ||
		state === "blocked" ||
		state === "denied"
	)
		return "failed";
	if (status === "partial" || state === "partial" || record.partial === true)
		return "partial";
	if (
		status === "pending" ||
		status === "queued" ||
		status === "running" ||
		status === "provisioning" ||
		state === "pending" ||
		state === "queued" ||
		state === "running" ||
		state === "provisioning" ||
		record.running === true ||
		record.terminal === false
	)
		return "pending";
	// `preview_evidence` reports the domain result in `status`: available bytes,
	// a current fail-closed unavailability, or an explicitly unverified external
	// link. All three mean the read operation itself completed. Keep this scoped
	// to the exact tool and complete public response shapes; globally treating an
	// arbitrary `available`/`unavailable` string as success would hide provider
	// partials and make unsafe retries look terminal.
	if (isWorkEvidencePreviewResult(operation, record)) return "succeeded";
	// This tool returns "removed" after revoking the invitations.
	if (operation === "remove_person_from_share" && record.status === "removed")
		return "succeeded";
	if (
		record.terminal === true &&
		typeof record.exitCode === "number" &&
		record.exitCode === 0
	)
		return "succeeded";
	const successStatuses = new Set([
		"complete",
		"completed",
		// An idempotent create: it made the parts, or they already existed.
		"created",
		"unchanged",
		"healthy",
		"ok",
		"ready",
		"success",
		"succeeded",
		"valid",
	]);
	if (status && !successStatuses.has(status)) return "partial";
	if (state && !successStatuses.has(state)) return "partial";
	return "succeeded";
}

export function buildCompletionEvidence(input: {
	operation: string;
	result: unknown;
	retryKey: string;
	/**
	 * Explicit, provider-issued operation confirmation supplied by a trusted
	 * adapter. The generic builder never derives this from result IDs, status,
	 * evidence references, or a successful return.
	 */
	providerConfirmation?: string | null;
	attempts?: number;
	limit?: number;
	blocked?: boolean;
	target?: string | null;
}): CompletionEvidence {
	const record = asRecord(input.result);
	let status = inferStatus(input.operation, record);
	if (
		input.operation === "open_computer" &&
		record?.ready === false &&
		status === "succeeded"
	)
		status = "pending";
	if (
		input.operation === "read_execution" &&
		record?.found === false &&
		status === "succeeded"
	)
		status = "partial";
	const startedJob =
		input.operation === "exec" &&
		(record?.accepted === true || record?.running === true) &&
		stringValue(record, "executionId") !== null &&
		status !== "failed" &&
		status !== "canceled";
	if (startedJob) status = "pending";
	const completedJob =
		(input.operation === "exec" || input.operation === "read_execution") &&
		record?.terminal === true &&
		record?.exitCode === 0 &&
		status === "succeeded";
	const supportedClaims = startedJob
		? ["the durable job was accepted"]
		: status === "succeeded"
			? [
					completedJob
						? "the command completed successfully"
						: `${input.operation} returned successfully`,
				]
			: status === "pending"
				? [`${input.operation} is still pending`]
				: [];
	const unsupportedClaims =
		status === "failed" || status === "canceled"
			? [`${input.operation} completed successfully`]
			: startedJob
				? [
						"the job completed",
						"the build, test, validation, or deployment passed",
					]
				: status === "pending" || status === "partial"
					? [`${input.operation} fully completed`]
					: [];
	const retryable =
		(status === "failed" || status === "partial") &&
		record?.retryable !== false;
	const blocked = input.blocked ?? false;
	return CompletionEvidenceSchema.parse({
		operation: input.operation,
		status,
		supportedClaims,
		unsupportedClaims,
		evidenceRefs: evidenceRefs(record),
		providerConfirmation:
			typeof input.providerConfirmation === "string" &&
			input.providerConfirmation.trim().length > 0
				? input.providerConfirmation.trim().slice(0, 500)
				: "unknown",
		target:
			input.target ??
			stringValue(record, "executionId") ??
			stringValue(record, "jobId") ??
			stringValue(record, "workItemId") ??
			stringValue(record, "runId") ??
			null,
		instruction: blocked
			? "Do not repeat this identical call. Inspect the failure and change the arguments or execution plan."
			: status === "failed"
				? "Report the failure honestly. Retry only after changing the cause or the call arguments."
				: startedJob || status === "pending"
					? "Claim completion only after a terminal receipt. Follow the tool's completion instructions: yield for an automatic wake when provided; otherwise use its documented status check."
					: status === "partial"
						? "Label the result partial and name what remains unproven."
						: "Claim only the supported claims and cite the evidence references.",
		retry: {
			key: input.retryKey,
			attempts: input.attempts ?? 0,
			limit: input.limit ?? 2,
			blocked,
			retryable: retryable && !blocked,
		},
	});
}

export function withCompletionEvidence(
	operation: string,
	result: unknown,
	retry: {
		key: string;
		attempts?: number;
		limit?: number;
		blocked?: boolean;
	} = { key: operation },
): Record<string, unknown> {
	const record = asRecord(result);
	return {
		...(record ?? { value: result }),
		completionEvidence: buildCompletionEvidence({
			operation,
			result,
			retryKey: retry.key,
			attempts: retry.attempts,
			limit: retry.limit,
			blocked: retry.blocked,
		}),
	};
}
