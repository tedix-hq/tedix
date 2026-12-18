import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	buildRunId,
	buildWorkflowInstanceId,
	sanitizeTurnKey,
} from "./ledger-turn-identity";
import type { RuntimeWorkflowHost } from "./runtime-workflow-host";

export const runtimeWorkflowFanout = {
	/** Dispatch independent work through its own durable workflow and budget slot. */

	async dispatchIndependentWorkItem(
		this: RuntimeWorkflowHost,
		item: {
			/** Caller-generated stable id — THE idempotency key; unique per item. */
			clientRequestId: string;
			userText: string;
			parentRunId: string;
			parentConversationId: string;
			/** Must be true to fan out; false/absent falls through to serial path. */
			independent?: boolean;
			/** Human-readable label for the assignment record (CLI panel). */
			objective?: string;
		},
	): Promise<{
		dispatched: boolean;
		childRunId?: string;
		sessionKey?: string;
	}> {
		// Coherent (non-independent) item → byte-identical serial fallback.
		if (!item.independent) {
			return { dispatched: false };
		}

		const tediId = this.identityValue(this.state.tediId);
		if (!tediId) return { dispatched: false };

		// childRunId is the idempotency key — same clientRequestId → same id, so a
		// retried dispatch dedups on the session/ledger tables.
		const childRunId = buildRunId(tediId, item.clientRequestId, "fanout");
		// Each item gets its own sessionKey so it writes its own session entry.
		// Collision-safe across distinct sessionKeys: session (session_key,
		// idempotency_key) is UNIQUE + INSERT OR IGNORE.
		const sessionKey = `fanout:${sanitizeTurnKey(item.clientRequestId)}`;
		const conversationId = buildTediConversationId({
			tediRef: this.state.slug || tediId,
			sessionKey,
		});

		// Budget check: over-budget → fail-soft (caller falls through to serial).
		const maxSlots = await this.getMaxConcurrentWorkItems();
		if (this.liveWorkItemSlots.size >= maxSlots) {
			console.warn(
				`[isolate.fanout] budget exceeded (${this.liveWorkItemSlots.size}/${maxSlots}), ` +
					`falling back to serial for clientRequestId=${item.clientRequestId}`,
			);
			return { dispatched: false };
		}

		// Cloudflare Workflow instance ids reject colons/punctuation — derive a
		// deterministic safe id (same input → same id keeps redelivery idempotent),
		// identical to the async-inject dispatch path.
		const workflowInstanceId = buildWorkflowInstanceId(item.clientRequestId);

		await this.acceptRuntimeTurn(childRunId, sessionKey, {
			kind: "fanout",
			item,
		});
		const userTs = Date.now();

		// HomePlanAssignment-shaped slot (matches HomePlanAssignmentSchema) so the
		// existing reconcile + child-tree + CLI live-panel read it with no new code.
		const assignmentRecord = {
			id: `${item.parentRunId}:fanout:${childRunId}`,
			ownerTediId: tediId,
			ownerSlug: this.state.slug ?? null,
			ownerLabel: item.objective ?? item.userText.slice(0, 80),
			routeKind: "agent" as const,
			objective: item.objective ?? item.userText.slice(0, 200),
			expectedEvidence: [] as string[],
			risk: "low" as const,
			confidence: 1,
			requiresApproval: false,
			status: "queued" as const,
			childRunId,
			workflowInstanceId,
			childConversationId: conversationId,
			dispatchedAt: new Date(userTs).toISOString(),
		};
		try {
			await this.ctx.storage.put(`fanoutslot:${childRunId}`, assignmentRecord);
			await this.recordWorkflowDispatch(workflowInstanceId, {
				runId: childRunId,
				sessionKey,
				userText: item.userText,
				userTs,
			});
		} catch (e) {
			console.warn("[isolate.fanout] storage write failed:", {
				error: errorMessage(e),
			});
			return { dispatched: false };
		}

		// Register the in-memory budget slot BEFORE dispatch so a concurrent fanout
		// call on the same single-threaded DO sees it immediately.
		this.liveWorkItemSlots.set(childRunId, workflowInstanceId);

		try {
			await this.dispatchAdmittedChatWorkflow(
				"CHAT_TURN_WORKFLOW",
				{
					agentName: this.name,
					sessionKey,
					userText: item.userText,
					userTs,
					conversationId,
					runId: childRunId,
					clientRequestId: item.clientRequestId,
				},
				// Same explicit binding the async-inject dispatch uses — the binding
				// can't be auto-detected from the class name in this dispatch context.
				{ id: workflowInstanceId, agentBinding: "TEDI_AGENT" },
			);
		} catch (e) {
			// Dispatch failed — clean up both storage records and the budget entry so
			// no half-registered slot leaks. Caller falls through to serial enqueue.
			this.liveWorkItemSlots.delete(childRunId);
			await this.clearWorkflowDispatch(workflowInstanceId);
			await this.ctx.storage.delete(`fanoutslot:${childRunId}`).catch(() => {});
			console.warn(
				"[isolate.fanout] workflow dispatch failed, falling back to serial",
				{ exception: exceptionTopology(e) },
			);
			return { dispatched: false };
		}

		return { dispatched: true, childRunId, sessionKey };
	},

	/** Release the terminal workflow from its fan-out budget slot. */

	async clearFanoutSlot(
		this: RuntimeWorkflowHost,
		workflowInstanceId: string,
	): Promise<void> {
		for (const [childRunId, wfId] of this.liveWorkItemSlots) {
			if (wfId === workflowInstanceId) {
				this.liveWorkItemSlots.delete(childRunId);
				await this.ctx.storage
					.delete(`fanoutslot:${childRunId}`)
					.catch(() => {});
				break;
			}
		}
	},
};
