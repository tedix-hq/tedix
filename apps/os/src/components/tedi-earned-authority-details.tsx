import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Progress } from "@/components/kumo/progress";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	formatCount,
	humanize,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import {
	ENTRUSTMENT_LEVEL_LABELS,
	ENTRUSTMENT_STATUS_VARIANTS,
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
						{formatCount(experience.maxPoints)} points from checked work
					</span>
				</Text>
				<Badge variant={standingVariant(experience.standing)}>
					{sentenceCase(experience.standing)}
				</Badge>
			</span>
			<Progress
				value={filled}
				aria-label="Points from checked work"
				data-filled={filled}
			/>
			<Text as="span" role="label" tone="secondary">
				Points show how much checked work there is. They never give a permission
				by themselves.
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
				{scope.actions.length === 1 ? "action allowed" : "actions allowed"} ·{" "}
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
					"No end date"
				)}
				{" · next review "}
				<time dateTime={entrustment.nextReviewAt}>
					{absoluteTime(entrustment.nextReviewAt)}
				</time>
				{" · "}
				{scope.spendPermission === "policy_bound"
					? "may spend within its budget"
					: "may not spend money"}
			</Text>
			<Collapsible>
				<CollapsibleDefaultTrigger>
					Advanced: exactly what is allowed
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
								Where
							</Text>
						</dt>
						<dd className="m-0">
							<Text as="span" role="label" tone="secondary">
								{scope.environments.join(", ")}
							</Text>
						</dd>
						{scope.spendPermission === "policy_bound" && (
							<>
								<dt>
									<Text as="span" role="label" tone="secondary">
										Budget
									</Text>
								</dt>
								<dd className="m-0 break-all">
									<Text as="span" role="label" tone="secondary">
										{scope.budgetPolicyId}
									</Text>
								</dd>
							</>
						)}
						<dt>
							<Text as="span" role="label" tone="secondary">
								Limits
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

export function PromotionGaps({ gaps }: { gaps: readonly string[] }) {
	useOsFormattingPreferences();
	if (gaps.length === 0) {
		return (
			<Alert variant="info">
				<AlertTitle>Nothing missing that we can see</AlertTitle>
				<AlertDescription>
					Each new permission is still checked task by task before it is given.
					This page never gives one by itself.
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
