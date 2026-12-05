import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Progress } from "@/components/kumo/progress";
import { ShieldCheck } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";

import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { MetricGrid } from "@/components/kumo/metric-grid";
import { MetricTile } from "@/components/metric-tile";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	formatCount,
	humanize,
	sentenceCase,
	formatCurrencyMinorUnits,
	useOsFormattingPreferences,
} from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import { earnedDelegationProfileQueryOptions } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";

type Entrustment = DelegationProfile["entrustments"][number];
type ValidatedExperience = DelegationProfile["validatedExperience"];
type DelegationYield = DelegationProfile["delegationYield"];

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Profile-level evidence gaps that are visible WITHOUT re-running the server's
 * readiness evaluation. This surface never declares readiness — the server
 * still owns activity, version, risk scope, evidence policy, and independent
 * verification.
 */
export function deriveObservedPromotionGaps(
	profile: DelegationProfile,
): string[] {
	const blockers: string[] = [];
	if (!profile.activeRole) {
		blockers.push(
			"Assign a role track before considering career-stage movement.",
		);
	}
	if (profile.validatedExperience.creditedOpportunities === 0) {
		blockers.push(
			"No independently verified, non-trivial held-out work has earned experience yet.",
		);
	}
	if (profile.validatedExperience.standing === "contested") {
		blockers.push(
			"Resolve negative evidence through independently verified remediation.",
		);
	}
	if (profile.validatedExperience.standing === "blocked") {
		blockers.push(
			"A policy violation blocks promotion until an owner resolves and recertifies it.",
		);
	}
	if (profile.validatedExperience.truncated) {
		blockers.push(
			"The evidence window is truncated; review the full ledger before promotion.",
		);
	}
	if (
		profile.entrustments.every((entry) => entry.effectiveStatus !== "active")
	) {
		blockers.push(
			"No active task-specific entrustment demonstrates earned operating scope.",
		);
	}
	return blockers;
}

/**
 * Effective status ranked so what CURRENTLY authorizes work reads first, then
 * what was narrowed, then what lapsed. Ties break on activity name so two
 * identical profiles always render in the same order.
 */
export const ENTRUSTMENT_STATUS_RANK: Record<
	Entrustment["effectiveStatus"],
	number
> = { active: 0, restricted: 1, expired: 2, revoked: 3 };

export function sortEntrustments(
	entrustments: readonly Entrustment[],
): Entrustment[] {
	return [...entrustments].sort(
		(a, b) =>
			ENTRUSTMENT_STATUS_RANK[a.effectiveStatus] -
				ENTRUSTMENT_STATUS_RANK[b.effectiveStatus] ||
			a.activity.name.localeCompare(b.activity.name),
	);
}

export const ENTRUSTMENT_LEVEL_LABELS: Record<Entrustment["level"], string> = {
	observe: "Observe",
	recommend: "Recommend",
	execute_preapproved: "Execute pre-approved",
	execute_reviewed: "Execute with review",
	autonomous: "Autonomous",
	delegate: "May delegate",
};

export const ENTRUSTMENT_STATUS_VARIANTS: Record<
	Entrustment["effectiveStatus"],
	BadgeVariant
> = {
	active: "success",
	restricted: "warning",
	expired: "outline",
	revoked: "error",
};

export function standingVariant(
	standing: ValidatedExperience["standing"],
): BadgeVariant {
	if (standing === "blocked") return "error";
	if (standing === "contested") return "warning";
	return "success";
}

/**
 * Minor units → the currency's own display, never a hardcoded symbol or a
 * blind /100 (JPY has no minor unit, KWD has three). Falls back to naming the
 * unit honestly when the runtime has no data for the code.
 */
export function formatMinorUnits(amount: number, currency: string): string {
	try {
		return formatCurrencyMinorUnits(amount, currency);
	} catch {
		return `${formatCount(amount)} ${currency} minor units`;
	}
}

// ---------------------------------------------------------------------------
// Presentational subcomponents (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Descriptive career progress. Points explain
 * evidence breadth and authorize nothing, so the caption says exactly that
 * rather than letting a filled bar imply a granted power.
 */
