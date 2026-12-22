export const GRAPH_PROJECTION_SAMPLE_LIMIT = 25;
export const GRAPH_PROJECTION_MAX_SAMPLE_LIMIT = 100;
export const GRAPH_PROJECTION_EDGE_SAMPLE_LIMIT = 25;
export const GRAPH_PROJECTION_EDGE_SCAN_WINDOW = 1_000;
export const GRAPH_PROJECTION_LIFECYCLE_SAMPLE_LIMIT = 25;

export const GRAPH_PROJECTION_MANAGED_COUNT_KEYS = [
	"facts",
	"edges",
	"domains",
	"tedis",
	"decisions",
	"decisionOutcomes",
	"decisionOwners",
	"decisionCompletions",
	"knowledgeEntries",
	"skills",
	"tediExpertise",
	"capabilities",
	"capabilityLinks",
	"entities",
	"entityResolutions",
] as const;
export type GraphProjectionManagedCountKey =
	(typeof GRAPH_PROJECTION_MANAGED_COUNT_KEYS)[number];
export type GraphProjectionManagedCounts = Record<
	GraphProjectionManagedCountKey,
	number
>;
