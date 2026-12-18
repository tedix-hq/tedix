import { useQuery } from "@tanstack/react-query";
import type {
	GovernanceControlStatus,
	GovernanceOverview as GovernanceOverviewData,
} from "@tedix/api-contract/contracts/governance";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

const STATUS: Record<
	GovernanceControlStatus,
	{ label: string; variant: "success" | "info" | "warning" | "error" }
> = {
	enforced: { label: "Enforced", variant: "success" },
	bounded: { label: "Bounded", variant: "info" },
	declared_unenforced: { label: "Declared, not enforced", variant: "warning" },
	ungoverned: { label: "Ungoverned", variant: "error" },
};

const listOrDash = (items: string[]) =>
	items.length > 0 ? items.join(", ") : "—";

const cell = "whitespace-normal align-top";

/**
 * Read-only "Who decides what": the organization's decision-rights table,
 * each tedi's live governance state and the latest governance events. Gap
 * details the API hides from agent callers arrive as "restricted" and are
 * shown as sent.
 */
export function GovernanceOverview() {
	const overview = useQuery(osQuery.governance.overview.queryOptions());
	const data = overview.data;
	return (
		<section
			aria-label="Who decides what"
			className="grid gap-2 border-t border-kumo-hairline px-4 py-3"
		>
			<Text as="h3" role="section" weight="semibold" tone="strong">
				Who decides what
			</Text>
			<Text as="p" className="m-0" role="label" tone="secondary">
				Who can decide and who can propose changes in each area of your
				organization's AI work, and whether Tedix enforces it.
			</Text>
			{overview.isPending ? (
				<div aria-busy="true" aria-label="Loading governance overview">
					<ListSkeleton rows={4} rowClassName="h-10" />
				</div>
			) : overview.isError || !data ? (
				<LoadError
					title="The governance overview could not be loaded"
					error={overview.error}
					onRetry={() => void overview.refetch()}
					retrying={overview.isFetching}
				/>
			) : (
				<OverviewBody data={data} />
			)}
		</section>
	);
}

function OverviewBody({ data }: { data: GovernanceOverviewData }) {
	return (
		<>
			{data.doctrine ? (
				<Text as="p" className="m-0" role="label" tone="secondary">
					{data.doctrine}
				</Text>
			) : null}
			<Table aria-label="Decision rights" scrollLabel="Decision rights table">
				<TableHeader>
					<TableRow>
						<TableHead>Area</TableHead>
						<TableHead>Covers</TableHead>
						<TableHead>Decides</TableHead>
						<TableHead>Proposes</TableHead>
						<TableHead>How it is enforced</TableHead>
						<TableHead>Enforced by</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{data.decisionRights.map((row) =>
						row.controls.length === 0 ? (
							<TableRow key={row.domain}>
								<TableHead scope="row" className={cell} title={row.question}>
									{row.title}
								</TableHead>
								<TableCell className={cell} colSpan={5}>
									No controls recorded.
								</TableCell>
							</TableRow>
						) : (
							row.controls.map((control, index) => (
								<TableRow key={`${row.domain}:${index}`}>
									{index === 0 ? (
										<TableHead
											scope="row"
											rowSpan={row.controls.length}
											className={cell}
											title={row.question}
										>
											{row.title}
										</TableHead>
									) : null}
									<TableCell className={cell}>
										{control.surface}
										{control.notes ? (
											<span className="block text-kumo-subtle">
												{control.notes}
											</span>
										) : null}
									</TableCell>
									<TableCell className={cell}>
										{listOrDash(control.decide)}
									</TableCell>
									<TableCell className={cell}>
										{listOrDash(control.propose)}
									</TableCell>
									<TableCell className={cell}>
										<Badge variant={STATUS[control.status].variant}>
											{STATUS[control.status].label}
										</Badge>
									</TableCell>
									<TableCell className={`${cell} break-all font-mono`}>
										{control.enforcedBy ?? "—"}
									</TableCell>
								</TableRow>
							))
						),
					)}
				</TableBody>
			</Table>

			<Text as="h4" role="label" weight="semibold" tone="strong">
				Tedis
			</Text>
			{data.tedis.length === 0 ? (
				<Text as="p" className="m-0" role="label" tone="secondary">
					No tedis yet.
				</Text>
			) : (
				<ul aria-label="Tedi governance" className="m-0 grid list-none p-0">
					{data.tedis.map((tedi) => (
						<li
							key={tedi.tediId}
							className="grid gap-1 border-b border-kumo-hairline py-2 last:border-b-0"
						>
							<span className="text-kumo-default type-tedix-control">
								{tedi.name}
							</span>
							<span className="text-kumo-subtle type-tedix-label">
								{tedi.objectives.activeTotal} autonomy gates ·{" "}
								{tedi.pendingApprovals} pending approvals ·{" "}
								{tedi.reviewFlaggedSkills} skills flagged for review ·{" "}
								{tedi.cronExecutions24h.failures} of{" "}
								{tedi.cronExecutions24h.fires} scheduled runs failed in 24h
							</span>
						</li>
					))}
				</ul>
			)}
			{data.tedisTruncated ? (
				<Text as="p" className="m-0" role="label" tone="secondary">
					Showing {data.tedis.length} of {data.tediTotal} tedis.
				</Text>
			) : null}

			<Text as="h4" role="label" weight="semibold" tone="strong">
				Recent governance events
			</Text>
			{data.recentEvents.length === 0 ? (
				<Text as="p" className="m-0" role="label" tone="secondary">
					No governance events recorded yet.
				</Text>
			) : (
				<ul
					aria-label="Recent governance events"
					className="m-0 grid list-none p-0"
				>
					{data.recentEvents.map((event, index) => (
						<li
							key={`${event.at}:${index}`}
							className="flex min-w-0 items-baseline gap-2 border-b border-kumo-hairline py-2 last:border-b-0"
						>
							<span className="min-w-0 flex-1 text-kumo-default type-tedix-control">
								{event.summary}
							</span>
							<time
								dateTime={event.at}
								className="shrink-0 text-kumo-subtle type-tedix-label"
							>
								{absoluteTime(event.at)}
							</time>
						</li>
					))}
				</ul>
			)}
			{data.eventCoverage.notRecorded.length > 0 ? (
				<Text as="p" className="m-0" role="label" tone="secondary">
					Not recorded in this feed: {data.eventCoverage.notRecorded.join("; ")}
					.
				</Text>
			) : null}
		</>
	);
}
