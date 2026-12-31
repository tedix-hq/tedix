import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { CaretRight, ChatCircle, Check, Pulse, X } from "@phosphor-icons/react";
import { useState } from "react";
import { MachineApprovalReview } from "@/components/machine-approval-review";
import { McpApprovalReview } from "@/components/mcp-approval-review";
import type { ApprovalChoice } from "@/components/approval-inbox";
import type { ApprovalListItem } from "@/components/approval-inbox-items";
import { resolutionNote } from "@/components/chat-approval-data";
import { EntityAvatar } from "@/shared/entity-avatar";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { absoluteTime, relativeTime } from "@/lib/time";
import { expiryLabel } from "./approval-expiry";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { germanCopy } from "@/shared/os-copy-de";

/** One waiting request, or several identical ones, with its decision buttons. */
export function ApprovalRow({
	items,
	busy,
	onDecide,
	onNavigate,
	onRefresh,
}: {
	/** One request, or several identical ones decided together. */
	items: readonly ApprovalListItem[];
	busy: boolean;
	onDecide: (choice: ApprovalChoice) => void;
	/** Close the panel after following a link out of it. */
	onNavigate: () => void;
	/** Re-read the inbox; the Retry while a decision is being recorded. */
	onRefresh: () => void;
}) {
	const [expanded, setExpanded] = useState(false);
	const item = items[0]!;
	const repeats = items.length;
	// The soonest window is the one that matters: after it, a request expires.
	const expiresAt =
		items
			.map((entry) => entry.expiresAt)
			.filter((value): value is string => value !== null)
			.sort()[0] ?? null;
	const title = sanitizeUntrustedText(item.title);
	// Inputs list who gets it first; a request without them keeps its summary.
	const summary = item.inputs?.length
		? item.inputs.map(({ label, value }) => `${label}: ${value}`)
		: item.details;
	const approve = germanCopy("Approve", "Genehmigen");
	const reject = germanCopy("Reject", "Ablehnen");
	const recommended = item.recommendation === "approved" ? approve : reject;
	return (
		<li className="grid min-w-0 gap-2 px-4 py-2.5">
			<Collapsible open={expanded} onOpenChange={setExpanded}>
				<div className="flex min-w-0 items-start gap-3">
					{item.tedi ? (
						<EntityAvatar
							className="mt-0.5 size-7"
							id={item.tedi.id}
							kind="tedi"
							name={item.tedi.name}
						/>
					) : (
						<IconFrame
							aria-hidden
							appearance="fill"
							size="sm"
							className="mt-0.5 size-7"
						>
							<Pulse size={14} />
						</IconFrame>
					)}
					<div className="grid min-w-0 flex-1 gap-1">
						<CollapsibleTrigger
							aria-label={`${title}. ${expanded ? germanCopy("Hide details", "Details ausblenden") : germanCopy("Show details", "Details anzeigen")}`}
							className="group/disclosure min-h-0 items-start py-0.5 text-kumo-default"
						>
							<span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere font-medium type-tedix-control">
								{title}
							</span>
							<CaretRight
								aria-hidden
								className="mt-1 shrink-0 text-kumo-subtle transition-transform group-data-[panel-open]/disclosure:rotate-90 motion-reduce:transition-none"
								size={12}
							/>
						</CollapsibleTrigger>
						{summary.length > 0 ? (
							<p className="m-0 line-clamp-3 wrap-anywhere text-kumo-default type-tedix-label">
								{sanitizeUntrustedText(summary.join(" · "))}
							</p>
						) : null}
						<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-kumo-subtle type-tedix-label">
							{item.urgent ? (
								<Badge variant="warning">
									{germanCopy("Urgent", "Dringend")}
								</Badge>
							) : null}
							{item.chip.label !== "Needs you" ? (
								<Badge variant={item.chip.tone}>{item.chip.label}</Badge>
							) : null}
							{repeats > 1 ? (
								<Badge variant="outline">
									{germanCopy(
										`${repeats} identical`,
										`${repeats} identische Anfragen`,
									)}
								</Badge>
							) : null}
							<span className="min-w-0 wrap-anywhere">
								{item.kind}
								{item.where ? ` in ${sanitizeUntrustedText(item.where)}` : ""}
							</span>
							{item.requestedAt ? (
								<time
									dateTime={item.requestedAt}
									title={`${germanCopy("Asked", "Angefragt am")} ${absoluteTime(item.requestedAt)}`}
								>
									{relativeTime(item.requestedAt)}
								</time>
							) : null}
							{expiresAt ? (
								<time
									dateTime={expiresAt}
									title={`${germanCopy("Expires", "Läuft ab am")} ${absoluteTime(expiresAt)}`}
								>
									{expiryLabel(expiresAt)}
								</time>
							) : null}
						</div>
					</div>
				</div>
				<CollapsibleContent>
					<Surface
						render={<dl />}
						className="m-0 mt-2 grid gap-1.5 p-3 type-tedix-label"
					>
						{[
							[germanCopy("What", "Worum es geht"), item.what],
							[
								germanCopy("If you approve", "Bei Genehmigung"),
								item.ifApproved,
							],
							[germanCopy("If you reject", "Bei Ablehnung"), item.ifRejected],
						].map(([label, text]) => (
							<div className="grid gap-0.5" key={label}>
								<dt className="text-kumo-subtle">{label}</dt>
								<dd className="m-0 text-kumo-default">{text}</dd>
							</div>
						))}
						{item.technical ? (
							<div className="grid gap-0.5">
								<dt className="text-kumo-subtle">
									{germanCopy("Why it stopped", "Warum es angehalten wurde")}
								</dt>
								<dd className="m-0 break-words font-mono text-kumo-default">
									{sanitizeUntrustedText(item.technical)}
								</dd>
							</div>
						) : null}
						{!item.approvalBlocker &&
						item.actionType !== HOME_MACHINE_WRITE_ACTION ? (
							<div className="pt-1">
								<Badge title={item.recommendationReason} variant="outline">
									{germanCopy("Suggested:", "Empfohlen:")} {recommended}
								</Badge>
							</div>
						) : null}
					</Surface>
				</CollapsibleContent>
			</Collapsible>
			{item.mcpReview ? (
				<div className="grid min-w-0 gap-1 sm:pl-10">
					<McpApprovalReview context={item.mcpReview} onNavigate={onNavigate} />
					<Link
						className="w-fit type-tedix-label"
						href={`/work?tab=needs-you&type=approvals&approval=${encodeURIComponent(item.key)}`}
						onClick={onNavigate}
					>
						{germanCopy("Review full request", "Vollständige Anfrage prüfen")}
					</Link>
				</div>
			) : null}
			<MachineApprovalReview
				payload={
					item.raw && typeof item.raw === "object" && !Array.isArray(item.raw)
						? (item.raw as Record<string, unknown>).payload
						: null
				}
			/>
			{item.noUndo && !item.approvalBlocker ? (
				<Text as="p" className="m-0 sm:pl-10" role="label">
					{sanitizeUntrustedText(item.noUndo)}
				</Text>
			) : null}
			{item.approvalBlocker && (
				<p role="alert" className="sm:pl-10">
					{item.approvalBlocker}
				</p>
			)}
			{item.resolution ? (
				<Text
					as="p"
					className="m-0 sm:pl-10"
					data-approval-resolution={item.resolution.kind}
					role="label"
					tone="secondary"
				>
					{resolutionNote(item.resolution)}
				</Text>
			) : null}
			<div className="flex min-w-0 flex-wrap items-center gap-2 sm:pl-10">
				{item.resolution?.kind === "recording" ? (
					<Button
						disabled={busy}
						onClick={onRefresh}
						size="sm"
						variant="secondary"
					>
						{germanCopy("Try again", "Erneut versuchen")}
					</Button>
				) : item.resolution?.kind === "finish" ? (
					<Button
						disabled={busy}
						icon={
							item.resolution.decision === "approve" ? (
								<Check size={14} />
							) : (
								<X size={14} />
							)
						}
						onClick={() =>
							onDecide(
								item.resolution?.kind === "finish" &&
									item.resolution.decision === "reject"
									? "rejected"
									: "approved",
							)
						}
						size="sm"
					>
						{item.resolution.decision === "approve"
							? germanCopy("Finish approval", "Genehmigung abschließen")
							: germanCopy("Finish rejection", "Ablehnung abschließen")}
					</Button>
				) : (
					<>
						<Button
							disabled={busy || Boolean(item.approvalBlocker)}
							icon={<Check size={14} />}
							onClick={() => onDecide("approved")}
							size="sm"
							variant="secondary"
						>
							{repeats > 1
								? germanCopy(
										`Approve all ${repeats}`,
										`Alle ${repeats} genehmigen`,
									)
								: approve}
						</Button>
						<Button
							disabled={busy}
							icon={<X size={14} />}
							onClick={() => onDecide("rejected")}
							size="sm"
							variant="secondary"
						>
							{repeats > 1
								? germanCopy(
										`Reject all ${repeats}`,
										`Alle ${repeats} ablehnen`,
									)
								: reject}
						</Button>
					</>
				)}
				{item.conversationId ? (
					<Link
						className="inline-flex min-h-8 items-center gap-1.5 px-2 type-tedix-control max-sm:min-h-11"
						href={`/chat?conversation=${encodeURIComponent(item.conversationId)}`}
						onClick={onNavigate}
					>
						<ChatCircle aria-hidden size={14} />
						{germanCopy("Ask the tedi", "Tedi fragen")}
					</Link>
				) : null}
			</div>
		</li>
	);
}
