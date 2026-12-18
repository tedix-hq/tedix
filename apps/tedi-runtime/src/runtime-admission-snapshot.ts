import { createHash } from "node:crypto";
import {
	findRuntimeAdmissionIdentity,
	findRuntimeAdmissionReceipt,
} from "@tedix/db/queries/durable-sqlite/runtime-admission";
import { buildRunId } from "./ledger-turn-identity";
import {
	assertStoredAgentToolDisposition,
	assertStoredTelegramDisposition,
	canonical,
	fail,
	parse,
	record,
	text,
} from "./runtime-admission-codec";
import {
	assertTerminalCustody,
	completedImageCleanup,
	hasAdmissionTable,
	readIdentity,
	tableNames,
} from "./runtime-admission-custody";
import type { AdmissionCtx } from "./runtime-admission-types";

export function nativeSnapshot(ctx: AdmissionCtx): string {
	const names = tableNames(ctx),
		facts: unknown[] = [];
	if (!names.has("cf_agents_state")) fail("missing stored owner");
	const stateRow = ctx.storage.sql
		.exec<{ state: string }>(
			"SELECT state FROM cf_agents_state WHERE id='cf_state_row_id'",
		)
		.toArray()[0];
	if (!stateRow) fail("missing stored owner");
	const state = parse(stateRow.state);
	if (ctx.facetCustody) {
		const custody = ctx.facetCustody,
			metadata = record(state.aigMetadata);
		if (
			custody.objectId !== ctx.owner.objectId ||
			metadata.tediId !== ctx.owner.tediId ||
			metadata.orgId !== ctx.owner.orgId ||
			ctx.storage.kv.get("cf_agents_is_facet") !== true ||
			ctx.storage.kv.get("cf_agents_facet_name") !== custody.facetName ||
			canonical(ctx.storage.kv.get("cf_agents_parent_path")) !==
				canonical(custody.parentPath) ||
			!custody.identityName
		)
			fail("unverified facet custody");
		facts.push(["facetCustody", custody]);
	} else if (
		state.tediId !== ctx.owner.tediId ||
		state.orgId !== ctx.owner.orgId
	)
		fail("stored tenant owner mismatch");
	facts.push(["owner", ctx.owner]);
	for (const name of Array.from(names).sort()) {
		if (!/^[a-zA-Z0-9_]+$/.test(name)) fail("unknown storage table");
		if (name.endsWith("_tasks") || name.endsWith("_submissions")) {
			const rows = ctx.storage.sql
				.exec<Record<string, SqlStorageValue>>(`SELECT * FROM ${name}`)
				.toArray();
			for (const row of rows) {
				const status = row.status;
				if (typeof row.record !== "string") fail("unknown native schema");
				const r = parse(row.record),
					actual = name.endsWith("_tasks") ? record(r.state).status : r.status;
				if (
					actual !== status ||
					!(name.endsWith("_tasks")
						? status === "terminal"
						: ["done", "unanswered"].includes(String(status)))
				)
					fail("nonterminal or unknown native work");
			}
			facts.push([name, rows]);
		} else if (name === "cf_agent_tool_runs") {
			const rows = ctx.storage.sql
				.exec<Record<string, SqlStorageValue>>(`SELECT * FROM ${name}`)
				.toArray();
			for (const row of rows) assertStoredAgentToolDisposition(row);
			facts.push([name, rows]);
		} else if (name === "cf_agents_jobs") {
			if (
				ctx.storage.sql
					.exec(
						"SELECT id FROM cf_agents_jobs WHERE capability LIKE 'cf:facet-wake:%' LIMIT 1",
					)
					.toArray().length
			)
				fail("pending facet lifecycle wake");
		} else if (
			[
				"cf_agents_fibers",
				"cf_agents_runs",
				"cf_agents_task_runs",
				"cf_agents_workflows",
				"cf_agents_facet_runs",
			].includes(name)
		) {
			const rows = ctx.storage.sql
				.exec<Record<string, SqlStorageValue>>(`SELECT * FROM ${name}`)
				.toArray();
			for (const row of rows) {
				// Pinned Agents lifecycle labels are domain-specific. This only
				// qualifies stored lifecycle facts; effect receipts remain fenced below.
				const terminal =
					name === "cf_agents_runs"
						? typeof row.completed_at === "number" &&
							Number.isSafeInteger(row.completed_at) &&
							row.completed_at > 0
						: name === "cf_agents_workflows"
							? ["complete", "errored", "terminated"].includes(
									String(row.status),
								)
							: name === "cf_agents_fibers"
								? ["completed", "aborted", "error"].includes(String(row.status))
								: name === "cf_agents_task_runs"
									? row.status === undefined
										? ["completed", "failed", "cancelled"].includes(
												String(row.state),
											)
										: ["completed", "error", "aborted", "skipped"].includes(
												String(row.status),
											)
									: false;
				if (!terminal) fail("nonterminal or unknown SDK work");
			}
			facts.push([name, rows]);
		}
	}
	const pairs = Array.from(ctx.storage.kv.list()).sort(([a], [b]) =>
		a.localeCompare(b),
	);
	for (const [key, value] of pairs) {
		if (
			["facet-pending-submission", "pi-facet-pending-submission"].includes(key)
		)
			fail("pending native turn");
		if (
			key.startsWith("think-accounting:") ||
			key.startsWith("pi-accounting:")
		) {
			const r = record(value),
				stem = key.startsWith("think") ? "think-accounting:" : "pi-accounting:";
			if (
				r.version !== 1 ||
				r.runId !== key.slice(stem.length) ||
				r.fault !== null ||
				r.receiptFault === true ||
				!Array.isArray(r.attempts)
			)
				fail("unknown accounting evidence");
			for (const raw of r.attempts) {
				const a = record(raw);
				if (
					a.phase !== "completed" ||
					a.acknowledged !== true ||
					(a.effectsStarted === true && a.effectsSealed !== true)
				)
					fail("unsettled provider or effect receipt");
			}
			facts.push([key, value]);
		} else if (key.startsWith("facet-dispatch-call:")) {
			const r = record(value);
			const identity = JSON.parse(
				key.slice("facet-dispatch-call:".length),
			) as unknown;
			if (
				canonical(identity) !== canonical([r.runId, r.toolCallId]) ||
				!["returned", "rejected"].includes(String(r.status)) ||
				typeof r.inputHash !== "string" ||
				(r.status === "returned" && typeof r.finishReason !== "string")
			)
				fail("unknown external effect receipt");
			facts.push([key, value]);
		} else if (
			key.startsWith("computer-effect:") ||
			(key.startsWith("computer-environment:") && key.includes(":execution:"))
		) {
			// These are persisted BEFORE native dispatch and contain no terminal
			// receipt or original run identity. Lease presence cannot prove ACK.
			fail("unknown external effect receipt");
		} else if (key.startsWith("tedix:pi:telegram:reply:")) {
			assertStoredTelegramDisposition(key, value);
			const r = record(value),
				operation = record(r.operation);
			if (r.claim !== null) {
				const claim = record(r.claim),
					runId = buildRunId(
						text(ctx.owner.tediId),
						text(operation.operationId),
						"chat",
					);
				const accepted = readIdentity(ctx, runId),
					core = ctx.gate.claim(runId);
				const row = findRuntimeAdmissionIdentity(ctx.db, runId);
				const { requestHash, ...fields } = accepted;
				if (
					!core ||
					core.requestHash !== accepted.requestHash ||
					core.generation !== accepted.generation ||
					claim.generation !== accepted.generation ||
					accepted.principalId !== ctx.owner.tediId ||
					accepted.sessionKey !== operation.sessionKey ||
					!row ||
					row.input !== canonical(operation) ||
					createHash("sha256").update(row.input).digest("hex") !==
						accepted.inputHash ||
					createHash("sha256").update(canonical(fields)).digest("hex") !==
						requestHash ||
					!hasAdmissionTable(ctx, "runtime_admission_receipts")
				)
					fail("unknown external effect receipt");
				const terminalRow = findRuntimeAdmissionReceipt(ctx.db, runId);
				const terminal =
					terminalRow !== undefined
						? parse(terminalRow)
						: fail("unknown external effect receipt");
				const completion = record(terminal.receipt),
					settlement = record(
						ctx.storage.kv.get(`runtime-admission-settlement:${runId}`),
					);
				const ackHash = createHash("sha256")
					.update(
						JSON.stringify({
							operationId: operation.operationId,
							messageIds: r.messageIds,
							nextChunk: r.nextChunk,
						}),
					)
					.digest("hex");
				if (
					canonical(terminal.accepted) !== canonical(accepted) ||
					terminal.sourceId !== operation.operationId ||
					completion.terminal !== "completed" ||
					completion.receiptHash !== ackHash ||
					settlement.sessionKey !== accepted.sessionKey ||
					!Object.hasOwn(settlement, "assistant")
				)
					fail("unknown external effect receipt");
				assertTerminalCustody(ctx, {
					turnId: runId,
					requestHash: accepted.requestHash,
					generation: accepted.generation,
					submissionId: text(terminal.sourceId),
				});
				facts.push(
					["telegram-terminal", terminal],
					[
						"telegram-settlement",
						ctx.storage.kv.get(`runtime-admission-settlement:${runId}`),
					],
				);
			}
			// A null claim is explicitly pre-admission history. Its known physical
			// owner, immutable input and actual send IDs prove delivery only; no
			// accepted runtime claim is invented by this baseline verifier.
			facts.push([key, value]);
		} else if (
			key.startsWith("computer-continuation:") ||
			key.startsWith("computer-continuation-segment:") ||
			key.startsWith("computer-exec-wake:")
		) {
			// Cached segments precede canonical commit, and terminal process reads
			// precede owning-model collection. Neither is a terminal delivery ACK.
			let runId: string;
			if (key.startsWith("computer-continuation:")) {
				runId = key.slice("computer-continuation:".length);
				const r = record(value),
					identity = JSON.parse(String(r.identity));
				if (
					!Array.isArray(identity) ||
					identity[0] !== runId ||
					typeof identity[1] !== "string" ||
					typeof identity[2] !== "string" ||
					!Number.isSafeInteger(r.activeSegment)
				)
					fail("unknown external effect receipt");
			} else if (key.startsWith("computer-continuation-segment:")) {
				const identity = JSON.parse(
					key.slice("computer-continuation-segment:".length),
				);
				if (
					!Array.isArray(identity) ||
					typeof identity[0] !== "string" ||
					!Number.isSafeInteger(identity[1])
				)
					fail("unknown external effect receipt");
				runId = identity[0];
			} else {
				const r = record(value),
					env = record(r.environment),
					receipt = record(r.terminalReceipt);
				if (
					key !== `computer-exec-wake:${r.executionId}` ||
					typeof r.launchedByRunId !== "string" ||
					r.collectedByRunId !== r.launchedByRunId ||
					typeof r.workItemId !== "string" ||
					typeof env.leaseId !== "string" ||
					receipt.terminal !== true ||
					receipt.found === false ||
					receipt.ok === false
				)
					fail("unknown external effect receipt");
				runId = r.launchedByRunId;
			}
			if (!hasAdmissionTable(ctx, "runtime_admission_receipts"))
				fail("unknown external effect receipt");
			const terminal = findRuntimeAdmissionReceipt(ctx.db, runId);
			if (terminal === undefined) fail("unknown external effect receipt");
			const receipt = parse(terminal),
				accepted = readIdentity(ctx, runId);
			const inputRow = findRuntimeAdmissionIdentity(ctx.db, runId);
			const { requestHash, ...fields } = accepted;
			if (
				!inputRow ||
				createHash("sha256").update(inputRow.input).digest("hex") !==
					accepted.inputHash ||
				createHash("sha256").update(canonical(fields)).digest("hex") !==
					requestHash
			)
				fail("unknown external effect receipt");
			const original = parse(inputRow.input),
				run = record(ctx.storage.kv.get(`computer-continuation:${runId}`));
			const identity = JSON.parse(String(run.identity));
			if (
				!Array.isArray(identity) ||
				identity[0] !== runId ||
				identity[1] !== original.workItemId ||
				identity[2] !== original.homeRunId ||
				identity[3] !== accepted.sessionKey ||
				!Number.isSafeInteger(run.activeSegment) ||
				Number(run.activeSegment) < 0
			)
				fail("unknown external effect receipt");
			const current = record(
				ctx.storage.kv.get(
					`computer-continuation-segment:${JSON.stringify([runId, run.activeSegment])}`,
				),
			);
			if (
				typeof current.text !== "string" ||
				typeof current.stopReason !== "string" ||
				!Array.isArray(current.toolCalls) ||
				current.failureReason !== undefined ||
				(current.pendingComputerExecutions !== undefined &&
					(!Array.isArray(current.pendingComputerExecutions) ||
						current.pendingComputerExecutions.length))
			)
				fail("unknown external effect receipt");
			if (
				canonical(receipt.accepted) !== canonical(accepted) ||
				typeof receipt.sourceId !== "string" ||
				!Object.hasOwn(receipt, "receipt")
			)
				fail("unknown external effect receipt");
			assertTerminalCustody(ctx, {
				turnId: runId,
				requestHash: accepted.requestHash,
				generation: accepted.generation,
				submissionId: receipt.sourceId,
			});
			facts.push([key, value], ["computer-terminal", receipt]);
		} else if (key.startsWith("workflow-image-cleanup:"))
			facts.push(completedImageCleanup(ctx, key, value));
		else if (key.startsWith("computer-acquisition:")) {
			const r = record(value);
			if (r.ownerRunId !== null && typeof r.ownerRunId !== "string")
				fail("unknown acquisition owner");
			if (typeof r.ownerRunId === "string") {
				if (
					r.callId !== key.slice("computer-acquisition:".length) ||
					r.confirmed === undefined ||
					typeof record(r.confirmed).leaseId !== "string"
				)
					fail("unsettled owned computer acquisition");
				facts.push([key, value]);
			}
		} else if (
			key.startsWith("ledger-outbox:") ||
			key.startsWith("ledger-delivery-blocked:")
		)
			fail("unsettled ledger delivery");
		else if (key.startsWith("wfctx:")) fail("unresolved workflow dispatch");
		else if (
			key.startsWith("__cf_messenger_recovery:") ||
			key.startsWith("cf:chat-recovery:incident:")
		) {
			const r = record(value),
				status = key.startsWith("__cf") ? r.stage : r.status;
			if (
				!(key.startsWith("__cf")
					? status === "completed"
					: ["completed", "skipped", "exhausted", "failed"].includes(
							String(status),
						))
			)
				fail("unknown recovery effect");
			facts.push([key, value]);
		}
	}
	return canonical(facts);
}
