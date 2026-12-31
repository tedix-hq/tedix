import { Warning } from "@phosphor-icons/react";
import { germanCopy } from "@/shared/os-copy-de";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	OrgGraphHealthReportOutput,
	WorkGraphHealthReportOutput,
	WorkGraphNamingIssue,
} from "@tedix/api-contract/schemas/work-graph-health";
import { canAccessAdminSection } from "@/components/admin-layout";
import { Button } from "@/components/kumo/button";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	orgGraphHealthQueryOptions,
	workGraphHealthQueryOptions,
} from "@/lib/query-options/work";
import { osQueryKeys } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { workRefreshOptions } from "@/lib/work-refresh";

const LINKS_PER_ISSUE = 3;

const NAMING_LABELS: Record<WorkGraphNamingIssue, string> = {
	empty_title: "Tasks without a title",
	overlong_title: "Tasks with a very long title",
	tier_violation: "Tasks at the wrong level",
	orphan_project: "Orphaned tasks: their project is gone",
	unlinked_project: "Tasks not linked to a project",
	unfiled_project_match: "Tasks that could belong to a project",
	orphan_parent: "Orphaned tasks: their parent is gone",
};

type IssueLink = { id: string; label: string };
export type WorkGraphIssue = {
	key: string;
	label: string;
	count: number;
	links: IssueLink[];
};

const workItemHref = (id: string) => `/work/items/${encodeURIComponent(id)}`;

/** Groups the report's findings by what is wrong; a healthy report gives none. */
function workGraphIssues(report: WorkGraphHealthReportOutput) {
	const issues: WorkGraphIssue[] = [];
	if (report.idleAccepted.length) {
		issues.push({
			key: "stale",
			label: germanCopy(
				"Stale tasks: accepted but quiet",
				"Angenommene Aufgaben ohne Fortschritt",
			),
			count: report.counts.idleAccepted,
			links: report.idleAccepted.map((finding) => ({
				id: finding.workItemId,
				label: `${finding.title} (${Math.round(finding.idleDays)} ${Math.round(finding.idleDays) === 1 ? germanCopy("day quiet", "Tag ohne Aktivität") : germanCopy("days quiet", "Tage ohne Aktivität")})`,
			})),
		});
	}
	const naming = new Map<WorkGraphNamingIssue, IssueLink[]>();
	for (const finding of report.naming) {
		const links = naming.get(finding.issue) ?? [];
		links.push({ id: finding.workItemId, label: finding.detail });
		naming.set(finding.issue, links);
	}
	for (const [issue, links] of naming) {
		issues.push({
			key: `naming:${issue}`,
			label: NAMING_LABELS[issue],
			count: links.length,
			links,
		});
	}
	if (report.duplicates.length) {
		issues.push({
			key: "duplicates",
			label: germanCopy(
				"Likely duplicate tasks",
				"Vermutlich doppelte Aufgaben",
			),
			count: report.counts.duplicateClusters,
			links: report.duplicates.map((cluster) => ({
				id: cluster.canonicalWorkItemId,
				label: `${cluster.normalizedTitle} (${cluster.duplicateWorkItemIds.length + 1} ${germanCopy("copies", "Einträge")})`,
			})),
		});
	}
	if (report.expiredAttempts.length) {
		issues.push({
			key: "expired",
			label: germanCopy(
				"Runs that stopped reporting",
				"Ausführungen ohne weitere Rückmeldung",
			),
			count: report.counts.expiredAttempts,
			links: report.expiredAttempts.map((finding) => ({
				id: finding.workItemId,
				label: `${germanCopy("Task", "Aufgabe")} ${finding.workItemId.slice(0, 8)}`,
			})),
		});
	}
	return issues;
}

function IssueList({ issues }: { issues: WorkGraphIssue[] }) {
	return (
		<ul
			aria-label={germanCopy("Work graph issues", "Probleme bei Aufgaben")}
			className="m-0 grid list-none divide-y divide-kumo-hairline p-0"
		>
			{issues.map((issue) => (
				<li key={issue.key} className="grid min-w-0 gap-1 px-4 py-2.5">
					<Text as="span" role="caption" tone="secondary">
						{issue.label}: {issue.count}
					</Text>
					<ul className="grid min-w-0 gap-0.5">
						{issue.links.slice(0, LINKS_PER_ISSUE).map((link) => (
							<li key={link.id} className="min-w-0">
								<Link
									variant="record"
									href={workItemHref(link.id)}
									className="block max-w-full min-w-0 whitespace-normal wrap-anywhere"
								>
									{link.label}
								</Link>
							</li>
						))}
						{issue.count > LINKS_PER_ISSUE && (
							<li>
								<Text as="span" role="caption" tone="secondary">
									{germanCopy("and", "und")} {issue.count - LINKS_PER_ISSUE}{" "}
									{germanCopy("more", "weitere")}
								</Text>
							</li>
						)}
					</ul>
				</li>
			))}
		</ul>
	);
}

