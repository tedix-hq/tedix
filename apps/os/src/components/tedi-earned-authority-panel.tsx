import { ShieldCheck } from "@phosphor-icons/react";
import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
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
import { Progress } from "@/components/kumo/progress";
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
	deriveObservedPromotionGaps,
	ENTRUSTMENT_LEVEL_LABELS,
	ENTRUSTMENT_STATUS_VARIANTS,
	sortEntrustments,
	type Entrustment,
} from "./tedi-entrustment";

type ValidatedExperience = DelegationProfile["validatedExperience"];

function standingVariant(
	standing: ValidatedExperience["standing"],
): BadgeVariant {
	if (standing === "blocked") return "error";
	if (standing === "contested") return "warning";
	return "success";
}

/**
 * Descriptive career progress. Points explain
 * evidence breadth and authorize nothing, so the caption says exactly that
 * rather than letting a filled bar imply a granted power.
 */
function ValidatedExperienceMeter({
	experience,
}: {
	experience: ValidatedExperience;
}) {
	useOsFormattingPreferences();
	const filled = Math.max(
		0,
		Math.min(100, Math.round((experience.points / experience.maxPoints) * 100)),
	);
	return (
		<Surface className="grid gap-1.5 px-3 py-2.5">
			<span className="flex flex-wrap items-baseline justify-between gap-2">
				<Text
					as="span"
					role="body"
					tone="strong"
					weight="semibold"
					className="tabular-nums"
				>
					{formatCount(experience.points)}
					<span className="font-normal text-kumo-subtle">
						{" / "}
						{formatCount(experience.maxPoints)} validated experience
					</span>
				</Text>
				<Badge variant={standingVariant(experience.standing)}>
					{sentenceCase(experience.standing)}
				</Badge>
			</span>
			<Progress
				value={filled}
				aria-label="Validated experience"
				data-filled={filled}
			/>
			<Text as="span" role="label" tone="secondary">
				Points show how much checked work there is. They never grant a
				permission by themselves.
				{experience.truncated ? " Only the most recent work is counted." : ""}
			</Text>
		</Surface>
	);
}

/**
 * Expiry and next-review are FUTURE instants, so they are rendered absolutely.
 * `relativeTime` is a past-tense dialect — its "just now" cutoff swallows every
 * negative delta, which rendered a review a month out as "just now" and told an
 * operator that a live grant was already due.
 */
function EntrustmentRow({ entrustment }: { entrustment: Entrustment }) {
	useOsFormattingPreferences();
	const scope = entrustment.scope;
	const activity = entrustment.activity;
	return (
		<Surface
			data-status={entrustment.effectiveStatus}
			className="grid min-w-0 gap-1 px-3 py-2.5"
			render={<li />}
		>
			<span className="flex flex-wrap items-center gap-1.5">
				<Badge
					variant={ENTRUSTMENT_STATUS_VARIANTS[entrustment.effectiveStatus]}
				>
					{sentenceCase(entrustment.effectiveStatus)}
				</Badge>
				<Badge variant="outline">
					{ENTRUSTMENT_LEVEL_LABELS[entrustment.level]}
				</Badge>
			</span>
			<Text
				as="strong"
				role="body"
				tone="strong"
				weight="medium"
				className="truncate"
			>
				{activity.name}
			</Text>
			<Text as="span" role="label" tone="secondary">
				{activity.taskFamily} · {humanize(activity.riskLevel)} risk ·{" "}
				{formatCount(scope.actions.length)}{" "}
				{scope.actions.length === 1 ? "scoped action" : "scoped actions"} ·{" "}
				{scope.environments.join(", ")}
			</Text>
			<Text as="span" role="label" tone="secondary">
				{entrustment.expiresAt ? (
					<>
						Expires{" "}
						<time dateTime={entrustment.expiresAt}>
							{absoluteTime(entrustment.expiresAt)}
						</time>
					</>
				) : (
					"No expiry recorded"
				)}
				{" · next review "}
				<time dateTime={entrustment.nextReviewAt}>
					{absoluteTime(entrustment.nextReviewAt)}
				</time>
				{" · spend "}
				{scope.spendPermission === "policy_bound"
					? `policy-bound (${scope.budgetPolicyId})`
					: "none"}
			</Text>
			<Collapsible>
				<CollapsibleDefaultTrigger>
					Exact authority scope
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent keepMounted>
					<dl className="m-0 mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
						<dt>
							<Text as="span" role="label" tone="secondary">
								Actions
							</Text>
						</dt>
						<dd className="m-0 break-words">
							<Text as="span" role="label" tone="secondary">
								{scope.actions.join(", ")}
							</Text>
						</dd>
						<dt>
							<Text as="span" role="label" tone="secondary">
								Tools
							</Text>
						</dt>
						<dd className="m-0 break-words">
							<Text as="span" role="label" tone="secondary">
								{scope.toolIds.length > 0 ? scope.toolIds.join(", ") : "None"}
							</Text>
						</dd>
						<dt>
							<Text as="span" role="label" tone="secondary">
								Environments
							</Text>
						</dt>
						<dd className="m-0">
							<Text as="span" role="label" tone="secondary">
								{scope.environments.join(", ")}
							</Text>
						</dd>
						<dt>
							<Text as="span" role="label" tone="secondary">
								Constraints
							</Text>
						</dt>
						<dd className="m-0 break-all">
							<Text as="span" role="label" tone="secondary">
								{Object.keys(scope.constraints).length > 0
									? JSON.stringify(scope.constraints)
									: "None"}
							</Text>
						</dd>
					</dl>
				</CollapsibleDefaultContent>
			</Collapsible>
		</Surface>
	);
}

function PromotionGaps({ gaps }: { gaps: readonly string[] }) {
	useOsFormattingPreferences();
	if (gaps.length === 0) {
		return (
			<Alert variant="info">
				<AlertTitle>Nothing missing that we can see</AlertTitle>
				<AlertDescription>
					Each new permission is still checked task by task before it is
					granted. This page never grants one by itself.
				</AlertDescription>
			</Alert>
		);
	}
	return (
		<Alert variant="warning">
			<AlertTitle>
				{formatCount(gaps.length)} {gaps.length === 1 ? "thing" : "things"}{" "}
				needed to earn more
			</AlertTitle>
			<AlertDescription>
				<ul className="m-0 list-disc pl-4">
					{gaps.map((gap) => (
						<li key={gap}>{gap}</li>
					))}
				</ul>
			</AlertDescription>
		</Alert>
	);
}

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
									<Badge variant="info">Granted by owner</Badge>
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
