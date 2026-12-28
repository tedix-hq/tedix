import { homeDelegationCompletionEventId } from "../kernel/run-store-delegation-events";
import { AUTHZ, withToolFiguresWithheld } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	findKernelRuntimeRunByChild,
	getKernelRuntimeRun,
	getKernelRuntimeRunStatus,
	readCurrentRunEventPage,
} from "@tedix/db/queries/kernel-run-reads";
import {
	countTediRuntimeEvents,
	listTediRuntimeEvents,
} from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import {
	errorMessage,
	resolveOrganizationId,
	shouldFailSoftHomeRunSetRead,
} from "../kernel/runtime-shared";
import {
	kernelRunStatusToSubmissionOutcome,
	settleKernelSubmission,
} from "../../../kernel/runtime-submission-bridge";
import { readOptionalHomePlanFromRun } from "../kernel/home-plan";
import { authed } from "./policy-normalization";
import {
	RUN_EVENT_RECEIPT_KINDS,
	RUN_EVENT_RECEIPT_ROWS,
	RUN_EVENT_STREAM_PAGE,
	longPollDelayMs,
	RunEventStreamRow,
	buildRunEventStreamPage,
	buildSelectedRunEventStreamPage,
	childStreamRow,
	kernelStreamRow,
	resolveDelegatedChildRunRef,
} from "./run-event-stream";

const HOME_RUN_NOT_FOUND =
	"Home run not found in this organization. Call home.read_home_run_set with the conversationId and use an id from runSet.runs.";

