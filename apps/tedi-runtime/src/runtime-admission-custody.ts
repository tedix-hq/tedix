import {
	findRuntimeAdmissionIdentity,
	findRuntimeAdmissionReceipt,
	listRuntimeAdmissionIdentityInput,
	listRuntimeAdmissionReceipt,
} from "@tedix/db/queries/durable-sqlite/runtime-admission";
import {
	canonical,
	fail,
	parse,
	record,
	text,
} from "./runtime-admission-codec";
import {
	hasAdmissionTable,
	readIdentity,
	verifyCompletedImageCleanup,
	type ReceiptClaim,
} from "./runtime-admission-receipts";
import type { AdmissionCtx } from "./runtime-admission-types";

export { hasAdmissionTable, readIdentity } from "./runtime-admission-receipts";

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
	claim?: ReceiptClaim,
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
export function completedImageCleanup(
	ctx: AdmissionCtx,
	key: string,
	value: unknown,
	receiptContext = false,
): unknown {
	return verifyCompletedImageCleanup(
		ctx,
		key,
		value,
		receiptContext,
		receiptSnapshot,
	);
}
export function assertTerminalCustody(ctx: AdmissionCtx, claim?: ReceiptClaim) {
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
