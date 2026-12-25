import type {
	McpCapabilityScopeName,
	ToolAccessLevel,
} from "./mcp-capability-scopes";

/** Work, runner, machine, messaging and tenant Work configuration tools. */

export const WORK_EXACT_TOOL_RULES: Record<string, McpCapabilityScopeName> = {
	configure_repository_observer: "mcp:work",
	observe_repository_event: "mcp:work",
	report_repository_observation: "mcp:work",
	dispatch_repository_repair: "mcp:work",
	list_repository_observations: "mcp:work",
	list_work_item_cli_rows: "mcp:work",
	// Machines and their read-only tool calls.
	list_machines: "mcp:work",
	request_machine_tool: "mcp:work",
	read_machine_tool_call: "mcp:work",
	read_machine_call_receipts: "mcp:work",
	claim_machine_tool_calls: "mcp:work",
	restore_machine_state: "mcp:work",
	list_machine_grants: "mcp:work",
	grant_machine_tool: "mcp:work",
	revoke_machine_grant: "mcp:work",
	list_machine_devices: "mcp:work",
	link_machine_device: "mcp:work",
	revoke_machine_device: "mcp:work",
	// The owner's or admin's audit read of calls with their input sits with
	// the change ledger read it is checked against.
	list_machine_tool_calls: "mcp:observe",
	export_machine_state: "mcp:observe",
	get_work_item_checkpoint: "mcp:work",
	get_work_item_verification_outcomes: "mcp:work",
	list_work_attempt_cli_rows: "mcp:work",
	list_work_evidence_cli_rows: "mcp:work",
	list_work_event_cli_rows: "mcp:work",
	list_work_interaction_cli_rows: "mcp:messaging",
	// Answer delivery to the asking session: the caller's own answers only.
	list_undelivered_work_interaction_responses: "mcp:messaging",
	ack_work_interaction_delivery: "mcp:messaging",
	record_reply_draft_delivery: "mcp:messaging",

	// The canonical approval inbox uses a plural name outside WORK_TOOL_RE.
	list_work_approvals: "mcp:work",
	list_runner_throughput: "mcp:work",
	get_supervisor_activity: "mcp:work",
	report_runner_throughput: "mcp:work",
	// The local agent session board names its own resource, outside WORK_TOOL_RE.
	report_work_agent_session_status: "mcp:work",
	reconcile_runner_usage: "mcp:work",
	list_work_agent_sessions: "mcp:work",
	read_work_attention: "mcp:work",
	record_agent_session_events: "mcp:work",
	list_agent_session_events: "mcp:work",
	list_agent_session_activity: "mcp:work",
	list_agent_session_requests: "mcp:work",
	file_agent_session_request: "mcp:work",
	classify_agent_session_requests: "mcp:work",
	update_agent_session_request: "mcp:work",
	list_work_project_contributors: "mcp:work",
	// Factory output (runs, Outputs, closed Work) is a Work read.
	get_factory_scoreboard: "mcp:work",
	inspect_factory_health: "mcp:work",
	// Builds a project, objective, health Work Item and lane skill; the API
	// keeps the skills write guard and the lifecycle gate.
	create_factory: "mcp:work",
	pause_factory: "mcp:work",
	resume_factory: "mcp:work",
	archive_factory: "mcp:work",
	reopen_epic: "mcp:work",
	get_work_items: "mcp:work",
	move_epic: "mcp:work",
	run_tedi_turn: "mcp:messaging",
	// Agent-turn urgency triage reads and configures operator messaging.
	triage_agent_turn: "mcp:messaging",
	choose_work_tool: "mcp:messaging",
	label_agent_reply: "mcp:messaging",
	get_agent_turn_triage_policy: "mcp:messaging",
	update_agent_turn_triage_policy: "mcp:messaging",
	// Reply drafting proposes answers to the operator's own questions.
	request_agent_reply_draft: "mcp:messaging",
	propose_agent_reply_draft: "mcp:messaging",
	// Re-judges the caller's own open questions; expires updates, never answers.
	retriage_agent_turn_questions: "mcp:messaging",
	get_agent_reply_draft_acceptance: "mcp:messaging",
	// The tedis that draft those replies, ranked by replies that stood.
	get_agent_reply_draft_leaderboard: "mcp:messaging",
	// Captured turns, drafts and lesson deliveries: is capture still working?
	get_decision_capture_health: "mcp:messaging",
	// Approved team lessons a local agent session reads before each prompt.
	get_agent_session_lessons: "mcp:messaging",
	read_turn_context: "mcp:messaging",
	read_work_boundary: "mcp:work",
	get_decision_learning: "mcp:tedis",
	record_card_context: "mcp:tedis",
	record_card_context_view: "mcp:tedis",
	get_decision_calibration: "mcp:tedis",
	get_decision_instrumentation: "mcp:tedis",
	record_decision_exposure: "mcp:tedis",
	configure_decision_learning: "mcp:settings",
	correct_decision_learning: "mcp:tedis",
	update_lesson_triggers: "mcp:memory",
	backfill_lesson_triggers: "mcp:memory",
	record_lesson_incident: "mcp:work",
	// The same lessons as one notebook, newest first, with their sources.
	record_session_feedback: "mcp:messaging",
	list_agent_session_lessons: "mcp:messaging",
	// Whether those lessons reduce repeated corrections (delivered vs holdout).
	get_lesson_effectiveness: "mcp:messaging",
	// Learns those lessons from recent decisions now instead of nightly.
	mine_agent_session_lessons: "mcp:messaging",
	// The caller's own past local session decisions, imported as learning events.
	import_agent_session_decisions: "mcp:messaging",
	// A budget rejection may ask a human to change policy; the request itself
	// never authorizes spend. The separate budget-policy mutation stays admin.
	request_budget_override: "mcp:messaging",
	list_mcp_payments_events: "mcp:observe",
	set_budget_policy: "mcp:settings",
	// First-party tedi mailbox send is exposed through the aggregate tedi
	// namespace. Keep this exact so an unrelated provider's email_* tool does
	// not inherit the tedi messaging capability by name alone.
	email_send: "mcp:messaging",
	send_tedi_email: "mcp:messaging",
	// First-party tedi mailbox reads, exposed through the aggregate tedi
	// namespace beside email_send. Exact names only: an unrelated provider's
	// email tool must not inherit the tedi messaging capability by prefix.
	list_tedi_email_threads: "mcp:messaging",
	read_tedi_email_thread: "mcp:messaging",
	search_tedi_email: "mcp:messaging",
	get_tedi_email_attachment: "mcp:messaging",
	get_tedi_email_message_source: "mcp:messaging",
	// Tenant Work configuration is not platform administration. API role and
	// organization checks remain authoritative after the MCP scope gate.
	put_work_resource_pool: "mcp:settings",
	list_work_resource_pools: "mcp:settings",
	put_work_budget_envelope: "mcp:settings",
	list_work_budget_envelopes: "mcp:settings",
	get_work_admission_specification: "mcp:work",
	read_work_attempt_resource: "mcp:work",
	replace_work_admission_specification: "mcp:work",
	grant_work_lane_attempt: "mcp:work",
	// Runner enrollment uses Work write. The gateway still requires its
	// enrollment approval and the API checks the caller's governance authority.
	create_external_agent_principal: "mcp:work",
	rename_external_agent_principal: "mcp:work",
	set_external_agent_work_management: "mcp:work",
	set_runner_policy: "mcp:work",
	// Agents checking the Connected agents controls; the API accepts only a
	// verified agent session and only principals marked as verification fixtures.
	list_external_agent_verification_fixtures: "mcp:work",
	set_external_agent_verification_fixture_status: "mcp:work",
	// A plugin host starting its owner's own Agent-Session is Work lifecycle.
	// The edge resolver (packages/mcp-shared tool-scopes) grants mcp:work.write only to
	// the canonical openOwnerHostSession RPC binding; the bare name elsewhere
	// stays mcp:settings so another transport cannot borrow Work authority.
	start_external_agent_session_for_host: "mcp:work",
};

