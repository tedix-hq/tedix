export const RETIRED_PLATFORM_TOOL_ALIASES = {
	// App gating
	runtime_tools: {
		current: "list_eligible_runtime_tools",
		endpoint: "appGating/runtimeTools",
	},
	// Billing
	top_up_member: {
		current: "increase_member_credit_cap",
		endpoint: "billing/topUpMember",
	},
	// Flywheel health
	crons_flywheel_health: {
		current: "get_flywheel_cron_status",
		endpoint: "flywheelHealth/crons",
	},
	decision_episodes: {
		current: "list_flywheel_decision_episodes",
		endpoint: "flywheelHealth/decisionEpisodes",
	},
	pulse_flywheel_health: {
		current: "get_flywheel_pulse",
		endpoint: "flywheelHealth/pulse",
	},
	// Growth snapshots
	latest_growth_snapshots: {
		current: "get_latest_growth_snapshot",
		endpoint: "growthSnapshots/latest",
	},
	// Organizations
	can_create_app: {
		current: "check_app_creation_eligibility",
		endpoint: "organizations/canCreateApp",
	},
	inventory_organizations_deletion: {
		current: "record_organization_deletion_inventory",
		endpoint: "organizations/inventoryDeletion",
	},
	// Personal agent inbound
	value_personal_agent_inbound: {
		current: "list_personal_agent_value",
		endpoint: "personalAgentInbound/value",
	},
	// Rationale records
	chain_rationale_records: {
		current: "get_rationale_chain",
		endpoint: "rationaleRecords/chain",
	},
	// Routing mode
	history_routing_mode: {
		current: "list_routing_history",
		endpoint: "routingMode/history",
	},
	// Secrets
	master_key_fingerprints: {
		current: "compare_master_key_fingerprints",
		endpoint: "secrets/masterKeyFingerprints",
	},
	// Skills
	usage_skills: { current: "track_skill_usage", endpoint: "skills/usage" },
	// Tedis
	inventory_tedis_deletion: {
		current: "record_tedi_deletion_inventory",
		endpoint: "tedis/inventoryDeletion",
	},
	portable_git_read_access: {
		current: "issue_portable_git_read_access",
		endpoint: "tedis/portableGitReadAccess",
	},
	portable_import_begin: {
		current: "begin_portable_tedi_import",
		endpoint: "tedis/portableImportBegin",
	},
} as const;
