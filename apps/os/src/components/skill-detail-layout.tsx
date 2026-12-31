import { useQuery } from "@tanstack/react-query";
import { Outlet, useParams, useRouterState } from "@tanstack/react-router";
import { skillInstructionBody } from "@tedix/api-contract/utils/skill-frontmatter";
import { DetailLayout } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { SkillActionDialogs } from "@/components/skill-action-dialogs";
import { SkillActionFeedback } from "@/components/skill-action-feedback";
import { SkillActionMenu } from "@/components/skill-action-menu";
import {
	SkillDetailSummary,
	SkillDetailUnavailable,
	SkillDraftAlert,
	SkillStatusLine,
	useSkillDetailHeader,
} from "@/components/skill-detail-header";
import { skillBack } from "@/components/skill-detail-params";
import { SkillDetailPending } from "@/components/skill-detail-pending";
import {
	activeSkillTab,
	SkillDetailTabs,
} from "@/components/skill-detail-tabs";
import { SkillPrimaryAction } from "@/components/skill-primary-action";
import { RunAgainContext } from "@/components/skill-run-again-context";
import { useSkillActions } from "@/components/use-skill-actions";
import { useSkillsWebMcpTools } from "@/components/use-skills-webmcp";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";

export function SkillDetailLayout() {
	const { skillId } = useParams({ from: "/_session/_tenant/skills/$skillId" });
	useSkillsWebMcpTools(skillId);
	const pathname = useRouterState({
		select: (state) => state.location.pathname,
	});
	const detail = useQuery(skillDetailQueryOptions(skillId));
	const skill = detail.data?.entry;
	const activeTab = activeSkillTab(pathname);
	const header = useSkillDetailHeader(skillId, skill);
	const actions = useSkillActions({
		skillId,
		skill,
		usedBy: detail.data?.usedBy,
		draft: header.draft,
		isDraft: header.isDraft,
		isOwnerOrAdmin: header.isOwnerOrAdmin,
		canTurnBackOn: Boolean(header.canTurnBackOn),
	});

	if (!skill) {
		if (detail.isPending) return <SkillDetailPending />;
		return <SkillDetailUnavailable detail={detail} />;
	}
	const description = skill.description?.trim();
	const instructionBody = skillInstructionBody(skill.content).trim();

	return (
		<DetailLayout
			back={skillBack}
			title={skill.title}
			description={
				description && description !== instructionBody
					? description
					: (skill.summary ?? "Reusable procedure")
			}
			status={header.status && <SkillStatusLine status={header.status} />}
			actions={<SkillPrimaryAction actions={actions} />}
			menuLabel="More skill actions"
			menu={
				actions.hasMenu ? (
					<SkillActionMenu skill={skill} actions={actions} />
				) : undefined
			}
			tabs={<SkillDetailTabs skillId={skillId} activeTab={activeTab} />}
			summary={
				<SkillDetailSummary
					skill={skill}
					owner={header.owner}
					nextRun={header.nextRun}
					pausedTediName={header.pausedTediName}
				/>
			}
		>
			{header.draft ? <SkillDraftAlert draft={header.draft} /> : null}
			{/* Says why Run now is disabled where a phone shows it too. */}
			{header.role &&
			actions.executable &&
			!actions.canRun &&
			skill.lifecycleState !== "archived" ? (
				<Text as="p" tone="secondary" className="m-0">
					To run this skill, ask an organization owner or admin.
				</Text>
			) : null}
			<SkillActionFeedback actions={actions} />
			<RunAgainContext.Provider
				value={actions.executable && actions.canRun ? actions.runAgain : null}
			>
				<Outlet />
			</RunAgainContext.Provider>
			<SkillActionDialogs skill={skill} actions={actions} />
		</DetailLayout>
	);
}
