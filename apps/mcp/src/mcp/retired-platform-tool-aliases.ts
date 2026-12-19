export const RETIRED_PLATFORM_TOOL_ALIASES = {
	// App gating
	eligibility_app_gating: {
		current: "check_app_eligibility",
		endpoint: "appGating/eligibility",
	},
	installed_eligibility: {
		current: "check_installed_app_eligibility",
		endpoint: "appGating/installedEligibility",
	},
	runtime_tools: {
		current: "list_eligible_runtime_tools",
		endpoint: "appGating/runtimeTools",
	},
	// Apps
	is_apps_slug_available: {
		current: "check_app_slug_availability",
		endpoint: "apps/isSlugAvailable",
	},
	// Billing
	top_up_member: {
		current: "increase_member_credit_cap",
		endpoint: "billing/topUpMember",
	},
	// Connections
	adaptive_connect: {
		current: "get_adaptive_connection_url",
		endpoint: "connections/adaptiveConnect",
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
	fact_lifecycle: {
		current: "get_flywheel_fact_lifecycle",
		endpoint: "flywheelHealth/factLifecycle",
	},
	learning_curves: {
		current: "get_flywheel_learning_curves",
		endpoint: "flywheelHealth/learningCurves",
	},
	learning_validation: {
		current: "validate_flywheel_learning_replay",
		endpoint: "flywheelHealth/learningValidation",
	},
	producer_quality: {
		current: "get_flywheel_producer_quality",
		endpoint: "flywheelHealth/producerQuality",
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
	// Listings
	adapters_listings: {
		current: "list_listing_adapters",
		endpoint: "listings/adapters",
	},
	markets_listings: {
		current: "list_supported_listing_markets",
		endpoint: "listings/markets",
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
	is_organizations_slug_available: {
		current: "check_organization_slug_availability",
		endpoint: "organizations/isSlugAvailable",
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
	// Tedi app assignments
	mcp_access_health: {
		current: "get_tedi_mcp_access_health",
		endpoint: "tediAppAssignments/mcpAccessHealth",
	},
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
	portable_snapshot_page: {
		current: "get_portable_tedi_snapshot_page",
		endpoint: "tedis/portableSnapshotPage",
	},
} as const;
