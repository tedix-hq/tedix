import { germanCopy } from "@/shared/os-copy-de";
import type {
	RunChangeItem,
	RunChanges,
} from "@tedix/api-contract/utils/run-changes";
import { ChatCard } from "@/components/workspace-chat-card";
import { Text } from "@/components/kumo/text";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { formatDayAwareTimestamp } from "./workspace-chat-step-detail";

const headings = () => ({
	new: germanCopy("New", "Neu"),
	changed: germanCopy("Changed", "Geändert"),
	removed: germanCopy("Gone", "Entfallen"),
});

const notComparable = () => ({
	no_structure: germanCopy(
		"this result has no table or headings to compare",
		"Dieses Ergebnis hat keine Tabelle oder Überschriften zum Vergleichen",
	),
	layout: germanCopy(
		"its table is laid out differently from last time",
		"Die Tabelle ist anders aufgebaut als beim letzten Mal",
	),
	repeated_names: germanCopy(
		"two rows or headings have the same name",
		"Zwei Zeilen oder Überschriften haben denselben Namen",
	),
});

function lineOf(
	kind: RunChangeItem["kind"],
	{ label, before, after }: RunChangeItem["values"][number],
) {
	const name = label ? `${label}: ` : "";
	const empty = germanCopy("empty", "leer");
	if (kind === "new") return `${name}${after || empty}`;
	// The "Gone" heading already says these are earlier values.
	if (kind === "removed") return `${name}${before || empty}`;
	if (after === undefined)
		return `${germanCopy("Before", "Vorher")} · ${name}${before || empty}`;
	return `${name}${after || empty} (${germanCopy("was", "vorher")} ${before || empty})`;
}

function summary(changes: RunChanges) {
	if (changes.status === "first")
		return germanCopy(
			"First successful run. The next one will show what changed.",
			"Erster erfolgreicher Lauf. Der nächste zeigt, was sich geändert hat.",
		);
	if (changes.status === "not_comparable")
		return germanCopy(
			`Can’t compare with the last successful run: ${notComparable()[changes.reason]}. Read the full result below.`,
			`Kein Vergleich mit dem letzten erfolgreichen Lauf möglich. ${notComparable()[changes.reason]}. Lies das ganze Ergebnis unten.`,
		);
	if (changes.status === "unchanged")
		return changes.by === "row"
			? germanCopy(
					"No rows changed. Text around the table isn’t compared.",
					"Keine Zeile hat sich geändert. Text neben der Tabelle wird nicht verglichen.",
				)
			: germanCopy("No sections changed.", "Kein Abschnitt hat sich geändert.");
	return null;
}

/** What changed since the last successful run, above a task's result. */
export function ScheduledRunChanges({ turn }: { turn: ChatTurn }) {
	if (!turn.turnId.startsWith("chat-schedule:")) return null;
	// A run that did not finish has no result, so it says nothing about changes.
	if (turn.status === "error" || turn.status === "cancelled")
		return (
			<ChatCard
				title={
					turn.status === "error"
						? germanCopy("This run failed", "Dieser Lauf ist fehlgeschlagen")
						: germanCopy("Run stopped", "Lauf gestoppt")
				}
				meta={germanCopy(
					"Nothing was compared, so there may be changes.",
					"Es wurde nichts verglichen, es kann also Änderungen geben.",
				)}
			/>
		);
	const changes = turn.status === "done" ? turn.runChanges : undefined;
	if (!changes) return null;
	const since = changes.since
		? formatDayAwareTimestamp(Date.parse(changes.since))
		: null;
	const title =
		changes.status === "first"
			? germanCopy("Nothing to compare yet", "Noch nichts zum Vergleichen")
			: since
				? germanCopy(
						`Since the last successful run, ${since}`,
						`Seit dem letzten erfolgreichen Lauf, ${since}`,
					)
				: germanCopy(
						"Since the last successful run",
						"Seit dem letzten erfolgreichen Lauf",
					);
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
									{headings()[kind]} ({items.length})
								</Text>
								<ul className="m-0 grid list-none gap-1 p-0">
									{items.map((item) => (
										<li key={item.name} className="min-w-0">
											<Text role="control">
												{item.name || germanCopy("Opening text", "Einleitung")}
											</Text>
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
							{germanCopy(
								`And ${changes.more} more changes, in the full result below.`,
								`Und ${changes.more} weitere Änderungen im ganzen Ergebnis unten.`,
							)}
						</Text>
					) : null}
				</div>
			) : null}
		</ChatCard>
	);
}
