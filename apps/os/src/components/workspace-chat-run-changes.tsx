import type {
	RunChangeItem,
	RunChanges,
} from "@tedix/api-contract/utils/run-changes";
import { ChatCard } from "@/components/workspace-chat-card";
import { Text } from "@/components/kumo/text";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { formatDayAwareTimestamp } from "./workspace-chat-step-detail";

const headings = { new: "New", changed: "Changed", removed: "Gone" } as const;

const notComparable = {
	no_structure: "this result has no table or headings to compare",
	layout: "its table is laid out differently from last time",
	repeated_names: "two rows or headings have the same name",
} as const;

function lineOf(
	kind: RunChangeItem["kind"],
	{ label, before, after }: RunChangeItem["values"][number],
) {
	const name = label ? `${label}: ` : "";
	if (kind === "new") return `${name}${after || "empty"}`;
	if (after === undefined)
		return `${kind === "removed" ? "Was" : "Before"} · ${name}${before || "empty"}`;
	return `${name}${after || "empty"} (was ${before || "empty"})`;
}

function summary(changes: RunChanges) {
	if (changes.status === "first")
		return "First successful run. The next one will show what changed.";
	if (changes.status === "not_comparable")
		return `Can’t compare with the last successful run: ${notComparable[changes.reason]}. Read the full result below.`;
	if (changes.status === "unchanged")
		return changes.by === "row"
			? "No rows changed. Text around the table isn’t compared."
			: "No sections changed.";
	return null;
}

/** What changed since the last successful run, above a task's result. */
export function ScheduledRunChanges({ turn }: { turn: ChatTurn }) {
	if (!turn.turnId.startsWith("chat-schedule:")) return null;
	// A run that did not finish has no result, so it says nothing about changes.
	if (turn.status === "error" || turn.status === "cancelled")
		return (
			<ChatCard
				title={turn.status === "error" ? "This run failed" : "Run stopped"}
				meta="Nothing was compared, so there may be changes."
			/>
		);
	const changes = turn.status === "done" ? turn.runChanges : undefined;
	if (!changes) return null;
	const since = changes.since
		? formatDayAwareTimestamp(Date.parse(changes.since))
		: null;
	const title =
		changes.status === "first"
			? "Nothing to compare yet"
			: since
				? `Since the last successful run, ${since}`
				: "Since the last successful run";
	const note = summary(changes);
	return (
		<ChatCard title={title} meta={note ?? undefined}>
			{changes.status === "changed" ? (
				<div
					className="grid min-w-0 gap-2 break-words"
					data-testid="scheduled-run-changes"
				>
					{(["new", "changed", "removed"] as const).map((kind) => {
						const items = changes.items.filter((item) => item.kind === kind);
						return items.length ? (
							<section key={kind} className="grid min-w-0 gap-1">
								<Text role="label">
									{headings[kind]} ({items.length})
								</Text>
								<ul className="m-0 grid list-none gap-1 p-0">
									{items.map((item) => (
										<li key={item.name} className="min-w-0">
											<Text role="control">{item.name || "Opening text"}</Text>
											{item.values.map((value) => (
												<Text
													key={value.label}
													role="caption"
													tone="secondary"
													className="block whitespace-pre-wrap"
												>
													{lineOf(kind, value)}
												</Text>
											))}
										</li>
									))}
								</ul>
							</section>
						) : null;
					})}
					{changes.more ? (
						<Text role="caption" tone="secondary">
							And {changes.more} more changes, in the full result below.
						</Text>
					) : null}
				</div>
			) : null}
		</ChatCard>
	);
}