export const readRunEventsRoute = authed.readRunEvents
	.use(AUTHZ.tedisRead)
	.use(withToolFiguresWithheld)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		// Authorize per-conversation BEFORE returning events (mirror readRun):
		// org scope alone would expose the event stream of runs in restricted
		// Home conversations to any org caller with the read scope.
		let runRow: KernelRuntimeRun | undefined;
		let childRunId = input.childRunId;
		try {
			runRow = await getKernelRuntimeRun(context.db, {
				id: input.runId,
				organizationId,
			});
			// Delegated child run ids lead with the tedi id; a caller holding only
			// the child id reads it through the parent Home run that owns it.
			const delegatedTediId =
				input.delegatedTediId ?? input.runId.split(":", 1)[0];
			if (
				!runRow &&
				!childRunId &&
				delegatedTediId &&
				delegatedTediId !== input.runId
			) {
				runRow = await findKernelRuntimeRunByChild(context.db, {
					organizationId,
					delegatedTediId,
					childRunId: input.runId,
				});
				if (runRow) childRunId = input.runId;
			}
		} catch (error) {
			if (shouldFailSoftHomeRunSetRead(error)) {
				console.warn("[kernelRuntime] run events read failed", {
					organizationId,
					homeRunId: input.runId,
					error: errorMessage(error),
				});
				throw createError(ErrorCodes.NOT_FOUND, HOME_RUN_NOT_FOUND);
			}
			throw error;
		}
		if (!runRow) {
			throw createError(ErrorCodes.NOT_FOUND, HOME_RUN_NOT_FOUND);
		}
		const homeRunId = runRow.id;
		await ensureHomeConversationAccess(context, {
			conversationId: runRow.conversationId,
			organizationId,
			required: "read",
		});
		// A delegated child selector must resolve from the authorized parent row;
		// otherwise an org-scoped caller could substitute an unrelated child run.
		// Once authorized, read the child's canonical tedi_runtime_events ledger —
		// kernel_runtime_events only contains parent projections and cannot provide
		// answer/tool/approval/terminal parity with the live Agent stream.
		const childRef = childRunId
			? resolveDelegatedChildRunRef(runRow, {
					childRunId,
					delegatedTediId: input.delegatedTediId,
				})
			: null;
		if (childRunId && !childRef) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Delegated child run not found for Home run. Call home.read_home_run with the parent runId and use its childRunId and delegatedTediId.",
			);
		}
		const waitMs = Math.min(Math.max(input.waitMs ?? 0, 0), 30_000);
		// One offset page. A caller whose transport caps the response body pages in
		// smaller slices; the server page size stays the ceiling and the default.
		const pageLimit = Math.min(
			Math.max(input.limit ?? RUN_EVENT_STREAM_PAGE, 1),
			RUN_EVENT_STREAM_PAGE,
		);
		const deadline = Date.now() + waitMs;
		let polls = 0;
		// `rowStatus` freshness must match the poll cadence below: the row can
		// transition to a real terminal status WHILE this loop is waiting. Re-read
		// it on every iteration. The active offset path selects only one bounded
		// event page plus a bounded receipt set; it never re-fetches full history.
		let currentRowStatus = runRow.status;
		let settlementRepairAttempted = false;
		// Access is fixed for this request, whose wait is capped at 30 seconds.
		while (true) {
			let rows: RunEventStreamRow[] = [];
			let receiptRows: RunEventStreamRow[] = [];
			let tailStart: number | null = null;
			let statusRead = false;
			try {
				if (childRef) {
					if (input.tail) {
						const tailLimit = Math.min(input.tail, RUN_EVENT_STREAM_PAGE);
						const [descendingRows, childReceiptRows, total] = await Promise.all(
							[
								listTediRuntimeEvents(context.db, {
									organizationId,
									tediId: childRef.delegatedTediId,
									runId: childRef.childRunId,
									order: "desc",
									limit: tailLimit,
								}),
								listTediRuntimeEvents(context.db, {
									organizationId,
									tediId: childRef.delegatedTediId,
									runId: childRef.childRunId,
									kinds: RUN_EVENT_RECEIPT_KINDS,
									order: "desc",
									limit: RUN_EVENT_RECEIPT_ROWS,
								}),
								countTediRuntimeEvents(context.db, {
									organizationId,
									tediId: childRef.delegatedTediId,
									runId: childRef.childRunId,
								}),
							],
						);
						rows = descendingRows.reverse().map(childStreamRow);
						receiptRows = childReceiptRows.map(childStreamRow);
						tailStart = Math.max(0, total - rows.length);
					} else {
						const start = input.offset ?? 0;
						const [childRows, childReceiptRows] = await Promise.all([
							listTediRuntimeEvents(context.db, {
								organizationId,
								tediId: childRef.delegatedTediId,
								runId: childRef.childRunId,
								order: "asc",
								limit: pageLimit,
								offset: start,
							}),
							listTediRuntimeEvents(context.db, {
								organizationId,
								tediId: childRef.delegatedTediId,
								runId: childRef.childRunId,
								kinds: RUN_EVENT_RECEIPT_KINDS,
								order: "desc",
								limit: RUN_EVENT_RECEIPT_ROWS,
							}),
						]);
						rows = childRows.map(childStreamRow);
						receiptRows = childReceiptRows.map(childStreamRow);
					}
				} else if (input.tail) {
					// `tail` is a one-shot inspection operation, not the active SSE
					// cursor. Preserve its exact total-relative offset semantics.
					rows = (
						await listKernelRuntimeEvents(context.db, {
							organizationId,
							runId: homeRunId,
							order: "asc",
						})
					).map(kernelStreamRow);
				} else {
					const start = input.offset ?? 0;
					const current = await readCurrentRunEventPage(context.db, runRow, {
						offset: start,
						limit: pageLimit,
						receiptKinds: RUN_EVENT_RECEIPT_KINDS,
						receiptLimit: RUN_EVENT_RECEIPT_ROWS,
					});
					if (current) {
						rows = current.rows.map(kernelStreamRow);
						receiptRows = current.receipts.map(kernelStreamRow);
						statusRead = true;
						currentRowStatus = current.status ?? currentRowStatus;
					} else {
						const [parentRows, parentReceiptRows] = await Promise.all([
							listKernelRuntimeEvents(context.db, {
								organizationId,
								runId: homeRunId,
								order: "asc",
								limit: pageLimit,
								offset: start,
							}),
							listKernelRuntimeEvents(context.db, {
								organizationId,
								runId: homeRunId,
								kinds: RUN_EVENT_RECEIPT_KINDS,
								order: "desc",
								limit: RUN_EVENT_RECEIPT_ROWS,
							}),
						]);
						rows = parentRows.map(kernelStreamRow);
						receiptRows = parentReceiptRows.map(kernelStreamRow);
					}
				}
				if (!childRef && !statusRead) {
					const freshStatus = await getKernelRuntimeRunStatus(context.db, {
						id: homeRunId,
						organizationId,
					});
					if (freshStatus) currentRowStatus = freshStatus;
				}
			} catch (error) {
				if (shouldFailSoftHomeRunSetRead(error)) {
					console.warn("[kernelRuntime] run events read failed", {
						organizationId,
						homeRunId,
						error: errorMessage(error),
					});
					return {
						events: [],
						stream: {
							streamId: childRunId
								? `home:${homeRunId}:child:${childRunId}`
								: `home:${homeRunId}`,
							offset: input.offset ?? 0,
							nextOffset: input.offset ?? 0,
							closed: false,
						},
					};
				}
				throw error;
			}
			const page = input.tail
				? childRef
					? buildSelectedRunEventStreamPage(rows, receiptRows, {
							runId: homeRunId,
							start: tailStart ?? 0,
							childRunId: childRef.childRunId,
						})
					: buildRunEventStreamPage(rows, {
							runId: homeRunId,
							tail: input.tail,
							rowStatus: currentRowStatus,
						})
				: buildSelectedRunEventStreamPage(rows, receiptRows, {
						runId: homeRunId,
						start: input.offset ?? 0,
						childRunId: childRef?.childRunId,
						rowStatus: childRef ? undefined : currentRowStatus,
					});
			const submissionOutcome =
				kernelRunStatusToSubmissionOutcome(currentRowStatus);
			if (
				!input.tail &&
				!childRef &&
				!settlementRepairAttempted &&
				page.stream.submissionId &&
				!page.stream.closed &&
				submissionOutcome
			) {
				// A terminal parent with an admitted-but-unsettled receipt is a
				// specific fail-soft gap, not steady-state history. Repair it once,
				// then re-read the same bounded page so this response can carry the
				// deterministic submission.settled fence and close immediately.
				settlementRepairAttempted = true;
				// A direct delegation turns terminal before its reply is written,
				// and the reply is dated at the child's finish. Closing now would
				// end this stream before the reply lands, so leave settlement to
				// the reconciler that writes it.
				const replyPending =
					runRow.delegatedTediId &&
					runRow.childRunId &&
					!readOptionalHomePlanFromRun(runRow) &&
					(
						await listKernelRuntimeEvents(context.db, {
							id: homeDelegationCompletionEventId(runRow),
							organizationId,
							limit: 1,
						})
					).length === 0;
				if (!replyPending) {
					await settleKernelSubmission(context.db, {
						runId: homeRunId,
						organizationId,
						conversationId: runRow.conversationId,
						outcome: submissionOutcome,
					});
					continue;
				}
			}
			if (
				input.tail ||
				waitMs === 0 ||
				page.events.length > 0 ||
				page.stream.closed ||
				Date.now() >= deadline
			) {
				return page;
			}
			await new Promise((resolve) =>
				setTimeout(resolve, longPollDelayMs(polls++, deadline - Date.now())),
			);
		}
	});
