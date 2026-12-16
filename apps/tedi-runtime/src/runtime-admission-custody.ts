import { createHash } from "node:crypto";
import {
	findRuntimeAdmissionEvidence,
	findRuntimeAdmissionIdentity,
	findRuntimeAdmissionReceipt,
	listRuntimeAdmissionIdentityInput,
	listRuntimeAdmissionReceipt,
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

/** Every table name, for the native-state snapshot; admission tables are not facts. */
export function tableNames(ctx: AdmissionCtx): Set<string> {
	return new Set(
		ctx.storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type='table'",
			)
			.toArray()
			.map((r) => r.name),
	);
}
export function hasAdmissionTable(
	ctx: AdmissionCtx,
	table:
		| "runtime_admission_identities"
		| "runtime_admission_evidence"
		| "runtime_admission_receipts",
): boolean {
	return runtimeAdmissionTableExists(ctx.db, table);
}
/** Operation claims retain their immutable parent accounting owner across continuations. */
export function accountingOwnerRunId(
	ctx: AdmissionCtx,
	turnId: string,
): string {
	const row = findRuntimeAdmissionIdentity(ctx.db, turnId);
	if (!row) fail("missing accepted accounting owner");
	const original = parse(row.input);
	return original.parentRunId === undefined
		? turnId
		: text(original.parentRunId);
}
export function receiptSnapshot(
	ctx: AdmissionCtx,
	claim?: {
		turnId: string;
		requestHash: string;
		generation: number;
		submissionId: string;
	},
): string {
	assertTerminalCustody(ctx, claim);
	const accountingRunId = accountingOwnerRunId(ctx, claim!.turnId);
	return canonical({
		owner: ctx.owner,
		claim,
		accepted: readIdentity(ctx, claim!.turnId),
		acceptedInput: listRuntimeAdmissionIdentityInput(ctx.db, claim!.turnId),
		receipt: hasAdmissionTable(ctx, "runtime_admission_receipts")
			? listRuntimeAdmissionReceipt(ctx.db, claim!.turnId)
			: [],
		imageCleanup: (() => {
			const key = `workflow-image-cleanup:${accountingRunId}`,
				value = ctx.storage.kv.get(key);
			return value === undefined
				? null
				: completedImageCleanup(ctx, key, value, true);
		})(),
		accounting: [
			ctx.storage.kv.get(`think-accounting:${accountingRunId}`) ?? null,
			ctx.storage.kv.get(`pi-accounting:${accountingRunId}`) ?? null,
		],
	});
}
/** Retained cleanup is evidence only after both original identities and the actual final receipt agree. */
export function completedImageCleanup(
	ctx: AdmissionCtx,
	key: string,
	value: unknown,
	receiptContext = false,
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
export function assertTerminalCustody(
	ctx: AdmissionCtx,
	claim?: {
		turnId: string;
		requestHash: string;
		generation: number;
		submissionId: string;
	},
) {
	if (!claim) fail("missing original terminal ownership");
	const accountingRunId = accountingOwnerRunId(ctx, claim.turnId);
	for (const stem of ["think-accounting:", "pi-accounting:"]) {
		const value = ctx.storage.kv.get(stem + accountingRunId);
		if (value === undefined) continue;
		const journal = record(value);
		if (
			journal.runId !== accountingRunId ||
			journal.version !== 1 ||
			journal.fault !== null ||
			journal.receiptFault === true ||
			!Array.isArray(journal.attempts) ||
			journal.attempts.some((raw) => {
				const a = record(raw);
				const sealedInterruption =
					stem === "pi-accounting:" &&
					a.phase === "unknown" &&
					a.usage === null &&
					a.interruptedReceiptSealed === true &&
					a.effectsSealed === true;
				return (
					(a.phase !== "completed" && !sealedInterruption) ||
					a.acknowledged !== true ||
					(a.effectsStarted === true && a.effectsSealed !== true)
				);
			})
		)
			fail("original run accounting unsettled");
	}
	// Read only this run's dispatch calls and the pending ledger deliveries.
	// Listing the whole store ran several times per completed turn and cost
	// seconds of CPU on a long-lived tedi. Native KV permits one iterator;
	// consume each before nested receipt verification.
	const calls = Array.from(
		ctx.storage.kv.list({
			prefix: `facet-dispatch-call:${JSON.stringify([accountingRunId]).slice(0, -1)},`,
		}),
	);
	for (const [, value] of calls) {
		const r = record(value);
		if (
			r.runId === accountingRunId &&
			!["returned", "rejected"].includes(String(r.status))
		)
			fail("original claim external effect unsettled");
	}
	for (const prefix of ["ledger-outbox:", "ledger-delivery-blocked:"]) {
		for (const [, value] of Array.from(ctx.storage.kv.list({ prefix }))) {
			const r = record(value);
			const event = r.event === undefined ? r : record(r.event);
			if (event.runId === accountingRunId)
				fail("original claim ledger delivery unsettled");
		}
	}
	const cleanupKey = `workflow-image-cleanup:${accountingRunId}`;
	const cleanup = ctx.storage.kv.get(cleanupKey);
	if (cleanup !== undefined) completedImageCleanup(ctx, cleanupKey, cleanup);
	const accepted = readIdentity(ctx, claim.turnId),
		core = ctx.gate.claim(claim.turnId);
	if (
		accepted.requestHash !== claim.requestHash ||
		accepted.generation !== claim.generation ||
		!core ||
		core.requestHash !== claim.requestHash ||
		core.generation !== claim.generation
	)
		fail("terminal ownership conflict");
	if (hasAdmissionTable(ctx, "runtime_admission_receipts")) {
		const stored = findRuntimeAdmissionReceipt(ctx.db, claim.turnId);
		if (stored !== undefined) {
			const receipt = parse(stored);
			if (
				canonical(receipt.accepted) !== canonical(accepted) ||
				receipt.sourceId !== claim.submissionId
			)
				fail("terminal custody conflict");
			return;
		}
	}
	const acceptedInput = findRuntimeAdmissionIdentity(ctx.db, claim.turnId);
	const original = acceptedInput
		? parse(acceptedInput.input)
		: fail("missing accepted native input");
	if (
		original.durableSubmissionId !== claim.submissionId &&
		original.submissionId !== claim.submissionId
	)
		fail("native submission was not accepted under original claim");
	if (!tableNames(ctx).has("pi_submissions"))
		fail("missing native terminal source");
	const rows = ctx.storage.sql
		.exec<{ status: string; record: string }>(
			// Pi v2 indexes the plain request ID. An older store may still
			// hold its JSON string literal until the harness opens it.
			"SELECT status,record FROM pi_submissions WHERE request_id IN (?,?) AND json_extract(record, '$.requestId')=?",
			claim.submissionId,
			JSON.stringify(claim.submissionId),
			claim.submissionId,
		)
		.toArray();
	if (rows.length !== 1 || rows[0]!.status !== "done")
		fail("native terminal not verified");
	const r = parse(rows[0]!.record);
	if (r.requestId !== claim.submissionId || r.status !== "done")
		fail("native terminal identity changed");
	const result = ctx.storage.kv.get(
		`facet-submission-result:${claim.submissionId}`,
	);
	if (result === undefined) fail("missing owned facet result");
	const value = record(result),
		turn = record(value.result);
	if (
		typeof turn.turnCount !== "number" ||
		typeof turn.assistantText !== "string"
	)
		fail("malformed owned facet result");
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