export function ValidatedExperienceMeter({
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
				Descriptive only — points explain evidence breadth and never grant
				authority.
				{experience.truncated ? " The evidence window is truncated." : ""}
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
export function EntrustmentRow({ entrustment }: { entrustment: Entrustment }) {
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

export function DelegationYieldPanel({
	delegationYield,
}: {
	delegationYield: DelegationYield;
}) {
	useOsFormattingPreferences();
	return (
		<Surface className="grid gap-2 px-3 py-2.5">
			<span className="flex flex-wrap items-center justify-between gap-2">
				<Text as="span" role="body" tone="strong" weight="medium">
					Verified value per owner review hour
				</Text>
				<Badge variant="outline">
					{sentenceCase(delegationYield.measurementStatus)}
				</Badge>
			</span>
			{delegationYield.valueByCurrency.length === 0 ? (
				<Text as="span" role="label" tone="secondary">
					Not measured yet — certification must record organizational value and
					owner review time before a yield exists.
				</Text>
			) : (
				<ul className="m-0 grid list-none gap-1 p-0">
					{delegationYield.valueByCurrency.map((value) => (
						<Text as="li" role="label" tone="secondary" key={value.currency}>
							<span className="font-medium text-kumo-strong tabular-nums">
								{value.valuePerOwnerReviewHourMinorUnits === null
									? "Rate withheld until the cohort completes"
									: `${formatMinorUnits(
											value.valuePerOwnerReviewHourMinorUnits,
											value.currency,
										)}/h`}
							</span>
							{" · "}
							{formatMinorUnits(
								value.verifiedValueMinorUnits,
								value.currency,
							)}{" "}
							across {formatCount(value.ownerReviewMinutes)} review min
						</Text>
					))}
				</ul>
			)}
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{formatCount(delegationYield.valueCertifiedOpportunities)}/
				{formatCount(delegationYield.issuedOpportunities)} issued work items
				value-certified · {formatCount(delegationYield.reviewedOpportunities)}{" "}
				reviewed · {formatCount(delegationYield.observedOpportunities)}{" "}
				canonical eval runs · provisional
				{delegationYield.truncated ? " · evidence window truncated" : ""}
			</Text>
			{delegationYield.limitations.length > 0 && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Metric limitations
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<ul className="m-0 mt-1.5 list-disc pl-4">
							{delegationYield.limitations.map((limitation) => (
								<Text as="li" role="label" tone="secondary" key={limitation}>
									{limitation}
								</Text>
							))}
						</ul>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</Surface>
	);
}

export function PromotionGaps({ gaps }: { gaps: readonly string[] }) {
	useOsFormattingPreferences();
	if (gaps.length === 0) {
		return (
			<Alert variant="info">
				<AlertTitle>Readiness not assessed</AlertTitle>
				<AlertDescription>
					No profile-level gap is visible from this evidence. The server must
					still evaluate the exact activity, version, risk scope, evidence
					policy, and independent verification. This surface never declares
					readiness.
				</AlertDescription>
			</Alert>
		);
	}
	return (
		<Alert variant="warning">
			<AlertTitle>
				{formatCount(gaps.length)} observed evidence{" "}
				{gaps.length === 1 ? "gap" : "gaps"}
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

export function EntrustmentsEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<ShieldCheck size={20} />
				</EmptyMedia>
				<EmptyTitle>No entrustments granted</EmptyTitle>
				<EmptyDescription>
					This tedi holds no task-specific authority. A role title and a career
					stage authorize nothing by themselves — only an applied entrustment
					grant does.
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
				aria-label="Earned authority summary"
				columns={4}
			>
				<MetricTile
					emphasis="dialog"
					tile={{
						state: "measured",
						label: "career stage",
						value: profile.activeRole
							? sentenceCase(profile.activeRole.careerStage)
							: "Unassigned",
						window: "current",
						source: "delegation profile",
						qualifier: profile.activeRole?.roleName ?? "No role track",
					}}
				/>
				<MetricTile
					emphasis="dialog"
					tile={{
						state: "measured",
						label: "active entrustments",
						value: formatCount(active),
						window: "current",
						source: "delegation profile",
						qualifier: `${formatCount(entrustments.length)} on record`,
					}}
				/>
				<MetricTile
					emphasis="dialog"
					tile={{
						state: "measured",
						label: "credited work",
						value: formatCount(experience.creditedOpportunities),
						window: "current",
						source: "delegation profile",
						qualifier: `${formatCount(experience.negativeOpportunities)} negative`,
					}}
				/>
				<MetricTile
					emphasis="dialog"
					tile={{
						state: "measured",
						label: "task families",
						value: formatCount(experience.taskFamilies.length),
						window: "current",
						source: "delegation profile",
						qualifier: `${formatCount(experience.observationsEvaluated)} observations`,
					}}
				/>
			</MetricGrid>

			<ValidatedExperienceMeter experience={experience} />
			<DelegationYieldPanel delegationYield={profile.delegationYield} />

			<div className="grid min-w-0 gap-1.5">
				<Text as="span" role="label" tone="secondary">
					Task-specific authority · what this tedi may actually do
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
									owner on the Team page, without competency evidence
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

// ---------------------------------------------------------------------------
// Section component
// ---------------------------------------------------------------------------

/**
 * Earned authority for one tedi, from the canonical earned-delegation profile.
 *
 * Read-only: the evidence-backed verbs on `earnedDelegation.*` (grant,
 * restrict, revoke, promote) sit on the `settings:manage` /
 * `earned-delegation:govern` plane and are not reachable here. The one direct
 * control is the owner's on/off toggle on the Team page
 * (`tedi-permission-toggles.tsx`); this page shows its result.
 */
export function TediAuthority({ tediId }: { tediId: string }) {
	const profile = useQuery({
		...earnedDelegationProfileQueryOptions(tediId),
		staleTime: 60_000,
	});

	const refused = isAuthorizationError(profile.error);
	const currentProfile =
		profile.isSuccess && !profile.isFetching ? profile.data : undefined;

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Earned authority</SectionTitle>
					<SectionDescription>
						Delegation evidence and the limits this tedi has earned.
					</SectionDescription>
				</SectionHeading>
				{currentProfile ? (
					<Badge variant="secondary">
						{currentProfile.entrustments.length}
					</Badge>
				) : null}
			</SectionHeader>
			{(profile.isPending || (profile.isFetching && !profile.isError)) && (
				<div role="status" className="grid gap-2">
					<Text role="label" tone="secondary">
						{profile.data
							? "Refreshing earned-authority evidence"
							: "Loading earned-authority evidence"}
					</Text>
					<ListSkeleton rows={2} />
				</div>
			)}
			{profile.isError && (
				<LoadError
					title={
						refused
							? "Earned-authority evidence is not readable with your access"
							: "Earned-authority evidence is unavailable"
					}
					error={profile.error}
					help={
						profile.data && !refused
							? "Previously loaded evidence is stale and hidden until a read succeeds. Current authority is unknown."
							: undefined
					}
					onRetry={() => void profile.refetch()}
					retrying={profile.isFetching}
				/>
			)}
			{currentProfile && <EarnedAuthorityPanel profile={currentProfile} />}
		</PageSection>
	);
}
