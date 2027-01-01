import { ListChecks } from "@phosphor-icons/react";
import { useState } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { SheetChangeList } from "@/components/sheet-change-list";
import { ChatCard } from "@/components/workspace-chat-card";
import { OpenChangedFile } from "@/components/workspace-chat-step-detail";
import type { ChatApproval } from "@/lib/workspace-chat-state";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { germanCopy } from "@/shared/os-copy-de";

type Decision = "approve" | "deny";

/** Where one staged change stands, in the person's words. */
export function stagedStatus(approval: ChatApproval): {
	label: string;
	variant: BadgeVariant;
	note?: string;
} {
	if (approval.expired)
		return {
			label: "Expired",
			variant: "secondary",
			note: approval.staged?.suggested
				? "Nobody decided it here in time. The suggestions are still in the document."
				: "Nobody decided it in time. Nothing was applied.",
		};
	if (
		approval.execution?.status === "applied" &&
		approval.staged?.suggested &&
		approval.execution.error
	)
		return {
			label: "Decided in the document",
			variant: "secondary",
			note: approval.execution.error,
		};
	if (approval.execution?.status === "applied")
		return approval.execution.error
			? {
					label: "Partly applied",
					variant: "warning",
					note: approval.execution.error,
				}
			: { label: "Applied", variant: "success" };
	if (approval.execution?.status === "unknown")
		return {
			label: "Unknown",
			variant: "warning",
			note: approval.execution.error,
		};
	if (approval.execution?.status === "failed")
		return {
			label: /stale/i.test(approval.execution.error ?? "")
				? "Stale"
				: "Not applied",
			variant: "error",
			note: approval.execution.error,
		};
	if (approval.decision === "deny")
		return approval.dependsOnRejected
			? {
					label: "Rejected",
					variant: "secondary",
					note: "It built on a change that was rejected. Nothing was applied.",
				}
			: { label: "Rejected", variant: "secondary" };
	if (approval.decision === "approve")
		return { label: "Applying…", variant: "secondary" };
	return { label: "Waiting", variant: "warning" };
}

