import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { skillInstructionBody } from "@tedix/api-contract/utils/skill-frontmatter";
import { DetailUnavailable } from "@/components/detail-unavailable";
import {
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { SkillOverviewEditor } from "@/components/skill-overview-editor";
import { SkillUsesSection } from "@/components/skill-overview-metadata";
import {
	SkillMetricsSection,
	SkillRetrievalOutcomes,
} from "@/components/skill-overview-metrics";
import { SkillRecentRuns } from "@/components/skill-overview-recent-runs";
import { SkillTypicalRun } from "@/components/skill-typical-run";
import { SkillToolPermissions } from "@/components/skill-tool-permissions";
import { useOsFormattingPreferences } from "@/lib/format";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";
import { useCanManageTedis } from "@/lib/tedi-permissions";

export function SkillOverviewPage() {
	useOsFormattingPreferences();
	const { skillId } = useParams({ from: "/_session/_tenant/skills/$skillId" });
	const detail = useQuery(skillDetailQueryOptions(skillId));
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
				<Text role="body" className="m-0 whitespace-pre-wrap">
					{skillInstructionBody(skill.content)}
				</Text>
			</PageSection>
			<SkillMetricsSection skillId={skillId} />
			<SkillTypicalRun skill={skill} />
			<SkillRetrievalOutcomes skillId={skillId} />
			<SkillRecentRuns skillId={skillId} />
			<SkillUsesSection skill={skill} />
			{skill.files?.["scripts/workflow.ts"] && (
				<SkillToolPermissions key={skill.id} skill={skill} />
			)}
		</div>
	);
}