function BlockerRanking({
	blockers,
}: {
	blockers: OrgGraphHealthReportOutput["rootBlockers"];
}) {
	return (
		<LayerCard
			render={
				<section
					aria-label={germanCopy("Top blockers", "Größte Hindernisse")}
				/>
			}
		>
			<LayerCardSecondary>
				<Text as="h2" role="label" weight="semibold" tone="strong">
					{germanCopy(
						"Holding up the most work",
						"Was die meisten Aufgaben aufhält",
					)}
				</Text>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				<ol className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
					{blockers.map((blocker) => (
						<li
							key={blocker.id}
							className="flex min-w-0 items-baseline justify-between gap-3 px-4 py-2.5"
						>
							<Link
								variant="record"
								href={workItemHref(blocker.id)}
								className="block min-w-0 whitespace-normal wrap-anywhere"
							>
								{blocker.title}
							</Link>
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="shrink-0"
							>
								{blocker.downstreamBlockedCount}{" "}
								{germanCopy("blocked", "blockiert")}
							</Text>
						</li>
					))}
				</ol>
			</LayerCardPrimary>
		</LayerCard>
	);
}

export function WorkGraphHealth() {
	const client = useQueryClient();
	const context = useOsOperationalContext();
	const isAdmin = context.data?.authority
		? canAccessAdminSection(context.data.authority)
		: false;
	const health = useQuery({
		...workGraphHealthQueryOptions(),
		...workRefreshOptions,
	});
	const blockers = useQuery({
		...orgGraphHealthQueryOptions(),
		...workRefreshOptions,
	});
	const steward = useMutation({
		mutationFn: () =>
			osApi.workItems.runWorkGraphSteward({
				apply: true,
				reason: "Run from the Work graph health banner",
			}),
		onSuccess: () =>
			Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.workGraphHealth() }),
				client.invalidateQueries({ queryKey: osQueryKeys.orgGraphHealth() }),
			]),
	});

	const issues = health.data ? workGraphIssues(health.data) : [];
	const topBlockers = blockers.data?.rootBlockers ?? [];
	if (
		!issues.length &&
		!topBlockers.length &&
		!steward.data &&
		!steward.isError
	)
		return null;
	const total = issues.reduce((sum, issue) => sum + issue.count, 0);

	return (
		<section
			aria-label={germanCopy("Work graph health", "Aufgaben prüfen")}
			className="grid min-w-0 gap-3"
		>
			{issues.length > 0 && (
				<LayerCard>
					<LayerCardSecondary className="flex flex-wrap items-center justify-between gap-2">
						<span className="flex items-center gap-2">
							<Warning
								aria-hidden
								size={16}
								weight="fill"
								className="text-kumo-warning"
							/>
							<Text as="h2" role="label" weight="semibold" tone="strong">
								{total}{" "}
								{total === 1
									? germanCopy("problem", "Problem")
									: germanCopy("problems", "Probleme")}{" "}
								{germanCopy("in your work", "bei deinen Aufgaben")}
							</Text>
						</span>
						{isAdmin ? (
							<Button
								variant="outline"
								size="sm"
								loading={steward.isPending}
								onClick={() => steward.mutate()}
							>
								{germanCopy("Tidy up", "Aufräumen")}
							</Button>
						) : null}
					</LayerCardSecondary>
					<LayerCardPrimary className="p-0">
						<IssueList issues={issues} />
					</LayerCardPrimary>
				</LayerCard>
			)}
			{steward.isError && (
				<Text role="body" tone="error" aria-live="polite">
					{errorMessage(steward.error, "Could not tidy up. Try again.")}
				</Text>
			)}
			{steward.data && (
				<Text role="caption" tone="secondary" aria-live="polite">
					Tidied up: linked {steward.data.actions.linkedDuplicateRelations}{" "}
					duplicates and flagged{" "}
					{steward.data.actions.flaggedNaming +
						steward.data.actions.flaggedExpiredAttempts}{" "}
					tasks.
				</Text>
			)}
			{topBlockers.length > 0 && <BlockerRanking blockers={topBlockers} />}
		</section>
	);
}
