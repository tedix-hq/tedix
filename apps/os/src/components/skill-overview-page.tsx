import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { skillInstructionBody } from "@tedix/api-contract/utils/skill-frontmatter";
import { ChatMarkdown } from "@/components/chat-markdown";
import { DetailUnavailable } from "@/components/detail-unavailable";
import {
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { ListSkeleton } from "@/components/list-skeleton";
import { SkillOverviewEditor } from "@/components/skill-overview-editor";
import { SkillUsesSection } from "@/components/skill-overview-metadata";
import {
	SkillMetricsSection,
	SkillRetrievalOutcomes,
} from "@/components/skill-overview-metrics";
import { SkillRecentRuns } from "@/components/skill-overview-recent-runs";
import { SkillCurrentFailure } from "@/components/skill-run-failure-notice";
import { SkillTypicalRun } from "@/components/skill-typical-run";
import { SkillToolPermissions } from "@/components/skill-tool-permissions";
import { useOsFormattingPreferences } from "@/lib/format";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";
import { useCanManageTedis } from "@/lib/tedi-permissions";

export function SkillOverviewPage() {
	useOsFormattingPreferences();
	const { skillId } = useParams({ from: "/_session/_tenant/skills/$skillId" });
	const detail = useQuery(skillDetailQueryOptions(skillId));
	const navigate = useNavigate();
	const canEdit = useCanManageTedis();
	const skill = detail.data?.entry;
	if (detail.isPending) return <ListSkeleton rows={6} />;
	if (detail.isError || !skill)
		return (
			<DetailUnavailable
				resource="Skill"
				error={detail.error}
				onRetry={() => detail.refetch()}
				retrying={detail.isFetching}
			/>
		);
	return (
		<div className="grid min-w-0 gap-8">
			{/* A draft already says above why it is one, failed runs included. */}
			{skill.lifecycleState === "draft" ||
			skill.lifecycleState === "archived" ? null : (
				<SkillCurrentFailure
					skillId={skillId}
					onShowFailed={() =>
						void navigate({
							to: "/skills/$skillId/runs",
							params: { skillId },
							search: { status: "failed" },
						})
					}
				/>
			)}
			<PageSection aria-labelledby="skill-overview-instructions">
				<SectionHeader>
					<SectionHeading>
						<SectionTitle id="skill-overview-instructions">
							Instructions
						</SectionTitle>
						<SectionDescription>
							The instructions a tedi follows when using this skill.
						</SectionDescription>
					</SectionHeading>
					{canEdit && skill.lifecycleState !== "archived" ? (
						<SectionActions>
							<SkillOverviewEditor key={skill.id} skill={skill} />
						</SectionActions>
					) : null}
				</SectionHeader>
				<ChatMarkdown
					content={skillInstructionBody(skill.content)}
					preserveLineBreaks
				/>
			</PageSection>
			{/* What it may touch comes before how it has done: people read it before a run. */}
			<SkillUsesSection skill={skill} />
			{skill.files?.["scripts/workflow.ts"] && (
				<SkillToolPermissions key={skill.id} skill={skill} />
			)}
			<SkillMetricsSection skillId={skillId} />
			<SkillTypicalRun skill={skill} />
			<SkillRetrievalOutcomes skillId={skillId} />
			<SkillRecentRuns skillId={skillId} />
		</div>
	);
}
