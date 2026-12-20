import { createHash } from "node:crypto";
import {
	findRuntimeAdmissionEvidence,
	findRuntimeAdmissionIdentity,
	findRuntimeAdmissionReceipt,
	runtimeAdmissionTableExists,
} from "@tedix/db/queries/durable-sqlite/runtime-admission";
import {
	canonical,
	fail,
	parse,
	record,
	text,
} from "./runtime-admission-codec";
import type {
	AcceptedRuntimeTurn,
	AdmissionCtx,
} from "./runtime-admission-types";

export function hasAdmissionTable(
	ctx: AdmissionCtx,
	table:
		| "runtime_admission_identities"
		| "runtime_admission_evidence"
		| "runtime_admission_receipts",
): boolean {
	return runtimeAdmissionTableExists(ctx.db, table);
}

export function readIdentity(
	ctx: AdmissionCtx,
	runId: string,
): AcceptedRuntimeTurn {
	text(runId);
	if (!hasAdmissionTable(ctx, "runtime_admission_identities"))
		fail("missing accepted identity");
	const row = findRuntimeAdmissionIdentity(ctx.db, runId);
	if (!row) fail("missing accepted identity");
	const r = parse(row.record);
	if (canonical(r.owner) !== canonical(ctx.owner) || r.runId !== runId)
		fail("accepted owner changed");
	text(r.sessionKey);
	text(r.principalId);
	text(r.inputHash);
	text(r.requestHash);
	if (
		typeof r.generation !== "number" ||
		!Number.isSafeInteger(r.generation) ||
		r.generation < 1
	)
		fail("invalid accepted generation");
	return r as unknown as AcceptedRuntimeTurn;
}

export type ReceiptClaim = {
	turnId: string;
	requestHash: string;
	generation: number;
	submissionId: string;
};

