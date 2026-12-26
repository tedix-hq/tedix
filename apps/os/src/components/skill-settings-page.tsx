import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { Grid } from "@/components/kumo/grid";
import { ListSkeleton } from "@/components/list-skeleton";
import { SkillSchedulePage } from "@/components/skill-schedule-page";
import {
	SkillConnectionsSection,
	SkillInputsSection,
	SkillOwnerSection,
	SkillUsedBySection,
} from "@/components/skill-settings-sections";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";

export function SkillSettingsPage() {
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
		<Grid gap="none" className="gap-tedix-section">
			<SkillSchedulePage skill={skill} />
			<SkillOwnerSection skill={skill} />
			<SkillUsedBySection usedBy={detail.data?.usedBy ?? []} />
			<SkillConnectionsSection skill={skill} />
			<SkillInputsSection skill={skill} />
		</Grid>
	);
}
