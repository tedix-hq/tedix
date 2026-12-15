import { ListSkeleton } from "@/components/list-skeleton";
import type { ProjectPortfolioEntry } from "@tedix/api-contract/contracts/projects";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import type { WorkCase } from "@tedix/api-contract/schemas/work-cases";
import { useContext, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import {
	DeleteGoalDialog,
	GoalFormDialog,
} from "@/components/work-goal-dialogs";
import { WorkEmpty } from "@/components/work-surface-primitives";
import { sentenceCase } from "@/lib/format";
import { OS_COPY } from "@/shared/os-copy";

function GoalLinks({
	label,
	items,
}: {
	label: string;
	items: readonly { id: string; title: string; href: string }[];
}) {
	return (
		<div className="grid gap-1">
			<Text as="dt" role="label" tone="secondary">
				{label}
			</Text>
			<dd className="m-0 flex flex-wrap gap-x-3 gap-y-1">
				{items.length
					? items.map((item) => (
							<Link key={item.id} variant="record" href={item.href}>
								{item.title}
							</Link>
						))
					: "None"}
			</dd>
		</div>
	);
}

type GoalDialog =
	| { kind: "create" }
	| { kind: "edit"; goal: Objective }
	| { kind: "delete"; goal: Objective };

export function GoalsOverview({
	onRetry,
	retrying,
	goals,
	projects,
	epics,
	pending = false,
	error,
	organizationId,
}: {
	onRetry?: () => unknown;
	retrying?: boolean;
	goals: readonly Objective[];
	projects: readonly ProjectPortfolioEntry[];
	epics: readonly WorkCase[];
	pending?: boolean;
	error?: unknown;
	/** Set for a member who may write goals; it shows create, edit and delete. */
	organizationId?: string;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const [dialog, setDialog] = useState<GoalDialog | null>(null);
	const canManage = Boolean(organizationId);
	// Deleting a goal retires it as failed, so retired goals stay readable here.
	const current = goals.filter((goal) => goal.status !== "failed");
	const retired = goals.filter((goal) => goal.status === "failed");
	const renderGoal = (goal: Objective) => {
		const servingProjects = projects
			.filter((row) => row.project.objectiveId === goal.id)
			.map((row) => ({
				id: row.project.id,
				title: row.project.name,
				href: `/work/projects/${row.project.id}`,
			}));
		const servingEpics = epics
			.filter((epic) => epic.objectiveId === goal.id)
			.map((epic) => ({
				id: epic.id,
				title: epic.title,
				href: `/work/cases/${epic.id}`,
			}));
		const owner =
			directory.get(`${goal.accountableOwnerType}:${goal.accountableOwnerId}`)
				?.name ??
			(goal.accountableOwnerType === "team"
				? goal.accountableOwnerId
				: "Owner name unavailable");
		return (
			<li key={goal.id} className="grid gap-3 py-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<Text as="h3" weight="semibold" className="m-0">
						{goal.title}
					</Text>
					<div className="flex items-center gap-2">
						<Badge variant={goal.status === "active" ? "success" : "outline"}>
							{sentenceCase(goal.status)}
						</Badge>
						{canManage && goal.status !== "failed" ? (
							<>
								<Button
									size="sm"
									variant="outline"
									aria-label={`Edit goal ${goal.title}`}
									onClick={() => setDialog({ kind: "edit", goal })}
								>
									Edit
								</Button>
								<Button
									size="sm"
									variant="outline"
									aria-label={`Delete goal ${goal.title}`}
									onClick={() => setDialog({ kind: "delete", goal })}
								>
									Delete
								</Button>
							</>
						) : null}
					</div>
				</div>
				<Text as="p" className="m-0 whitespace-pre-line">
					{goal.successCriteria?.trim() || "No success statement yet."}
				</Text>
				<dl className="m-0 grid gap-3 sm:grid-cols-3">
					<div>
						<Text as="dt" role="label" tone="secondary">
							Owner
						</Text>
						<dd className="m-0">{owner}</dd>
					</div>
					<GoalLinks label="Projects" items={servingProjects} />
					<GoalLinks label="Work groups" items={servingEpics} />
				</dl>
			</li>
		);
	};
	return (
		<PageSection aria-labelledby="goals-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="goals-title">
						{OS_COPY.work.objectives}
					</SectionTitle>
					<SectionDescription>
						What success means and the projects and work groups serving each
						goal.
					</SectionDescription>
				</SectionHeading>
				{canManage ? (
					<SectionActions>
						<Button size="sm" onClick={() => setDialog({ kind: "create" })}>
							New goal
						</Button>
					</SectionActions>
				) : null}
			</SectionHeader>
			{error ? (
				<LoadError
					title="Goals unavailable"
					error={error}
					onRetry={onRetry}
					retrying={retrying}
				/>
			) : pending ? (
				<div role="status" aria-busy="true" aria-label="Loading goals">
					<ListSkeleton />
				</div>
			) : goals.length === 0 ? (
				<WorkEmpty
					title="No goals yet"
					description="Goals describe the success that projects and work groups serve."
				/>
			) : (
				<>
					{current.length ? (
						<Collection
							appearance="inline"
							aria-label={OS_COPY.work.objectives}
						>
							{current.map(renderGoal)}
						</Collection>
					) : (
						<WorkEmpty
							title="No current goals"
							description="Goals describe the success that projects and work groups serve."
						/>
					)}
					{retired.length ? (
						<Collapsible data-goal-group="retired">
							<CollapsibleDefaultTrigger>
								Retired goals ({retired.length})
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<Collection appearance="inline" aria-label="Retired goals">
									{retired.map(renderGoal)}
								</Collection>
							</CollapsibleDefaultContent>
						</Collapsible>
					) : null}
				</>
			)}
			{organizationId && dialog?.kind === "create" ? (
				<GoalFormDialog
					organizationId={organizationId}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{organizationId && dialog?.kind === "edit" ? (
				<GoalFormDialog
					organizationId={organizationId}
					goal={dialog.goal}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog?.kind === "delete" ? (
				<DeleteGoalDialog goal={dialog.goal} onClose={() => setDialog(null)} />
			) : null}
		</PageSection>
	);
}
