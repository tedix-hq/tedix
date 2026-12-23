import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineSignal, type TaskId } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { nativeToolPolicyApproval } from "./native-tool-approval";
import type { ConversationFacet } from "./conversation-facet";

export interface ToolApproval {
	approvalId: string;
	runId: string;
	toolCallId: string;
	toolName: string;
	status: "pending" | "approved" | "rejected";
	expiresAt: number;
}

export const TOOL_APPROVAL_DECISION_KEY = "decision";
export const ToolApprovalDecided = defineSignal({
	name: "tedix.tool-approval-decided",
	version: 1,
	schema: obj({ approved: bool() }),
});

export const conversationApprovals = {
	publishApproval(
		this: ConversationFacet,
		frame: Record<string, unknown>,
	): void {
		for (const sink of this["approvalSinks"]) sink(frame);
	},

	async pendingToolApprovals(this: ConversationFacet): Promise<ToolApproval[]> {
		return withCoreStore(
			this["env"],
			async () => {
				const values = await this["ctx"].storage.list<ToolApproval>({
					prefix: "pi-tool-approval:",
				});
				return [...values.values()].filter(
					(approval) =>
						approval.runId === this.state.runId &&
						approval.status === "pending" &&
						approval.expiresAt > Date.now(),
				);
			},
			(promise) => this["ctx"].waitUntil(promise),
		);
	},

	/** Parent invokes only after authenticating the same conversation's approval response. */
	async resolveToolApproval(
		this: ConversationFacet,
		input: {
			approvalId: string;
			approved: boolean;
			userId: string;
		},
	): Promise<void> {
		return withCoreStore(
			this["env"],
			async () => {
				const key = `pi-tool-approval:${input.approvalId}`;
				const approval = await this["ctx"].storage.get<ToolApproval>(key);
				if (
					!approval ||
					approval.runId !== this.state.runId ||
					approval.status !== "pending" ||
					approval.expiresAt <= Date.now()
				)
					throw new Error("Tool approval is no longer pending for this run");
				const status = await nativeToolPolicyApproval(
					this["env"],
					this.state.aigMetadata,
					approval,
					{ userId: input.userId, approved: input.approved },
				);
				const decided =
					status === "pending"
						? "pending"
						: status === "approved"
							? "approved"
							: "rejected";
				await this["ctx"].storage.put(key, { ...approval, status: decided });
				if (decided !== "pending")
					await conversationApprovals.wakeApprovalWait.call(
						this,
						input.approvalId,
						decided === "approved",
					);
			},
			(promise) => this["ctx"].waitUntil(promise),
		);
	},

	/**
	 * Wakes the task parked on this approval, also when it has not slept yet or
	 * the facet was evicted since: a signal is kept until its sleep reads it.
	 * A decision that finds no task needs none, because a new task reads the
	 * stored decision before it sleeps.
	 */
	async wakeApprovalWait(
		this: ConversationFacet,
		approvalId: string,
		approved: boolean,
	): Promise<void> {
		const pi = await this.piHarness.pi();
		const storage = await this.piHarness.storage();
		for (const status of ["pending", "running", "sleeping"] as const) {
			let cursor;
			do {
				const page = await storage.scanTasks(
					{ kind: "tedix.tool-approval", status },
					50,
					cursor,
					BACKGROUND_CONTEXT,
				);
				for (const task of page.items)
					if (
						(task.input as { approvalId?: unknown } | null)?.approvalId ===
						approvalId
					) {
						await pi.signal(
							task.id as TaskId,
							ToolApprovalDecided,
							TOOL_APPROVAL_DECISION_KEY,
							{ approved },
							BACKGROUND_CONTEXT,
						);
						return;
					}
				cursor = page.next;
			} while (cursor);
		}
	},
};
