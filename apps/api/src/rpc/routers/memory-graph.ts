/**
 * memory-graph router composition.
 * Capability handlers and shared policy live in ./memory-graph/. Each route
 * loads when it is first called, so a Brain read on a new API instance does
 * not also evaluate memory writes and question answering.
 */
import { deferred } from "../deferred";
import { memoryGraphOs } from "./memory-graph/policy-operations";

export const memoryGraphContractRouter = memoryGraphOs.router({
	correct: deferred(
		async () => (await import("./memory-graph/person-edit")).correct,
	),
	forget: deferred(
		async () => (await import("./memory-graph/person-edit")).forget,
	),
	browse: deferred(
		async () => (await import("./memory-graph/observations")).browse,
	),
	ask: deferred(async () => (await import("./memory-graph/ask")).ask),
	listObservations: deferred(
		async () => (await import("./memory-graph/observations")).listObservations,
	),
	consolidateObservations: deferred(
		async () =>
			(await import("./memory-graph/observations")).consolidateObservations,
	),
	search: deferred(
		async () => (await import("./memory-graph/memory-search")).search,
	),
	audit: deferred(
		async () => (await import("./memory-graph/memory-audit")).audit,
	),
	learn: deferred(
		async () => (await import("./memory-graph/memory-learn")).learn,
	),
	reflect: deferred(
		async () => (await import("./memory-graph/memory-reflect")).reflect,
	),
	listDomains: deferred(
		async () =>
			(await import("./memory-graph/memory-insights")).listDomainsRoute,
	),
	expertise: deferred(
		async () => (await import("./memory-graph/memory-insights")).expertise,
	),
	promote: deferred(
		async () => (await import("./memory-graph/review-lifecycle")).promote,
	),
	review: deferred(
		async () => (await import("./memory-graph/review-lifecycle")).review,
	),
	listRevisions: deferred(
		async () =>
			(await import("./memory-graph/revision-rollback")).listRevisions,
	),
	listRecentRevisions: deferred(
		async () =>
			(await import("./memory-graph/revision-rollback")).listRecentRevisions,
	),
	importBundle: deferred(
		async () => (await import("./memory-graph/import-bundle")).importBundle,
	),
	rollbackRevision: deferred(
		async () =>
			(await import("./memory-graph/revision-rollback")).rollbackRevision,
	),
	reindex: deferred(
		async () => (await import("./memory-graph/review-lifecycle")).reindex,
	),
	stats: deferred(
		async () => (await import("./memory-graph/memory-insights")).stats,
	),
	assemble: deferred(
		async () => (await import("./memory-graph/memory-insights")).assemble,
	),
	gaps: deferred(
		async () => (await import("./memory-graph/graph-operations")).gapsRoute,
	),
	health: deferred(
		async () => (await import("./memory-graph/graph-operations")).healthRoute,
	),
	healthFindings: deferred(
		async () => (await import("./memory-graph/gaps-health")).healthFindings,
	),
	link: deferred(
		async () => (await import("./memory-graph/review-reasoning")).link,
	),
	synthesize: deferred(
		async () => (await import("./memory-graph/review-reasoning")).synthesize,
	),
	feedback: deferred(
		async () => (await import("./memory-graph/review-reasoning")).feedback,
	),
	graph: deferred(
		async () => (await import("./memory-graph/graph-operations")).graphRoute,
	),
	optimize: deferred(
		async () => (await import("./memory-graph/graph-optimize")).optimizeRoute,
	),
});
