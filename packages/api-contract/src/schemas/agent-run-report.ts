/**
 * What the API tells the conversation an agent run was started from: that
 * the run ended, or that it asks the person a question. Keyed by the
 * conversation and the turn recorded when the run was started.
 */
export type AgentRunReport =
	| {
			kind: "ended";
			conversationId: string;
			/** The turn that started the run; its person and tedi report it. */
			sourceTurnId: string | null;
			workItemId: string;
			attemptId: string;
			title: string;
			outcome: "succeeded" | "landed_unverified" | "failed" | "cancelled";
			/** The runner's result, or why the run failed. */
			result: string;
			/** Commits the run landed, newest last. */
			commits: string[];
			/** What the agent said it could not confirm. */
			unverified: string | null;
	  }
	| {
			kind: "question";
			conversationId: string;
			workItemId: string;
			attemptId: string;
			seq: number;
			title: string;
			executor: string;
	  };
