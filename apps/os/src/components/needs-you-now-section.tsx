import { markdownLineToPlainText } from "@tedix/api-contract/utils/markdown-plain-text";
import { requestCoverLine } from "@/lib/request-cover";
import {
	interactionSubject,
	isCaptureHealthRequest,
} from "@/lib/work-interaction-display";
import { Badge } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import { DataTable } from "@/components/kumo/data-table";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	EarlierTurnsToggle,
	RequestRowMenu,
	requestRowActions,
	requestRowActionsLabel,
	requestRows,
	requestSender,
	useExpandedGroups,
	type InteractionRow,
} from "@/components/request-rows";
import {
	OperationActor,
	urgentInteractionSummary,
} from "./work-operations-shared";

export function NeedsYouNowSection({
	rows,
	names,
}: {
	rows: InteractionRow[];
	names: ReadonlyMap<string, string>;
}) {
	const groups = useExpandedGroups();
	if (rows.length === 0) return null;
	const data = requestRows(rows, groups).map(({ row, earlierCount }) => {
		const { request, workItem } = row;
		const summary = urgentInteractionSummary(request.metadata);
		const subject = interactionSubject(request);
		const reason = isCaptureHealthRequest(request.metadata)
			? ""
			: markdownLineToPlainText(
					request.prompt.split("\n").find((line) => line.trim()) ?? "",
				).slice(0, 240);
		const title = (
			<>
				<Link
					variant="record"
					className="inline-flex min-h-11 items-center py-2"
					href={`/work/interactions/${request.id}`}
				>
					{subject}
				</Link>
				{workItem && workItem.title.trim() !== subject.trim() && (
					<Text as="p" role="label" tone="secondary">
						{workItem.title}
					</Text>
				)}
				{row.cover && (
					<Text as="p" role="label" tone="secondary">
						{requestCoverLine(row.cover)}
					</Text>
				)}
				<EarlierTurnsToggle
					count={earlierCount}
					expanded={groups.isExpanded(request.id)}
					onToggle={() => groups.toggle(request.id)}
				/>
			</>
		);
		const reasons = (
			<div className="grid gap-2">
				<span className="flex flex-wrap gap-1">
					{summary.reasons.length ? (
						summary.reasons.map((reason) => (
							<Badge key={reason} variant="error">
								{reason}
							</Badge>
						))
					) : (
						<Badge variant="warning">Needs you</Badge>
					)}
				</span>
				{reason && reason !== subject.trim() && (
					<Text as="p" role="label" tone="secondary" className="line-clamp-3">
						{reason}
					</Text>
				)}
			</div>
		);
		const origin = (
			<div className="grid min-w-0 gap-1 break-words">
				<OperationActor
					type={request.creatorType}
					id={request.creatorId}
					name={requestSender(row, names)}
				/>
				{summary.origin.length ? (
					<Text as="p" role="label" tone="secondary">
						{summary.origin.join(" · ")}
					</Text>
				) : workItem ? (
					<Link href={`/work/items/${workItem.id}`} className="min-h-11 py-2">
						Open linked Work
					</Link>
				) : request.caseId ? (
					<Link
						href={`/work/cases/${request.caseId}`}
						className="min-h-11 py-2"
					>
						Linked work group
					</Link>
				) : request.projectId ? (
					<Link
						href={`/work/projects/${request.projectId}`}
						className="min-h-11 py-2"
					>
						Linked project
					</Link>
				) : request.creatorSessionId ? (
					<Text as="p" role="label" tone="secondary">
						Sent from an agent session
					</Text>
				) : request.creatorType !== "system" ? (
					<Text as="p" role="label" tone="secondary">
						Origin not recorded
					</Text>
				) : null}
			</div>
		);
		return { row, title, reasons, origin };
	});
	return (
		<PageSection aria-labelledby="interaction-urgent-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="interaction-urgent-title">
						Needs you now
					</SectionTitle>
					<SectionDescription>
						Open requests where an agent is blocked, needs you to act, or is
						about to take a risky action.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<DataTable
				data={data}
				rowKey={({ row }) => row.request.id}
				scrollLabel="Requests that need you now"
				columns={[
					{
						header: "Request",
						accessor: "title",
						cellClassName: "whitespace-normal",
					},
					{
						header: "Why",
						accessor: "reasons",
						cellClassName: "whitespace-normal",
					},
					{
						header: "From",
						accessor: "origin",
						cellClassName: "whitespace-normal",
					},
				]}
				rowActions={({ row }) => requestRowActions(row)}
				rowActionsLabel={({ row }) => requestRowActionsLabel(row)}
				collectionItem={({ row, title, reasons, origin }) => (
					<li className="grid min-w-0 gap-2 px-3 py-3">
						<div className="flex items-start justify-between gap-3">
							<div className="min-w-0 break-words">{title}</div>
							<RequestRowMenu row={row} />
						</div>
						{reasons}
						{origin}
					</li>
				)}
			/>
		</PageSection>
	);
}
