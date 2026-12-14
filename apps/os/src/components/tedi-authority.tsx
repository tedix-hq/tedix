import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Progress } from "@/components/kumo/progress";
import { ShieldCheck } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import type { z } from "zod";
import type { PromotionDecisionSchema } from "@tedix/api-contract/schemas/earned-delegation";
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
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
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
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { Button } from "@/components/kumo/button";
import {
	earnedDelegationActivitiesQueryOptions,
	earnedDelegationDecisionsQueryOptions,
	earnedDelegationProfileQueryOptions,
	tediDetailQueryOptions,
} from "@/lib/query-options/tedis";
import { osQueryKeys } from "@/lib/os-query-options";
import { tediRuntimeToolsQueryOptions } from "@/lib/query-options/apps";
import { TediPermissionToggles } from "@/components/tedi-permission-toggles";
import { TediPolicyHistory } from "@/components/tedi-policy-history";
import { TediChangeTrail } from "@/components/tedi-change-trail";
import { TediPinHistory } from "@/components/tedi-pin-history";
import { absoluteTime, relativeTime } from "@/lib/time";

type Decision = z.infer<typeof PromotionDecisionSchema>;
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
function deriveObservedPromotionGaps(profile: DelegationProfile): string[] {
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
			"Resolve the negative records through independently verified remediation.",
		);
	}
	if (profile.validatedExperience.standing === "blocked") {
		blockers.push(
			"A policy violation blocks promotion until an owner resolves and recertifies it.",
		);
	}
	if (profile.validatedExperience.truncated) {
		blockers.push(
			"Only part of the record is shown; review all of it before promotion.",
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

function sortEntrustments(entrustments: readonly Entrustment[]): Entrustment[] {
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

function standingVariant(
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
				{delegationYield.truncated ? " · only part of the record shown" : ""}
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

/** One pending proposal; approvers get Approve / Reject buttons. */
export function DecisionRow({
	decision,
	canDecide,
	pending,
	onDecide,
}: {
	decision: Decision;
	canDecide: boolean;
	pending: boolean;
	onDecide: (approved: boolean) => void;
}) {
	useOsFormattingPreferences();
	return (
		<Surface className="grid min-w-0 gap-1 px-3 py-2.5" render={<li />}>
			<span className="flex flex-wrap items-center gap-1.5">
				<Badge variant="warning">{sentenceCase(decision.status)}</Badge>
				<Badge variant="outline">{humanize(decision.kind)}</Badge>
			</span>
			<Text as="span" role="label" tone="secondary">
				Proposed by {decision.proposedById}
				{decision.toEntrustmentLevel
					? ` · ${ENTRUSTMENT_LEVEL_LABELS[decision.toEntrustmentLevel]}`
					: ""}
				{" · expires "}
				<time dateTime={decision.proposalExpiresAt}>
					{absoluteTime(decision.proposalExpiresAt)}
				</time>
				{" · "}
				{formatCount(decision.evidenceRefs.length)} evidence{" "}
				{decision.evidenceRefs.length === 1 ? "reference" : "references"}
			</Text>
			{canDecide && (
				<span className="flex gap-2">
					<Button
						size="sm"
						variant="default"
						disabled={pending}
						onClick={() => onDecide(true)}
					>
						Approve
					</Button>
					<Button
						size="sm"
						variant="secondary"
						disabled={pending}
						onClick={() => onDecide(false)}
					>
						Reject
					</Button>
				</span>
			)}
		</Surface>
	);
}

/**
 * Pending delegation decisions for a tedi and the activities that can be
 * entrusted. Only an owner or settings administrator sees the decide buttons;
 * the server rechecks evidence, expiry and scope before applying anything.
 */
export function DelegationDecisions({ tediId }: { tediId: string }) {
	const queryClient = useQueryClient();
	const context = useOsOperationalContext();
	const authority = context.data?.authority;
	const canDecide =
		authority?.role === "owner" ||
		authority?.permissions.includes("settings:manage") === true;
	const decisions = useQuery(earnedDelegationDecisionsQueryOptions(tediId));
	const activities = useQuery(earnedDelegationActivitiesQueryOptions());
	const decide = useMutation({
		mutationFn: (input: { decisionId: string; approved: boolean }) =>
			osApi.earnedDelegation.decideDecision(input),
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.earnedDelegation(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.auditByResource(),
				}),
			]),
	});
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Delegation decisions</SectionTitle>
					<SectionDescription>
						Proposals to give this tedi more authority, waiting for an approver.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{decisions.isPending ? (
				<ListSkeleton rows={2} />
			) : decisions.isError ? (
				<LoadError
					title="Delegation decisions are unavailable"
					error={decisions.error}
					onRetry={() => void decisions.refetch()}
					retrying={decisions.isFetching}
				/>
			) : decisions.data.decisions.length === 0 ? (
				<Text as="span" role="label" tone="secondary">
					No decisions are waiting.
				</Text>
			) : (
				<ul className="m-0 grid list-none gap-1.5 p-0">
					{decisions.data.decisions.map((decision) => (
						<DecisionRow
							key={decision.id}
							decision={decision}
							canDecide={canDecide}
							pending={decide.isPending}
							onDecide={(approved) =>
								decide.mutate({ decisionId: decision.id, approved })
							}
						/>
					))}
				</ul>
			)}
			{decide.isError ? (
				<Text as="span" role="label" tone="error">
					The decision was not saved: {errorMessage(decide.error)}
				</Text>
			) : null}
			<Text as="span" role="label" tone="secondary">
				Activities that can be entrusted
			</Text>
			{activities.isPending ? (
				<ListSkeleton rows={1} />
			) : activities.isError ? (
				<LoadError
					title="Activities are unavailable"
					error={activities.error}
					onRetry={() => void activities.refetch()}
					retrying={activities.isFetching}
				/>
			) : activities.data.activities.length === 0 ? (
				<Text as="span" role="label" tone="secondary">
					No activities are defined yet.
				</Text>
			) : (
				<ul className="m-0 grid list-none gap-1 p-0">
					{activities.data.activities.map((activity) => (
						<Text as="li" role="label" tone="secondary" key={activity.id}>
							<span className="text-kumo-default">{activity.name}</span>
							{" · "}
							{activity.taskFamily} · {humanize(activity.riskLevel)} risk
						</Text>
					))}
				</ul>
			)}
		</PageSection>
	);
}

