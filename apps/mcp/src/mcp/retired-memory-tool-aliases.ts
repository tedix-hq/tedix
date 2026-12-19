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
	graph_causal_chain: {
		current: "get_graph_causal_chain",
		endpoint: "memoryGraph/graph/causalChain",
	},
	graph_communities: {
		current: "list_graph_communities",
		endpoint: "memoryGraph/graph/communities",
	},
	graph_edges: {
		current: "list_graph_edges",
		endpoint: "memoryGraph/graph/edges",
	},
	graph_health: {
		current: "get_graph_database_health",
		endpoint: "memoryGraph/graph/health",
	},
	graph_influence: {
		current: "get_graph_influence",
		endpoint: "memoryGraph/graph/influence",
	},
	graph_maintenance: {
		current: "run_graph_maintenance",
		endpoint: "memoryGraph/graph/maintenance",
	},
	graph_maintenance_task_list: {
		current: "list_graph_gds_refresh_tasks",
		endpoint: "memoryGraph/graph/maintenanceTaskList",
	},
	graph_path: {
		current: "find_graph_path",
		endpoint: "memoryGraph/graph/path",
	},
	graph_similar: {
		current: "find_similar_graph_facts",
		endpoint: "memoryGraph/graph/similar",
	},
	graph_similar_decisions: {
		current: "find_similar_decisions",
		endpoint: "memoryGraph/graph/similarDecisions",
	},
	graph_sync: {
		current: "sync_memory_graph",
		endpoint: "memoryGraph/graph/sync",
	},
	graph_traverse: {
		current: "traverse_memory_graph",
		endpoint: "memoryGraph/graph/traverse",
	},
	graph_visualization: {
		current: "get_graph_visualization",
		endpoint: "memoryGraph/graph/visualization",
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
	optimize_backlog: {
		current: "list_memory_optimization_backlog",
		endpoint: "memoryGraph/optimize/backlog",
	},
	optimize_execute: {
		current: "apply_memory_optimization",
		endpoint: "memoryGraph/optimize/execute",
	},
	optimize_scan: {
		current: "scan_memory_improvements",
		endpoint: "memoryGraph/optimize/scan",
	},
} as const;
