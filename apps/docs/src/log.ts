import { contentFreeException } from "@tedix/worker-kit/content-free-exception";

type DocsFailureEvent =
	| "docs.search_index_queue_failed"
	| "docs.build_failed"
	| "docs.build_container_failed";

/** Preserve bounded cause topology without logging tenant or source content. */
export function logDocsFailure(event: DocsFailureEvent, error: unknown): void {
	console.error({
		component: "docs",
		event,
		exception: contentFreeException(error),
	});
}
