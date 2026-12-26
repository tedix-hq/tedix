// Memory graph names used by released clients and stored workflows.
export const RETIRED_MEMORY_TOOL_ALIASES = {
	expertise_memory_graph: {
		current: "get_memory_expertise",
		endpoint: "memoryGraph/expertise",
	},
	feedback_memory_graph: {
		current: "record_memory_feedback",
		endpoint: "memoryGraph/feedback",
	},
	gaps_detect: {
		current: "detect_memory_gaps",
		endpoint: "memoryGraph/gaps/detect",
	},
	gaps_list: { current: "list_memory_gaps", endpoint: "memoryGraph/gaps/list" },
	gaps_report: {
		current: "get_memory_gap_report",
		endpoint: "memoryGraph/gaps/report",
	},
	gaps_resolve: {
		current: "resolve_memory_gap",
		endpoint: "memoryGraph/gaps/resolve",
	},
	graph_edges: {
		current: "list_graph_edges",
		endpoint: "memoryGraph/graph/edges",
	},
	graph_health: {
		current: "get_graph_database_health",
		endpoint: "memoryGraph/graph/health",
	},
	graph_maintenance: {
		current: "run_graph_maintenance",
		endpoint: "memoryGraph/graph/maintenance",
	},
	graph_maintenance_task_list: {
		current: "list_graph_gds_refresh_tasks",
		endpoint: "memoryGraph/graph/maintenanceTaskList",
	},
	graph_similar_decisions: {
		current: "find_similar_decisions",
		endpoint: "memoryGraph/graph/similarDecisions",
	},
	graph_sync: {
		current: "sync_memory_graph",
		endpoint: "memoryGraph/graph/sync",
	},
	health_memory_graph: {
		current: "get_memory_health",
		endpoint: "memoryGraph/health",
	},
	health_findings: {
		current: "get_memory_health_findings",
		endpoint: "memoryGraph/healthFindings",
	},
	stats_memory_graph: {
		current: "get_memory_stats",
		endpoint: "memoryGraph/stats",
	},
	optimize_scan: {
		current: "scan_memory_improvements",
		endpoint: "memoryGraph/optimize/scan",
	},
} as const;
