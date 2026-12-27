import { ShieldCheck } from "@phosphor-icons/react";
import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	formatCount,
	humanize,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { DelegationYieldPanel } from "./delegation-yield-panel";
import {
	EntrustmentRow,
	PromotionGaps,
	ValidatedExperienceMeter,
} from "./tedi-earned-authority-details";
import {
	deriveObservedPromotionGaps,
	ENTRUSTMENT_LEVEL_LABELS,
	sortEntrustments,
} from "./tedi-entrustment";

function EntrustmentsEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<ShieldCheck size={20} />
				</EmptyMedia>
				<EmptyTitle>No permissions earned yet</EmptyTitle>
				<EmptyDescription>
					A role or stage does not let this tedi do anything by itself. It earns
					a permission for a task once its work on that task has been checked.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

/** The whole earned-authority body, given an already-loaded profile. */
export function EarnedAuthorityPanel({
	profile,
}: {
	profile: DelegationProfile;
}) {
	useOsFormattingPreferences();
	const experience = profile.validatedExperience;
	const entrustments = sortEntrustments(profile.entrustments);
	const active = entrustments.filter(
		(entry) => entry.effectiveStatus === "active",
	).length;
	const gaps = deriveObservedPromotionGaps(profile);
	return (
		<>
			<MetricGrid
				appearance="bounded"
				aria-label="Track record summary"
				columns={4}
			>
				<MetricItem
					emphasis="dialog"
					label="Stage"
					value={
						profile.activeRole
							? sentenceCase(profile.activeRole.careerStage)
							: "Not assigned"
					}
					description={profile.activeRole?.roleName ?? "No role"}
				/>
				<MetricItem
					emphasis="dialog"
					label="Permissions in use"
					value={formatCount(active)}
					description={`${formatCount(entrustments.length)} in total`}
				/>
				<MetricItem
					emphasis="dialog"
					label="Work counted"
					value={formatCount(experience.creditedOpportunities)}
					description={`${formatCount(experience.negativeOpportunities)} with problems`}
				/>
				<MetricItem
					emphasis="dialog"
					label="Kinds of task"
					value={formatCount(experience.taskFamilies.length)}
					description={`${formatCount(experience.observationsEvaluated)} checks`}
				/>
			</MetricGrid>

			<ValidatedExperienceMeter experience={experience} />
			<DelegationYieldPanel delegationYield={profile.delegationYield} />

			<div className="grid min-w-0 gap-1.5">
				<Text as="span" role="label" tone="secondary">
					Earned permissions, by task
				</Text>
				{entrustments.length === 0 && profile.ownerGrants.length === 0 ? (
					<EntrustmentsEmpty />
				) : (
					<ul className="m-0 grid list-none gap-1.5 p-0">
						{entrustments.map((entrustment) => (
							<EntrustmentRow key={entrustment.id} entrustment={entrustment} />
						))}
						{profile.ownerGrants.map((grant) => (
							<Surface
								key={grant.activity.id}
								className="grid min-w-0 gap-1 px-3 py-2.5"
								render={<li />}
							>
								<span className="flex flex-wrap items-center gap-1.5">
									<Badge variant="info">Turned on by owner</Badge>
									<Badge variant="outline">
										{ENTRUSTMENT_LEVEL_LABELS[grant.level]}
									</Badge>
								</span>
								<Text
									as="strong"
									role="body"
									tone="strong"
									weight="medium"
									className="truncate"
								>
									{grant.activity.name}
								</Text>
								<Text as="span" role="label" tone="secondary">
									{grant.activity.taskFamily} ·{" "}
									{humanize(grant.activity.riskLevel)} risk · turned on by an
									owner before it was earned
								</Text>
							</Surface>
						))}
					</ul>
				)}
			</div>

			<PromotionGaps gaps={gaps} />

			{profile.roleHistory.length > 1 && (
				<Surface className="px-3 py-2">
					<Collapsible>
						<CollapsibleDefaultTrigger>
							{formatCount(profile.roleHistory.length)} role assignments on
							record
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent keepMounted>
							<ul className="m-0 mt-2 grid list-none gap-1 border-kumo-hairline border-t p-0 pt-2">
								{profile.roleHistory.map((role) => (
									<Text as="li" role="label" tone="secondary" key={role.id}>
										<span className="text-kumo-default">{role.roleName}</span>
										{" · "}
										{sentenceCase(role.careerStage)} · {humanize(role.status)} ·
										assigned{" "}
										<time
											dateTime={role.assignedAt}
											title={absoluteTime(role.assignedAt)}
										>
											{relativeTime(role.assignedAt)}
										</time>
									</Text>
								))}
							</ul>
						</CollapsibleDefaultContent>
					</Collapsible>
				</Surface>
			)}
		</>
	);
}
