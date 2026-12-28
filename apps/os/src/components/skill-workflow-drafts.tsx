// Draft → test → adopt → roll back for a skill's automation, in the
// console. Every step calls the same API procedures the MCP tools use
// (skills.proposeWorkflowImprovement, skills.runWorkflow with certification,
// skills.activateWorkflowImprovement); nothing here decides on its own.
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
} from "@/components/kumo/card";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import {
	type DraftSeed,
	SkillWorkflowDraftDialog,
	WORKFLOW_FILE,
} from "@/components/skill-draft-dialog";
import {
	ImprovementHistoryRow,
	SkillWorkflowDraftRow,
} from "@/components/skill-draft-row";
import { osApi } from "@/lib/api";
import {
	skillDetailQueryOptions,
	skillWorkflowDraftsQueryOptions,
} from "@/lib/query-options/skills";
import { useCanManageTedis } from "@/lib/tedi-permissions";

/**
 * Every draft of one skill, adopted or not. Read only for people who may
 * change the skill; everyone else gets an idle query.
 */
export function useSkillWorkflowDrafts(skillId: string) {
	const canManage = useCanManageTedis();
	const options = skillWorkflowDraftsQueryOptions(skillId);
	return useInfiniteQuery({
		queryKey: options.queryKey,
		queryFn: ({ pageParam }) =>
			osApi.skills.listByOrg({
				improvementsOf: skillId,
				limit: 100,
				offset: pageParam,
			}),
		initialPageParam: 0,
		getNextPageParam: (last, pages) => {
			const loaded = pages.reduce((n, page) => n + page.entries.length, 0);
			return last.entries.length > 0 && loaded < last.total
				? loaded
				: undefined;
		},
		enabled: canManage,
	});
}

/** Drafts waiting for a test or a decision. Owner/admin controls only. */
export function SkillWorkflowDrafts({ skillId }: { skillId: string }) {
	const canManage = useCanManageTedis();
	const detail = useQuery(skillDetailQueryOptions(skillId));
	const drafts = useSkillWorkflowDrafts(skillId);
	const entries = drafts.data?.pages.flatMap((page) => page.entries) ?? [];
	const adopted = entries
		.filter((entry) => entry.improvementAdoption)
		.sort(
			(a, b) =>
				b.improvementAdoption!.activatedIntoRevision -
				a.improvementAdoption!.activatedIntoRevision,
		);
	const waiting = entries.filter(
		(entry) => !entry.improvementAdoption && entry.lifecycleState === "draft",
	);
	const abandoned = entries.filter(
		(entry) => !entry.improvementAdoption && entry.lifecycleState !== "draft",
	);
	const [seed, setSeed] = useState<DraftSeed | null>(null);
	const [activated, setActivated] = useState<{
		revision: number;
		title: string;
	} | null>(null);
	const baseline = detail.data?.entry ?? null;
	const executable = Boolean(baseline?.files?.[WORKFLOW_FILE]);
	if (!canManage || !baseline || !executable) return null;
	return (
		<Card
			role="region"
			aria-labelledby="skill-workflow-drafts-title"
			data-skill-workflow-drafts
		>
			<CardHeader>
				<Text
					as="h3"
					id="skill-workflow-drafts-title"
					weight="semibold"
					className="m-0"
				>
					Drafts
				</Text>
				<CardDescription>
					Try a change without touching the current version. Once its test
					passes, adopt it as version {baseline.revision + 1}.
				</CardDescription>
				<CardAction>
					<Button
						size="sm"
						variant="outline"
						onClick={() =>
							setSeed({
								content: baseline.content,
								workflow: baseline.files?.[WORKFLOW_FILE] ?? "",
								reason: "",
							})
						}
					>
						New draft
					</Button>
				</CardAction>
			</CardHeader>
			<CardContent className="grid gap-3">
				{drafts.isError ? (
					<LoadError
						title="Drafts could not be read"
						error={drafts.error}
						onRetry={() => void drafts.refetch()}
						retrying={drafts.isFetching}
					/>
				) : null}
				{activated ? (
					<Alert variant="info">
						<AlertTitle>
							Adopted: version {activated.revision} is now in use
						</AlertTitle>
						<AlertDescription>
							The previous version stays in the list below, where you can make
							it current again.
						</AlertDescription>
					</Alert>
				) : null}
				{drafts.isSuccess && waiting.length === 0 ? (
					<Text role="label" tone="secondary" className="m-0">
						{entries.length === 0 ? "No drafts yet." : "No drafts are waiting."}
					</Text>
				) : null}
				{waiting.map((draft) => (
					<SkillWorkflowDraftRow
						key={draft.id}
						draft={draft}
						baseline={baseline}
						onActivated={(revision) =>
							setActivated({ revision, title: draft.title })
						}
					/>
				))}
				{adopted.length + abandoned.length > 0 ? (
					<Collapsible>
						<CollapsibleDefaultTrigger>
							Earlier drafts ({adopted.length + abandoned.length})
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<div className="grid gap-3">
								{[...adopted, ...abandoned].map((entry) => (
									<ImprovementHistoryRow key={entry.id} entry={entry} />
								))}
							</div>
						</CollapsibleDefaultContent>
					</Collapsible>
				) : null}
				{drafts.hasNextPage ? (
					<Button
						variant="outline"
						disabled={drafts.isFetchingNextPage}
						onClick={() => void drafts.fetchNextPage()}
					>
						Show more drafts
					</Button>
				) : null}
				{seed ? (
					<SkillWorkflowDraftDialog
						baseline={baseline}
						seed={seed}
						close={() => setSeed(null)}
					/>
				) : null}
			</CardContent>
		</Card>
	);
}