/** Retained cleanup is evidence only after both original identities and the actual final receipt agree. */
export function verifyCompletedImageCleanup(
	ctx: AdmissionCtx,
	key: string,
	value: unknown,
	receiptContext: boolean,
	receiptSnapshot: (ctx: AdmissionCtx, claim: ReceiptClaim) => string,
): unknown {
	const row = record(value),
		authority = record(row.authority),
		page = record(row.page);
	const runId = text(row.runId),
		sessionKey = text(row.sessionKey),
		workflowInstanceId = text(row.workflowInstanceId);
	const cleanupId = `workflow-image-cleanup:${encodeURIComponent(runId)}`;
	const strict = (r: Record<string, unknown>, keys: string[]) => {
		if (Object.keys(r).some((k) => !keys.includes(k)))
			fail("unsettled image cleanup obligation");
	};
	strict(row, [
		"kind",
		"tediId",
		"orgId",
		"runId",
		"workflowInstanceId",
		"sessionKey",
		"refs",
		"intent",
		"authority",
		"dispatchRequested",
		"terminalIntent",
		"page",
		"completed",
	]);
	strict(authority, ["runId", "generation", "requestHash"]);
	strict(page, ["keys", "cursor", "nextCursor", "truncated", "stage"]);
	if (
		key !== `workflow-image-cleanup:${runId}` ||
		row.kind !== "workflow_image_cleanup" ||
		row.intent !== "uploaded_images" ||
		row.tediId !== ctx.owner.tediId ||
		row.orgId !== ctx.owner.orgId ||
		row.completed !== true ||
		typeof row.dispatchRequested !== "boolean" ||
		(row.terminalIntent !== undefined &&
			row.terminalIntent !== "terminal" &&
			row.terminalIntent !== "cancelled") ||
		authority.runId !== cleanupId ||
		page.stage !== "acknowledged" ||
		page.truncated !== false ||
		page.nextCursor !== null ||
		(page.cursor !== null && typeof page.cursor !== "string") ||
		!Array.isArray(row.refs) ||
		!row.refs.length ||
		row.refs.length > 4 ||
		!Array.isArray(page.keys) ||
		new Set(page.keys).size !== page.keys.length
	)
		fail("unsettled image cleanup obligation");
	const prefix = `__runtime/workflow-images/${encodeURIComponent(text(row.tediId))}/${encodeURIComponent(runId)}/`;
	const keys = new Set([prefix + "manifest.json"]);
	for (const raw of row.refs) {
		const ref = record(raw);
		strict(ref, ["key", "sha256", "mediaType", "fileName"]);
		if (
			typeof ref.sha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(ref.sha256) ||
			ref.key !== prefix + ref.sha256 + ".json" ||
			![
				"image/png",
				"image/jpeg",
				"image/jpg",
				"image/webp",
				"image/gif",
			].includes(String(ref.mediaType)) ||
			typeof ref.fileName !== "string" ||
			ref.fileName.length > 512
		)
			fail("unsettled image cleanup obligation");
		keys.add(ref.key as string);
	}
	if (page.keys.some((k) => typeof k !== "string" || !keys.has(k)))
		fail("unsettled image cleanup obligation");
	const sha = (v: string) => createHash("sha256").update(v).digest("hex");
	const loadIdentity = (id: string) => {
		const accepted = readIdentity(ctx, id),
			saved = findRuntimeAdmissionIdentity(ctx.db, id)!;
		const { requestHash, ...fields } = accepted;
		const core = ctx.gate.claim(id);
		if (
			sha(saved.input) !== accepted.inputHash ||
			sha(canonical(fields)) !== requestHash ||
			!core ||
			core.requestHash !== requestHash ||
			core.generation !== accepted.generation
		)
			fail("unsettled image cleanup obligation");
		return { accepted, saved, core };
	};
	const original = loadIdentity(runId),
		cleanup = loadIdentity(cleanupId);
	if (parse(original.saved.input).kind === "workflow_image_cleanup")
		fail("nested image cleanup authority");
	const input = {
		kind: row.kind,
		tediId: row.tediId,
		orgId: row.orgId,
		runId,
		workflowInstanceId,
		sessionKey,
		refs: row.refs,
		intent: row.intent,
	};
	if (
		canonical(parse(cleanup.saved.input)) !== canonical(input) ||
		original.accepted.sessionKey !== sessionKey ||
		cleanup.accepted.sessionKey !== sessionKey ||
		cleanup.accepted.principalId !== original.accepted.principalId ||
		cleanup.accepted.generation !== original.accepted.generation ||
		cleanup.accepted.generation !== authority.generation ||
		cleanup.accepted.requestHash !== authority.requestHash ||
		cleanup.core.status !== "completed" ||
		!cleanup.core.completion
	)
		fail("unsettled image cleanup obligation");
	if (
		!hasAdmissionTable(ctx, "runtime_admission_receipts") ||
		!hasAdmissionTable(ctx, "runtime_admission_evidence")
	)
		fail("unsettled image cleanup obligation");
	const storedReceipt = findRuntimeAdmissionReceipt(ctx.db, cleanupId);
	if (storedReceipt === undefined) fail("unsettled image cleanup obligation");
	const receipt = parse(storedReceipt),
		finalPage = {
			keys: page.keys,
			cursor: page.cursor,
			nextCursor: page.nextCursor,
			truncated: page.truncated,
		};
	const claim = {
		turnId: cleanupId,
		requestHash: cleanup.accepted.requestHash,
		generation: cleanup.accepted.generation,
		submissionId: cleanupId,
	};
	if (
		canonical(receipt) !==
		canonical({
			accepted: cleanup.accepted,
			sourceId: cleanupId,
			receipt: { input, receipt: finalPage },
		})
	)
		fail("unsettled image cleanup obligation");
	const evidence = findRuntimeAdmissionEvidence(
		ctx.db,
		cleanup.core.completion,
	);
	if (
		!evidence ||
		evidence.action !== "complete" ||
		evidence.claim !== canonical(claim) ||
		evidence.snapshot !== receiptSnapshot(ctx, claim) ||
		sha(
			canonical({
				action: "complete",
				owner: ctx.owner,
				snapshot: evidence.snapshot,
				claim,
			}),
		) !== cleanup.core.completion
	)
		fail("unsettled image cleanup obligation");
	return {
		key,
		row,
		// Any receipt sharing this accounting owner must survive its later completion.
		original: receiptContext
			? {
					...original,
					core: {
						turnId: original.core.turnId,
						requestHash: original.core.requestHash,
						generation: original.core.generation,
					},
				}
			: original,
		cleanup,
		receipt: storedReceipt,
		evidence,
		completion: cleanup.core.completion,
	};
}
