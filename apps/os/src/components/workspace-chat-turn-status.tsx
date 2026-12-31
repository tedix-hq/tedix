import {
	isOwnPlanModelId,
	OWN_PLAN_MODELS,
	type OwnPlanModelId,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import {
	OWN_COMPUTER_NEEDS,
	OWN_PLAN_LIMITS,
	ownPlanMissedFiles,
} from "@/lib/own-computer-chat";
import {
	monthlyCreditCapPath,
	isPlanStop,
	readRuntimeInferenceDenial,
	type RuntimeEntitlementDenialCode,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { localModelRef } from "@tedix/api-contract/schemas/local-model";
import { ownProviderFailedText } from "@tedix/api-contract/schemas/model-fallback";
import type { ReactNode } from "react";
import { CaretRight } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { OWN_AI_LINK, outOfCreditsLinks } from "@/lib/out-of-credits-links";
import { settingsPagePath } from "@/lib/os-settings-pages";
import {
	canManageCredits,
	planStopGuidance,
	outOfCreditsText,
	refusedForCredits,
} from "@/lib/credit-stop-guidance";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useNow } from "@/lib/use-now";
import {
	elapsedLabel,
	nameFiles,
	turnDetails,
} from "@/lib/workspace-chat-selectors";
import type { ChatStep, ChatTurn } from "@/lib/workspace-chat-state";
import { ReplyActions } from "./workspace-chat-step-detail";

/** The connected computer a turn's code ran on, from its last machine step. */
export function machineLabel(steps: ChatStep[]): string | null {
	const step =
		steps.findLast((step) => step.tool === "machine.call") ??
		steps.findLast((step) => step.tool === "machine.read");
	if (!step) return null;
	const input = step.input;
	return input &&
		typeof input === "object" &&
		"machine" in input &&
		typeof input.machine === "string"
		? input.machine
		: "a connected computer";
}

/** The program and computer that answer a turn on the sender's own computer. */
function runnerLabel(turn: ChatTurn, machine: string): string {
	return isOwnPlanModelId(turn.requestedModelId)
		? `${OWN_PLAN_MODELS[turn.requestedModelId].agent} on ${machine}`
		: machine;
}

/** Time from the saved prompt to the completed answer, including tool calls. */
export function TurnReplyTime({ turn }: { turn: ChatTurn }) {
	const completedAt = turn.replyCompletedAt ?? turn.finishedAt;
	if (
		!turn.replyDone ||
		!turn.reply.trim() ||
		!completedAt ||
		isTurnStopped(turn)
	)
		return null;
	const elapsed = Date.parse(completedAt) - Date.parse(turn.startedAt);
	return elapsed >= 1_000 ? (
		<Text as="span" role="caption" tone="secondary">
			{`Replied in ${elapsedLabel(elapsed)}${turn.runner ? ` · ${runnerLabel(turn, turn.runner.machine)}` : ""}`}
		</Text>
	) : null;
}

/**
 * What the agent does before its first step or word. It has the attached
 * files and the picked app part from the start; without them, it reads the
 * message with the saved notes, and then the model thinks.
 */
function openingLine(turn: ChatTurn): string {
	if (turn.steps.length > 0 || turn.reply) return "Working";
	if (turn.runReport || turn.commandReport) return "Reading the result";
	const files = (turn.attachments ?? []).map((file) => file.title);
	if (files.length > 0) return `Reading ${nameFiles(files)}`;
	if (turn.focus) return `Looking at ${turn.focus.label}`;
	if (turn.model?.startsWith(localModelRef("")))
		return "Waiting for the model on this computer";
	return turn.model
		? "Thinking about the request"
		: "Reading the message and saved notes";
}

export function isTurnStopped(turn: ChatTurn): boolean {
	return turn.status === "cancelled" || turn.status === "error";
}

export function TurnFooter({
	replyActions,
	turn,
	modelLabel,
	reviewText,
	onContinue,
	onRetry,
	sentAgain,
	ownPlans,
	onUseOwnPlan,
}: {
	turn: ChatTurn;
	modelLabel: string | undefined;
	reviewText: string | undefined;
	replyActions?: ReactNode;
	onContinue: (() => void) | null;
	onRetry: (() => void) | null;
	/** A later turn sent the same message again. */
	sentAgain: boolean;
	/** The viewer's own plans that can answer this chat on their computer. */
	ownPlans: readonly OwnPlanModelId[];
	/** Sends a message refused for lack of credits to one of those plans. */
	onUseOwnPlan: ((plan: OwnPlanModelId) => void) | null;
}) {
	const running = turn.status === "running";
	const stopped = isTurnStopped(turn);
	const startedAt = Date.parse(turn.startedAt);
	const waiting = turn.approvals.find((approval) => approval.decision === null);
	return (
		<>
			{sentAgain && turn.status === "error" ? (
				<Text role="control" tone="secondary">
					No reply. The message was sent again below.
				</Text>
			) : stopped ? (
				<TurnStopped
					turn={turn}
					onContinue={partialReply(turn) ? onContinue : null}
					onRetry={onRetry}
					ownPlans={ownPlans}
					onUseOwnPlan={onUseOwnPlan}
				/>
			) : null}
			{turn.status === "retrying" ? (
				<div role="status">
					<Text role="control" tone="secondary">
						Retrying reply…
					</Text>
				</div>
			) : running && turn.runner && !turn.reply ? (
				<div role="status" data-testid="workspace-chat-runner">
					<Text role="control" tone="secondary">
						{turn.runner.state === "waiting"
							? `Waiting for your computer (${turn.runner.machine}). Tedix must be open and online there.`
							: turn.runner.state === "away"
								? `${turn.runner.machine} went offline while answering, which ends the reply. Stop it and try again when the computer is back.`
								: `${runnerLabel(turn, turn.runner.machine)} is answering…`}
					</Text>
				</div>
			) : waiting && !waiting.staged ? null : turn.status === "waiting" ? (
				<footer
					className="workspace-chat-turn-footer"
					data-testid="workspace-chat-timer"
				>
					<Badge variant="warning">
						<Link variant="current" href={turn.approvalUrl}>
							Waiting for approval
						</Link>
					</Badge>
				</footer>
			) : running ? (
				<Working
					label={openingLine(turn)}
					since={startedAt}
					slowHint={
						turn.steps.length || turn.reply
							? undefined
							: "This is taking longer than usual. You can keep waiting, or stop and send it again. Your message is kept."
					}
				/>
			) : (
				<ReplyActions
					replyId={turn.turnId}
					replyActions={replyActions}
					text={
						reviewText ?? (turn.reply && turn.replyDone ? turn.reply : null)
					}
					startedAt={startedAt}
					details={turnDetails(turn, modelLabel)}
					onRetry={stopped || waiting ? null : onRetry}
				/>
			)}
		</>
	);
}

/** Something of the reply happened before it stopped, so Continue can pick it up. */
function partialReply(turn: ChatTurn): boolean {
	return (
		turn.reply.trim() !== "" ||
		turn.steps.some((step) => step.status === "ok") ||
		turn.approvals.some((approval) => approval.execution?.status === "applied")
	);
}

/** Remove retry advice when neither Retry nor Continue is available. */
function withoutRetryAdvice(line: string): string {
	const kept = (line.match(/.+?[.!?]+(?=\s|$)/gs) ?? [line])
		.map((sentence) => sentence.trim())
		.filter((sentence) => !/\btry again\b/i.test(sentence));
	return kept.join(" ") || "This reply stopped.";
}

/** The pages where a refused reply can be put right, most direct first. */
function refusalLinks(
	code: RuntimeEntitlementDenialCode,
	detail: string,
	canManage: boolean,
): Array<{ label: string; href: string }> {
	const providers = {
		label: "Open Providers",
		href: settingsPagePath("models"),
	};
	if (isPlanStop(code)) return [planStopGuidance(code, canManage).link];
	switch (code) {
		case "monthly_credit_limit_reached":
			return outOfCreditsLinks({
				trial: /\bTrial credits\b/.test(detail),
				canManage,
			});
		case "tedix_credits_off":
			return [OWN_AI_LINK];
		case "provider_key_unavailable":
		case "provider_spend_limit_reached":
			return [providers];
		default:
			return [];
	}
}

/**
 * A reply that stopped: one plain line with Continue or Retry. A failed reply
 * keeps the step it stopped on and a reference to quote to support behind
 * "Details"; the line already says what went wrong, and the recorded error
 * stays with the workspace. A refusal by credits, plan or provider key links
 * to the pages that help.
 */
function TurnStopped({
	turn,
	onContinue,
	onRetry,
	ownPlans,
	onUseOwnPlan,
}: {
	turn: ChatTurn;
	onContinue: (() => void) | null;
	onRetry: (() => void) | null;
	/** The viewer's own plans that can answer this chat on their computer. */
	ownPlans: readonly OwnPlanModelId[];
	/** Sends a message refused for lack of credits to one of those plans. */
	onUseOwnPlan: ((plan: OwnPlanModelId) => void) | null;
}) {
	const failed = turn.status === "error" && turn.errorKind !== "step_ceiling";
	// Only the workspace's own sorting makes the text safe to show as it is.
	const reason = failed && turn.errorKind ? turn.error : undefined;
	const denial = reason ? readRuntimeInferenceDenial(reason) : null;
	const ownProvider = reason ? ownProviderFailedText(reason) : null;
	const cap = denial && monthlyCreditCapPath(denial.code);
	const canManage = canManageCredits(useOsOperationalContext().data?.authority);
	// Saved errors may contain old instructions or amounts from a different viewer.
	const said = cap
		? (denial.code === "tedi_monthly_credit_cap_reached"
				? "This tedi doesn’t have enough credits left under its monthly credit cap. "
				: "You don’t have enough credits left under your monthly credit cap. ") +
			"Tedix sets credits aside before each reply and returns what the reply doesn’t use. " +
			(canManage
				? "Open Billing > Limits > Monthly credit caps to change it."
				: "Ask an organization owner or admin to raise it.")
		: !failed
			? turn.errorKind === "step_ceiling"
				? "This reply reached the most steps one reply can take. What it did so far is kept."
				: partialReply(turn)
					? "Stopped. What was done so far is kept."
					: "Stopped."
			: denial?.code === "monthly_credit_limit_reached"
				? outOfCreditsText(denial.detail, canManage === true)
				: denial && isPlanStop(denial.code)
					? planStopGuidance(denial.code, canManage === true).text
					: denial
						? `${denial.reason} ${denial.detail}`.trim()
						: ownProvider
							? canManage
								? ownProvider.replace(
										/Ask an organization owner to (\w)/,
										(_, first: string) => first.toUpperCase(),
									)
								: ownProvider
							: reason
								? reason
								: "Something went wrong, so this reply stopped. Try again.";
	const line = onRetry || onContinue ? said : withoutRetryAdvice(said);
	const lastStep = turn.steps.at(-1);
	const failedStep = !cap && lastStep?.status === "error" ? lastStep : null;
	return (
		<div
			className="workspace-chat-stopped"
			data-testid="workspace-chat-turn-stopped"
		>
			<div className="workspace-chat-stopped-line">
				<Text as="span" role="control" tone="secondary">
					{line}
				</Text>
				{onContinue ? (
					<Button onClick={onContinue} size="xs" variant="outline">
						Continue
					</Button>
				) : null}
				{onRetry ? (
					<Button onClick={onRetry} size="xs" variant="ghost">
						Try again
					</Button>
				) : null}
				{onUseOwnPlan &&
				ownPlans.length > 0 &&
				denial?.code === "monthly_credit_limit_reached" ? (
					<>
						{ownPlans.map((plan) => (
							<Button
								key={plan}
								onClick={() => onUseOwnPlan(plan)}
								size="xs"
								variant="outline"
							>
								{ownPlans.length === 1
									? "Answer on my computer"
									: `Answer with ${OWN_PLAN_MODELS[plan].agent}`}
							</Button>
						))}
						<Text as="span" role="caption" tone="secondary">
							{`Uses your own ${ownPlans.map((plan) => OWN_PLAN_MODELS[plan].plan).join(" or ")} plan, for this chat only. ${OWN_COMPUTER_NEEDS} ${OWN_PLAN_LIMITS} ${ownPlanMissedFiles(turn.attachments ?? [], ownPlans)}`.trim()}
						</Text>
					</>
				) : null}
				{cap
					? canManage && (
							<Text as="span" role="caption">
								<Link href={cap}>Open monthly credit caps</Link>
							</Text>
						)
					: denial
						? refusalLinks(denial.code, denial.detail, canManage === true).map(
								({ label, href }) => (
									<Text as="span" role="caption" key={href}>
										<Link href={href}>{label}</Link>
									</Text>
								),
							)
						: ownProvider && (
								<Text as="span" role="caption">
									<Link href={settingsPagePath("models")}>Open Providers</Link>
								</Text>
							)}
			</div>
			{failed ? (
				<Collapsible>
					<CollapsibleTrigger className="workspace-chat-stopped-toggle">
						Details
						<CaretRight aria-hidden className="workspace-chat-caret" />
					</CollapsibleTrigger>
					<CollapsibleContent>
						<dl className="workspace-chat-stopped-details">
							{failedStep ? (
								<>
									<dt>Stopped at</dt>
									<dd>{failedStep.label}</dd>
								</>
							) : null}
							<dt>Reference</dt>
							<dd>
								<ClipboardText
									size="sm"
									text={turn.turnId}
									textToCopy={turn.turnId}
								/>
							</dd>
						</dl>
					</CollapsibleContent>
				</Collapsible>
			) : null}
		</div>
	);
}

/** A first word or step normally comes well before this. */
const SLOW_AFTER_MS = 60_000;

/** The thread's one sign that something is under way, with how long. */
export function Working({
	label,
	since,
	slowHint,
}: {
	label: string;
	since: number;
	/** Shown when nothing has come back for a while. */
	slowHint?: string;
}) {
	const now = useNow(true);
	const line = (
		<div
			className="workspace-chat-working"
			data-testid="workspace-chat-working"
			role="status"
		>
			<Loader size={14} />
			<Text as="span" role="control" tone="secondary">
				{label} · {elapsedLabel(now - since)}
			</Text>
		</div>
	);
	return slowHint && now - since > SLOW_AFTER_MS ? (
		<div className="grid gap-1">
			{line}
			<Text as="p" role="control" tone="secondary" className="m-0">
				{slowHint}
			</Text>
		</div>
	) : (
		line
	);
}
