import type { BaseContext } from "../rpc/orpc";

/** Ask close-or-change right after a cancellation or refusal; the sweep retries. */
export function askAfterPrerequisiteEnded(
	context: Pick<BaseContext, "db" | "waitUntil">,
	orgId: string,
	workItemId?: string,
) {
	context.waitUntil?.(
		import("@tedix/db/queries/work-items/ended-prerequisites")
			.then(({ askAboutEndedPrerequisites }) =>
				askAboutEndedPrerequisites(
					context.db,
					orgId,
					new Date().toISOString(),
					{ workItemId, deadlineMs: Date.now() + 10_000 },
				),
			)
			.catch((error: unknown) =>
				console.warn("Could not ask about an ended prerequisite", {
					orgId,
					workItemId,
					error: error instanceof Error ? error.message : String(error),
				}),
			),
	);
}
