import { type ReactNode, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Progress } from "@/components/kumo/progress";
import { SearchInput } from "@/components/kumo/search-input";
import { Text } from "@/components/kumo/text";
import type { ChatExportRow } from "@/lib/chat-export-reader";
import type { ChatImportAddress } from "@/lib/chat-import-save";
import { formatCount } from "@/lib/format";
import { absoluteDate } from "@/lib/time";

/** What happened to one chosen conversation. */
export type ChatImportOutcome =
	| { status: "imported" | "existing" | "updated"; address: ChatImportAddress }
	/** `final`: the file itself rules this conversation out; a new try changes nothing. */
	| { status: "failed"; reason: string; final?: true };

/** One import of several conversations; `outcomes` fills up as it runs. */
export type ChatImportBatch = {
	rows: ChatExportRow[];
	outcomes: ReadonlyMap<number, ChatImportOutcome>;
	running: boolean;
	/** Why it ended before the last conversation. */
	stopped?: "person" | "connection" | "failures";
};

/** An export can hold thousands of conversations; draw this many at a time. */
const ROWS_SHOWN = 200;

const STATUS = {
	imported: "Imported",
	existing: "Already there",
	updated: "Already there, new messages added",
	failed: "Failed",
} as const;

export function conversationCount(count: number) {
	return `${formatCount(count)} ${count === 1 ? "conversation" : "conversations"}`;
}

function RowList({
	label,
	rows,
	children,
}: {
	label: string;
	rows: ChatExportRow[];
	children: (row: ChatExportRow) => ReactNode;
}) {
	const [limit, setLimit] = useState(ROWS_SHOWN);
	return (
		<>
			<ul
				aria-label={label}
				className="m-0 flex list-none flex-col divide-y divide-kumo-hairline p-0"
			>
				{rows.slice(0, limit).map((row) => (
					<li key={row.start} className="min-w-0 py-2">
						{children(row)}
					</li>
				))}
			</ul>
			{rows.length > limit && (
				<Button
					variant="ghost"
					size="sm"
					onClick={() => setLimit(limit + ROWS_SHOWN)}
				>
					Show more
				</Button>
			)}
		</>
	);
}

/** Lists the conversations of an export and takes the ones a person ticks. */
export function ChatImportChoice({
	rows,
	picked,
	done,
	disabled,
	onPick,
}: {
	rows: ChatExportRow[];
	picked: ReadonlySet<number>;
	/** Conversations already handled since this file was chosen. */
	done: ReadonlyMap<number, ChatImportOutcome>;
	disabled: boolean;
	onPick: (picked: ReadonlySet<number>) => void;
}) {
	const [query, setQuery] = useState("");
	const words = query.trim().toLowerCase();
	const found = words
		? rows.filter(({ title }) => title.toLowerCase().includes(words))
		: rows;
	const pickedHere = found.filter(({ start }) => picked.has(start)).length;

	function pick(changed: ChatExportRow[], checked: boolean) {
		const next = new Set(picked);
		for (const { start } of changed)
			if (checked) next.add(start);
			else next.delete(start);
		onPick(next);
	}

	return (
		<div className="flex flex-col items-stretch gap-3">
			<SearchInput
				aria-label="Search conversations by title"
				placeholder="Search by title"
				value={query}
				onChange={(event) => setQuery(event.currentTarget.value)}
			/>
			{found.length ? (
				<>
					<Checkbox
						label={
							words
								? `Select all ${formatCount(found.length)} found`
								: `Select all ${formatCount(found.length)}`
						}
						checked={pickedHere === found.length}
						indeterminate={pickedHere > 0 && pickedHere < found.length}
						disabled={disabled}
						onCheckedChange={(checked) => pick(found, checked)}
					/>
					<RowList key={words} label="Conversations in this file" rows={found}>
						{(row) => {
							const outcome = done.get(row.start);
							const note = outcome
								? STATUS[outcome.status]
								: row.updatedAt && absoluteDate(row.updatedAt);
							return (
								<Checkbox
									label={
										<span className="flex min-w-0 flex-col wrap-anywhere">
											{row.title}
											{note && (
												<Text as="span" role="caption" tone="secondary">
													{note}
												</Text>
											)}
										</span>
									}
									checked={picked.has(row.start)}
									disabled={disabled}
									onCheckedChange={(checked) => pick([row], checked)}
								/>
							);
						}}
					</RowList>
				</>
			) : (
				<Text role="body">No conversation title matches your search.</Text>
			)}
		</div>
	);
}

/** Shows how far an import is, then what happened to each conversation. */
export function ChatImportResults({
	batch: { rows, outcomes, running, stopped },
	disabled,
	onOpen,
	onPreview,
}: {
	batch: ChatImportBatch;
	disabled: boolean;
	onOpen: (address: ChatImportAddress) => void;
	onPreview: (row: ChatExportRow) => void;
}) {
	if (running)
		return (
			<div className="flex flex-col gap-2">
				<Text role="body">
					{formatCount(outcomes.size)} of {conversationCount(rows.length)} done.
					Keep this window open.
				</Text>
				<Progress
					aria-label="Import progress"
					value={outcomes.size}
					max={rows.length}
				/>
			</div>
		);

	const tally = { imported: 0, existing: 0, updated: 0, failed: 0 };
	for (const { status } of outcomes.values()) tally[status]++;
	const notStarted = rows.length - outcomes.size;
	const failed = (row: ChatExportRow) =>
		outcomes.get(row.start)?.status === "failed";
	return (
		<div className="flex flex-col gap-3">
			<div role="status">
				<Text role="section">
					{formatCount(tally.imported)} imported,{" "}
					{formatCount(tally.existing + tally.updated)} already there,{" "}
					{formatCount(tally.failed)} failed
				</Text>
				{tally.updated > 0 && (
					<Text role="body">
						{tally.updated === 1
							? "1 chat that was already there got its new messages."
							: `${formatCount(tally.updated)} chats that were already there got their new messages.`}
					</Text>
				)}
				{notStarted > 0 && (
					<Text role="body">
						{stopped === "connection"
							? "The connection was lost, so the import stopped."
							: stopped === "failures"
								? "Three conversations in a row failed, so the import stopped."
								: "You stopped the import."}{" "}
						{conversationCount(notStarted)} not started.
						{stopped !== "person" && " Try again continues where it stopped."}
					</Text>
				)}
			</div>
			<RowList
				label="Import results"
				// What needs attention comes first.
				rows={[...rows.filter(failed), ...rows.filter((row) => !failed(row))]}
			>
				{(row) => {
					const outcome = outcomes.get(row.start);
					return (
						<div className="flex items-start justify-between gap-3">
							<div className="min-w-0 flex-1 wrap-anywhere">
								<Text role="body">{row.title}</Text>
								<Text role="caption" tone="secondary">
									{!outcome
										? "Not started"
										: outcome.status === "failed"
											? `Failed: ${outcome.reason}`
											: STATUS[outcome.status]}
								</Text>
							</div>
							{outcome && !("final" in outcome) && (
								<Button
									variant="ghost"
									size="sm"
									disabled={disabled}
									aria-label={`${outcome.status === "failed" ? "Preview" : "Open"} ${row.title}`}
									onClick={() =>
										outcome.status === "failed"
											? onPreview(row)
											: onOpen(outcome.address)
									}
								>
									{outcome.status === "failed" ? "Preview" : "Open"}
								</Button>
							)}
						</div>
					);
				}}
			</RowList>
		</div>
	);
}
