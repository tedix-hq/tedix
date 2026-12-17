import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import { useLayoutEffect, useMemo, useRef } from "react";
import { Collection } from "@/components/kumo/page";
import { WorkRunEntryRow, workRunEntries } from "@/components/work-item-run";

/** How close to the end of the list still counts as reading the newest step. */
const FOLLOW_NEWEST_WITHIN_PX = 24;

export function RunSteps({
	run,
	names,
	viewerId,
	ownMessageIds,
}: {
	run: ListWorkAttemptStepsResult;
	/** `type:id` to display name. */
	names?: ReadonlyMap<string, string>;
	/** The signed-in person; their own messages read as "You". */
	viewerId?: string;
	/** Messages sent from this page; "You" before the profile has loaded. */
	ownMessageIds?: ReadonlySet<string>;
}) {
	const list = useRef<HTMLUListElement>(null);
	const followNewest = useRef(true);
	const { steps, messages } = run;
	const entries = useMemo(
		() => workRunEntries({ steps, messages }),
		[steps, messages],
	);

	useLayoutEffect(() => {
		const element = list.current;
		if (element && followNewest.current)
			element.scrollTop = element.scrollHeight;
	}, [entries.length]);

	return entries.length ? (
		<Collection
			ref={list}
			aria-label="Run steps"
			tabIndex={0}
			// A block list: grid rows would shrink to fit the height limit.
			className="block max-h-96 overflow-y-auto [&>li]:px-4 [&>li]:py-2"
			onScroll={(event) => {
				const element = event.currentTarget;
				followNewest.current =
					element.scrollHeight - element.scrollTop - element.clientHeight <
					FOLLOW_NEWEST_WITHIN_PX;
			}}
		>
			{entries.map((entry) => (
				<WorkRunEntryRow
					key={entry.key}
					at={entry.at}
					step={"step" in entry ? entry.step : undefined}
					message={"message" in entry ? entry.message : undefined}
					live={run.live}
					ownMessageIds={ownMessageIds}
					names={names}
					viewerId={viewerId}
				/>
			))}
		</Collection>
	) : (
		<p className="m-0 border-kumo-hairline border-t py-3 text-kumo-subtle type-tedix-body">
			{run.live
				? "No steps received yet. The runner may still be starting or may not report steps."
				: "This run ended without reporting steps. The runner may not support step reporting; review its outcome and task activity."}
		</p>
	);
}