/** What the person is about to accept: the sheet, the item's text, or the edit. */
function StagedDetail({
	approval,
	onSeeAll,
}: {
	approval: ChatApproval;
	/** Opens the complete change; absent for people who cannot open it. */
	onSeeAll?: () => void;
}) {
	const { diff, sheet, table, kind, work } = approval.staged ?? {};
	const seeAll = (label: string) =>
		onSeeAll ? (
			<div className="flex">
				<Button size="sm" variant="outline" onClick={onSeeAll}>
					{label}
				</Button>
			</div>
		) : (
			<Text role="caption" tone="secondary">
				{germanCopy(
					"The person who asked can see all of it in the preview.",
					"Wer den Auftrag gegeben hat, sieht alles in der Vorschau.",
				)}
			</Text>
		);
	if (sheet) {
		const { changes, more, shortened } = sheet;
		if (!changes.length)
			return (
				<Text role="caption" tone="secondary">
					{germanCopy(
						"This changes nothing in the sheet.",
						"Das ändert nichts in der Tabelle.",
					)}
				</Text>
			);
		const total = changes.length + (more ?? 0);
		return (
			<div className="grid gap-1">
				<SheetChangeList changes={changes} />
				{more ? (
					<Text role="caption">
						{more === 1
							? germanCopy(
									"and 1 more change that is saved when you accept",
									"und 1 weitere Änderung, die mit gespeichert wird",
								)
							: germanCopy(
									`and ${more} more changes that are saved when you accept`,
									`und ${more} weitere Änderungen, die mit gespeichert werden`,
								)}
					</Text>
				) : null}
				{more
					? seeAll(
							germanCopy(
								`See all ${total} changes`,
								`Alle ${total} Änderungen ansehen`,
							),
						)
					: shortened
						? seeAll(
								germanCopy("See the full text", "Vollständigen Text ansehen"),
							)
						: null}
			</div>
		);
	}
	if (table) {
		const rest = (
			[
				[table.moreRows, "row"],
				[table.moreColumns, "column"],
				[table.moreTabs, "tab"],
			] as const
		).flatMap(([count, unit]) =>
			count ? [`${count} more ${unit}${count === 1 ? "" : "s"}`] : [],
		);
		return (
			<div className="grid gap-1">
				<Table scrollLabel={approval.title}>
					<TableHeader>
						<TableRow>
							{table.columns.map((column, index) => (
								<TableHead key={index}>{column}</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{table.rows.map((row, index) => (
							<TableRow key={index}>
								{row.map((cell, column) => (
									<TableCell key={column}>{cell}</TableCell>
								))}
							</TableRow>
						))}
					</TableBody>
				</Table>
				{rest.length ? (
					<Text role="caption" tone="secondary">
						and {rest.join(", ")}
					</Text>
				) : null}
				{rest.length
					? seeAll(germanCopy("See the whole sheet", "Ganze Tabelle ansehen"))
					: null}
			</div>
		);
	}
	const description = asRecord(approval.input)?.description;
	if (kind === "work")
		return (
			<>
				{typeof description === "string" ? (
					<p className="m-0 line-clamp-6 whitespace-pre-line type-tedix-body text-kumo-subtle">
						{description}
					</p>
				) : null}
				{work ? (
					<>
						<Text role="caption">
							Project: {sanitizeUntrustedText(work.project)}
						</Text>
						<Text role="caption">
							Who does it:{" "}
							{work.assignee === null
								? "Unassigned"
								: sanitizeUntrustedText(work.assignee)}
						</Text>
						{work.needsAcceptance ? (
							<Text role="caption" tone="secondary">
								The proposal follows the project’s access rules. Accept the task
								separately in Work before it can start.
							</Text>
						) : null}
					</>
				) : null}
			</>
		);
	if (!diff || !(diff.added.length || diff.removed.length)) return null;
	return (
		<div className="grid gap-1">
			<pre className="workspace-chat-approval-preview m-0">
				{[
					...diff.removed.map((line) => `− ${line}`),
					...(diff.moreRemoved ? [`− and ${moreLines(diff.moreRemoved)}`] : []),
					...diff.added.map((line) => `+ ${line}`),
					...(diff.moreAdded ? [`+ and ${moreLines(diff.moreAdded)}`] : []),
				].join("\n")}
			</pre>
			{!approval.staged?.suggested && (diff.moreAdded || diff.moreRemoved)
				? seeAll(germanCopy("See all changes", "Alle Änderungen ansehen"))
				: null}
		</div>
	);
}

const moreLines = (count: number) =>
	`${count} more ${count === 1 ? "line" : "lines"}`;

/**
 * The conversation's one review card: every file change the agent staged in it.
 * Nothing listed here is applied until the person
 * accepts it; accepting applies it on the version it was staged on.
 */
export function StagedChangesCard({
	approvals,
	viewerId,
	onDecide,
	onDecideAll,
	onPreview,
}: {
	approvals: readonly ChatApproval[];
	viewerId?: string | null;
	onDecide: (approvalId: string, decision: Decision) => void;
	onDecideAll: (approvalIds: string[], decision: Decision) => void;
	onPreview?: (approvalId: string) => void;
}) {
	const [sent, setSent] = useState<Record<string, Decision>>({});
	const open = approvals.filter(
		(approval) => approval.decision === null && !sent[approval.approvalId],
	);
	const decide = (ids: string[], decision: Decision) =>
		setSent((current) => ({
			...current,
			...Object.fromEntries(ids.map((id) => [id, decision])),
		}));
	const titleOf = (approvalId: string) =>
		approvals.find((approval) => approval.approvalId === approvalId)?.title;
	return (
		<ChatCard
			attention={open.length > 0}
			data-testid="workspace-chat-staged-changes"
			icon={<ListChecks />}
			title="For your review"
			status={
				<Badge variant={open.length ? "warning" : "secondary"}>
					{open.length ? `${open.length} waiting` : "All decided"}
				</Badge>
			}
			meta={
				open.length
					? "Nothing changes until you accept. Expires after 24 hours."
					: undefined
			}
			actions={
				open.length > 1 ? (
					<>
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								const ids = open.map((approval) => approval.approvalId);
								decide(ids, "deny");
								onDecideAll(ids, "deny");
							}}
						>
							Reject all
						</Button>
						<Button
							size="sm"
							onClick={() => {
								const ids = open.map((approval) => approval.approvalId);
								decide(ids, "approve");
								onDecideAll(ids, "approve");
							}}
						>
							Accept all
						</Button>
					</>
				) : null
			}
		>
			<ul className="m-0 grid list-none gap-3 p-0">
				{approvals.map((approval) => {
					const status = stagedStatus(approval);
					const waiting =
						approval.decision === null && !sent[approval.approvalId];
					const base = approval.staged?.dependsOn;
					const baseOpen = base
						? approvals.some(
								(other) => other.approvalId === base && other.decision === null,
							)
						: false;
					const canPreview =
						approval.staged?.kind === "output" &&
						approval.requester?.id === viewerId &&
						onPreview !== undefined;
					return (
						<li
							key={approval.approvalId}
							id={`approval-${approval.approvalId}`}
							tabIndex={-1}
							className="grid gap-1"
							data-testid="workspace-chat-staged-change"
						>
							<div className="flex flex-wrap items-center gap-2">
								<Text as="strong" role="body">
									{approval.title}
								</Text>
								{waiting ? null : (
									<Badge variant={status.variant}>
										{approval.decision === null
											? "Recording your decision…"
											: status.label}
									</Badge>
								)}
							</div>
							{base ? (
								<Text role="caption" tone="secondary">
									Builds on {titleOf(base) ?? "an earlier staged change"}
									{baseOpen ? "; accept that one first." : "."}
								</Text>
							) : null}
							{waiting && approval.staged?.suggested ? (
								<Text role="caption" tone="secondary">
									Shown in the document as suggestions. You can also accept or
									refuse them there, one by one. The buttons here settle those
									still open.
								</Text>
							) : null}
							{waiting ? (
								<StagedDetail
									approval={approval}
									onSeeAll={
										canPreview
											? () => onPreview(approval.approvalId)
											: undefined
									}
								/>
							) : null}
							{status.note ? (
								<Text role="caption" tone="secondary">
									{status.note}
								</Text>
							) : null}
							{approval.execution?.status === "applied" &&
							approval.execution.output ? (
								<div className="flex">
									<OpenChangedFile
										outputId={approval.execution.output.outputId}
										title={approval.target?.title ?? null}
									/>
								</div>
							) : null}
							{waiting ? (
								<div className="flex gap-2">
									{approval.staged?.suggested && approval.target ? (
										<OpenChangedFile
											outputId={approval.target.id}
											title={approval.target.title}
										/>
									) : canPreview ? (
										<Button
											size="sm"
											variant="outline"
											aria-label={`Preview ${approval.title}`}
											onClick={() => onPreview(approval.approvalId)}
										>
											Preview
										</Button>
									) : null}
									<Button
										size="sm"
										variant="outline"
										aria-label={`Reject ${approval.title}`}
										onClick={() => {
											decide([approval.approvalId], "deny");
											onDecide(approval.approvalId, "deny");
										}}
									>
										Reject
									</Button>
									<Button
										size="sm"
										variant={open.length > 1 ? "secondary" : "default"}
										aria-label={`Accept ${approval.title}`}
										disabled={baseOpen}
										onClick={() => {
											decide([approval.approvalId], "approve");
											onDecide(approval.approvalId, "approve");
										}}
									>
										Accept
									</Button>
								</div>
							) : null}
						</li>
					);
				})}
			</ul>
		</ChatCard>
	);
}
