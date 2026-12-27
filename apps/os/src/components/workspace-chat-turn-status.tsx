import {
	monthlyCreditCapPath,
	readRuntimeInferenceDenial,
	type RuntimeEntitlementDenialCode,
} from "@tedix/api-contract/schemas/runtime-entitlements";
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
import { settingsPagePath } from "@/lib/os-settings-pages";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { isLocalSession } from "@/lib/local-inference";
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

/**
 * How long the agent took before its first step or word. The wire carries
 * no reasoning text, so this is the whole of what the thread can say about
 * the agent's thinking. Under a second says nothing.
 */
function thoughtMs(turn: ChatTurn): number | null {
	const firsts = [turn.steps[0]?.startedAt, turn.replyStartedAt]
		.filter((at) => at !== undefined)
		.map((at) => Date.parse(at))
		.filter(Number.isFinite);
	if (firsts.length === 0) return null;
	const thought = Math.min(...firsts) - Date.parse(turn.startedAt);
	return thought >= 1_000 ? thought : null;
}

export function TurnThought({ turn }: { turn: ChatTurn }) {
	const thought = turn.status === "running" ? null : thoughtMs(turn);
	return thought !== null ? (
		<Text role="control" tone="secondary" data-testid="workspace-chat-thought">
			Thought for {elapsedLabel(thought)}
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
}: {
	turn: ChatTurn;
	modelLabel: string | undefined;
	reviewText: string | undefined;
	replyActions?: ReactNode;
	onContinue: (() => void) | null;
	onRetry: (() => void) | null;
}) {
	const running = turn.status === "running";
	const stopped = isTurnStopped(turn);
	const startedAt = Date.parse(turn.startedAt);
	const waiting = turn.approvals.find((approval) => approval.decision === null);
	return (
		<>
			{stopped ? (
				<TurnStopped
					turn={turn}
					onContinue={partialReply(turn) ? onContinue : null}
					onRetry={onRetry}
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
							? `Waiting for your Mac (${turn.runner.machine})`
							: `${turn.runner.machine} is answering…`}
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
				<Working label={openingLine(turn)} since={startedAt} />
			) : (
				<ReplyActions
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
	const kept = (line.match(/[^.!?]+[.!?]+/g) ?? [line])
		.map((sentence) => sentence.trim())
		.filter((sentence) => !/\btry again\b/i.test(sentence));
	return kept.join(" ") || "This reply stopped.";
}

/** The pages where a refused reply can be put right, most direct first. */
function refusalLinks(
	code: RuntimeEntitlementDenialCode,
): Array<{ label: string; href: string }> {
	const providers = {
		label: "Use your own key or plan",
		href: settingsPagePath("models"),
	};
	const billing = { label: "Open Billing", href: "/admin/billing" };
	switch (code) {
		case "monthly_credit_limit_reached":
			return [providers, billing];
		case "tedix_credits_off":
			return [providers];
		case "provider_key_unavailable":
		case "provider_spend_limit_reached":
			return [{ ...providers, label: "Open Providers" }];
		case "subscription_inactive":
		case "billing_period_inactive":
		case "billing_not_configured":
			return [billing];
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
}: {
	turn: ChatTurn;
	onContinue: (() => void) | null;
	onRetry: (() => void) | null;
}) {
	const failed = turn.status === "error" && turn.errorKind !== "step_ceiling";
	// Only the workspace's own sorting makes the text safe to show as it is.
	const reason = failed && turn.errorKind ? turn.error : undefined;
	const denial = reason ? readRuntimeInferenceDenial(reason) : null;
	const authority = useOsOperationalContext().data?.authority;
	const cap = denial && monthlyCreditCapPath(denial.code);
	const canManage =
		!isLocalSession() &&
		authority?.permissions.includes("billing:manage") &&
		(authority.role === "owner" ||
			authority.role === "admin" ||
			authority.permissions.includes("platform:admin"));
	// Saved errors may contain old instructions or amounts from a different viewer.
	const said = cap
		? (denial.code === "tedi_monthly_credit_cap_reached"
				? "This tedi reached its monthly credit cap. "
				: "You reached your monthly credit cap. ") +
			(canManage
				? "Open Billing > Limits > Monthly credit caps to change it."
				: "Ask an organization owner or admin to raise it.")
		: !failed
			? turn.errorKind === "step_ceiling"
				? "Step limit reached."
				: "Stopped."
			: denial
				? `${denial.reason} ${denial.detail}`.trim()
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
						Retry
					</Button>
				) : null}
				{cap
					? canManage && (
							<Text as="span" role="caption">
								<Link href={cap}>Open monthly credit caps</Link>
							</Text>
						)
					: denial
						? refusalLinks(denial.code).map(({ label, href }) => (
								<Text as="span" role="caption" key={href}>
									<Link href={href}>{label}</Link>
								</Text>
							))
						: null}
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

/** The thread's one sign that something is under way, with how long. */
export function Working({ label, since }: { label: string; since: number }) {
	const now = useNow(true);
	return (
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
}
