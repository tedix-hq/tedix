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
				await this["ctx"].storage.put(key, {
					...approval,
					status:
						status === "pending"
							? "pending"
							: status === "approved"
								? "approved"
								: "rejected",
				});
			},
			(promise) => this["ctx"].waitUntil(promise),
		);
	},
};