/** The whole earned-authority body, given an already-loaded profile. */
function EarnedAuthorityPanel({ profile }: { profile: DelegationProfile }) {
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

function TediRuntimeTools({ tediId }: { tediId: string }) {
	const tools = useQuery(tediRuntimeToolsQueryOptions(tediId));

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Runtime app tools</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			{tools.isPending && (
				<div role="status" aria-label="Loading runtime app tools">
					<ListSkeleton rows={2} />
				</div>
			)}
			{tools.isError && (
				<LoadError
					title="Runtime app tools could not be loaded"
					error={tools.error}
					onRetry={() => void tools.refetch()}
					retrying={tools.isFetching}
				/>
			)}
			{tools.isSuccess &&
				(tools.data.length === 0 ? (
					<Text tone="secondary">
						No runtime app tools found for this tedi.
					</Text>
				) : (
					<Surface>
						<ul className="m-0 list-none divide-y divide-kumo-line p-0">
							{tools.data.map((tool, index) => (
								<li
									key={`${tool.name}-${index}`}
									className="space-y-1 px-4 py-3"
								>
									<div className="flex flex-wrap items-center gap-2">
										<Text as="span" className="break-all font-medium">
											{tool.name}
										</Text>
										<Badge variant={tool.available ? "success" : "warning"}>
											{tool.available ? "Available" : "Unavailable"}
										</Badge>
									</div>
									<Text role="label" tone="secondary">
										{tool.description}
									</Text>
									{!tool.available && (
										<Text role="label" className="break-words">
											{tool.unavailableReason ||
												"The app’s eligibility check did not include this tool."}
										</Text>
									)}
								</li>
							))}
						</ul>
					</Surface>
				))}
		</PageSection>
	);
}

/**
 * A tedi's Permissions tab: the owner's on/off switches, the track record
 * behind earned permissions from the canonical earned-delegation profile, and
 * the history of the policy pack the tedi is pinned to, and who changed any of
 * these and when.
 * The evidence-backed verbs on `earnedDelegation.*` (grant, restrict, revoke,
 * promote) sit on the `settings:manage` / `earned-delegation:govern` plane and
 * are not reachable here.
 */
export function TediAuthority({ tediId }: { tediId: string }) {
	const tedi = useQuery(tediDetailQueryOptions(tediId));
	const profile = useQuery({
		...earnedDelegationProfileQueryOptions(tediId),
		staleTime: 60_000,
	});

	const refused = isAuthorizationError(profile.error);
	const currentProfile =
		profile.isSuccess && !profile.isFetching ? profile.data : undefined;

	return (
		<>
			<TediPermissionToggles
				tediId={tediId}
				tediName={tedi.data?.displayName ?? tedi.data?.name ?? "this tedi"}
			/>
			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Track record</SectionTitle>
						<SectionDescription>
							The checked work behind earned permissions, and what it needs to
							earn more.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				{(profile.isPending || (profile.isFetching && !profile.isError)) && (
					<div role="status" aria-label="Loading track record">
						<ListSkeleton rows={2} />
					</div>
				)}
				{profile.isError && (
					<LoadError
						title={
							refused
								? "You do not have access to this tedi's track record"
								: "The track record could not be loaded"
						}
						error={profile.error}
						help={
							profile.data && !refused
								? "Earlier results are hidden until they load again, so current permissions are unknown."
								: undefined
						}
						onRetry={() => void profile.refetch()}
						retrying={profile.isFetching}
					/>
				)}
				{currentProfile && <EarnedAuthorityPanel profile={currentProfile} />}
			</PageSection>
			<TediRuntimeTools tediId={tediId} />
			<DelegationDecisions tediId={tediId} />
			<TediPolicyHistory
				tediId={tediId}
				tediName={tedi.data?.displayName ?? tedi.data?.name ?? "this tedi"}
			/>
			<TediPinHistory tediId={tediId} />
			<TediChangeTrail tediId={tediId} />
		</>
	);
}
