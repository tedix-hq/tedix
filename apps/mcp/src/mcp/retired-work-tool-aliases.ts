export const RETIRED_WORK_TOOL_ALIASES = {
	// The Work board used these `_item_` names until it adopted the tedi
	// aggregate's names (Work 6181b0a0 for evidence, c23be947 for Attempts).
	submit_work_item_evidence: {
		current: "submit_work_evidence",
		endpoint: "workItems/submitEvidence",
	},
	list_work_item_evidence: {
		current: "list_work_evidence",
		endpoint: "workItems/listEvidence",
	},
	start_work_item_attempt: {
		current: "start_work_attempt",
		endpoint: "workItems/startAttempt",
	},
	heartbeat_work_item_attempt: {
		current: "heartbeat_work_attempt",
		endpoint: "workItems/heartbeatAttempt",
	},
	settle_work_item_attempt: {
		current: "settle_work_attempt",
		endpoint: "workItems/settleAttempt",
	},
	// The Work board kept the generated plural name after the CLI moved to
	// wait_work_item (Work 56c5606c); older CLIs and lane prompts call it.
	wait_work_items: {
		current: "wait_work_item",
		endpoint: "workItems/wait",
	},
	// The Work board kept the generated name after dispatchers moved to
	// list_work_queue_readiness (Work e67d345a).
	list_readiness_projection: {
		current: "list_work_queue_readiness",
		endpoint: "workItems/listReadinessProjection",
	},
	// Stored skill workflows call the work app's pre-851d492a1d comment name
	// (github-workflow-runs-report failed on it, Work 3e95d5e9).
	add_comment: {
		current: "add_work_item_comment",
		endpoint: "workItems/addComment",
	},
} as const;
