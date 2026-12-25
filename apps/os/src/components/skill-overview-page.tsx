import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	SkillFeedbackSection,
	SkillUsesSection,
} from "@/components/skill-overview-metadata";
import {
	SkillMetricsSection,
	SkillRetrievalOutcomes,
} from "@/components/skill-overview-metrics";
import { SkillRecentRuns } from "@/components/skill-overview-recent-runs";
import { SkillTypicalRun } from "@/components/skill-typical-run";
import { SkillToolPermissions } from "@/components/skill-tool-permissions";
import { useOsFormattingPreferences } from "@/lib/format";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";

export function SkillOverviewPage() {
	useOsFormattingPreferences();
	const { skillId } = useParams({ from: "/_session/_tenant/skills/$skillId" });
	const detail = useQuery(skillDetailQueryOptions(skillId));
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
			<SkillMetricsSection skillId={skillId} />
			<SkillTypicalRun skill={skill} />
			<SkillRetrievalOutcomes skillId={skillId} />
			<SkillRecentRuns skillId={skillId} />
			<SkillUsesSection skill={skill} />
			{skill.files?.["scripts/workflow.ts"] && (
				<SkillToolPermissions key={skill.id} skill={skill} />
			)}
			<SkillFeedbackSection
				successCount={skill.successCount}
				failureCount={skill.failureCount}
			/>
		</div>
	);
}