export const WORK_PREFIX_RULES: Array<{
	prefix: string;
	scope: McpCapabilityScopeName;
}> = [
	// Messaging
	{ prefix: "message_", scope: "mcp:messaging" },
	{ prefix: "messages_", scope: "mcp:messaging" },
	{ prefix: "conversation_", scope: "mcp:messaging" },
	{ prefix: "conversations_", scope: "mcp:messaging" },
	{ prefix: "notify_", scope: "mcp:messaging" },
	{ prefix: "approval_", scope: "mcp:messaging" },
];

export const WORK_ACCESS_LEVEL_OVERRIDES: Record<string, ToolAccessLevel> = {
	configure_repository_observer: "admin",
	observe_repository_event: "write",
	report_repository_observation: "write",
	dispatch_repository_repair: "write",
	list_repository_observations: "read",
	request_budget_override: "write",
	set_budget_policy: "admin",
	// "triage"/"label" match neither verb regex; both are stateless model
	// reads that store nothing, so they sit at messaging.read.
	triage_agent_turn: "read",
	choose_work_tool: "read",
	label_agent_reply: "read",
	// "request"/"propose" match no verb regex. Both write (queue a drafting
	// turn / append a draft) but never answer for the user.
	request_agent_reply_draft: "write",
	propose_agent_reply_draft: "write",
	retriage_agent_turn_questions: "write",
	// "ack" matches no verb regex; it records delivery of the caller's answers.
	ack_work_interaction_delivery: "write",
	// "record" matches no verb regex; it answers in the drafting tedi's name.
	record_reply_draft_delivery: "write",
	// Requesting admission does not grant it; the designated approver decides.
	propose_work_approval: "write",
	// `status` would otherwise classify this upsert as a read.
	report_work_agent_session_status: "write",
	reconcile_runner_usage: "write",
	// "record" matches no verb regex; it stores session events.
	record_agent_session_events: "write",
	get_work_admission_specification: "read",
	read_work_attempt_resource: "read",
	replace_work_admission_specification: "admin",
	grant_work_lane_attempt: "write",
	put_work_resource_pool: "admin",
	put_work_budget_envelope: "admin",
	list_work_resource_pools: "read",
	list_work_budget_envelopes: "read",
	accept_work_item: "admin",
	// Cancellation is resource-authorized by the Work API: tedi project lead,
	// stale item, reason, tenant boundary and no active Attempt.
	cancel_work_item: "write",
	cancel_work_items: "write",
	complete_work_item: "write",
	heartbeat_work_attempt: "write",
	record_external_agent_knowledge_checkpoint: "write",
	record_external_agent_knowledge_disposition: "write",
	start_external_agent_session_for_host: "write",
	retry_delegation: "write",
	synthesize_spoken_reply: "write",
	work_item_comment: "write",
	work_item_heartbeat: "write",

	run_work_graph_steward: "write",
	settle_work_attempt: "write",
	start_work_attempt: "write",
	submit_work_evidence: "write",
	// Work Item board ids as synced by tool-schema-sync
	// (WORK_HIERARCHY_TOOL_ID_OVERRIDES). Verbs whose leading word matches
	// neither the write nor the read regex (start, heartbeat, settle, submit,
	// review) would fall to the admin tier, and
	// `tedix__review_work_item_evidence` would demand `mcp:messaging.admin` —
	// a scope only a platform-admin OAuth grant carries. The board contract
	// (WORK_HIERARCHY_KIND_OVERRIDES) declares them `write`; the API
	// procedure remains the real authorization boundary (independent-reviewer
	// enforcement for reviewEvidence lives there, not in the scope tier).
	// The Attempt verbs use the `*_work_attempt` names above; their old
	// `*_work_item_attempt` names stay classified while the MCP gateway keeps
	// them as hidden aliases (apps/mcp/src/mcp/retired-work-tool-aliases.ts).
	start_work_item_attempt: "write",
	heartbeat_work_item_attempt: "write",
	issue_work_attempt_provider_credential: "write",
	request_work_gmail_draft: "write",
	request_work_platform_approval: "write",
	settle_work_item_attempt: "write",
	// Run log and steering. "append" and "stop" match neither verb regex and
	// would fall to the admin tier; the API procedure decides who may call.
	append_work_attempt_steps: "write",
	report_attempt_repository_inspection: "write",
	list_work_attempt_steps: "read",
	send_work_attempt_message: "write",
	stop_work_attempt: "write",
	pause_work_attempt: "write",
	resume_work_attempt: "write",
	// "request" and "claim" match neither verb regex and would fall to the
	// admin tier; the API procedure decides who may call.
	request_machine_tool: "write",
	claim_machine_tool_calls: "write",
	restore_machine_state: "write",
	grant_machine_tool: "write",
	revoke_machine_grant: "write",
	link_machine_device: "write",
	revoke_machine_device: "write",
	submit_work_item_evidence: "write",
	review_work_item_evidence: "write",
	rename_external_agent_principal: "admin",
	set_external_agent_work_management: "admin",
	set_runner_policy: "admin",
	// "status" would otherwise classify this change as a read.
	set_external_agent_verification_fixture_status: "write",
	start_work_item_watch: "write",
	check_work_item_watch: "read",
	reopen_epic: "write",
	get_work_items: "read",
	move_epic: "write",
};
