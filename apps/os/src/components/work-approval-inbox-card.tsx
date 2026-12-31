import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { germanCopy } from "@/shared/os-copy-de";
import { ChatCircle, Check, Pulse, X } from "@phosphor-icons/react";
import { useState } from "react";
import type { ApprovalListItem } from "@/components/approval-inbox-items";
import { ApprovalManifestReview } from "@/components/approval-manifest-review";
import { BrowserTakeoverLiveView } from "@/components/browser-takeover-live-view";
import { resolutionNote } from "@/components/chat-approval-data";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { SectionActions } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { MachineApprovalReview } from "@/components/machine-approval-review";
import { McpApprovalReview } from "@/components/mcp-approval-review";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { EntityAvatar } from "@/shared/entity-avatar";
import { ApprovalInputsList } from "./approval-inputs-list";
import { RejectApprovalDialog } from "./reject-approval-dialog";
import { WithdrawApproval } from "./withdraw-approval";
import { expiryLabel } from "./approval-expiry";

export function ApprovalCard({
	row,
	busy,
	focused = false,
	onDecide,
	onRefresh,
}: {
	row: readonly ApprovalListItem[];
	busy: boolean;
	focused?: boolean;
	onDecide: (choice: "approved" | "rejected", reason?: string) => void;
	onRefresh: () => void;
}) {
	const item = row[0]!;
	const repeats = row.length;
	const [linkedOpen, setLinkedOpen] = useState(false);
	const machineWriteId =
		item.actionType === HOME_MACHINE_WRITE_ACTION &&
		item.target.plane === "runtime"
			? item.target.approvalId
			: null;
	const title = sanitizeUntrustedText(item.title);
	const expiresAt = item.expiresAt;
	// The inputs below show these in full; keep only what they do not.
	const labels = new Set(item.inputs?.map((input) => input.label));
	const details = item.details.filter(
		(detail) => !labels.has(detail.slice(0, detail.indexOf(":"))),
	);
	const who = item.tedi ? sanitizeUntrustedText(item.tedi.name) : "an agent";
	return (
		<li
			aria-label={title}
			className="grid gap-3 p-4 max-sm:data-focused-approval:gap-2 max-sm:data-focused-approval:p-3 data-focused-approval:ring-2 data-focused-approval:ring-inset data-focused-approval:ring-kumo-brand"
			data-approval-card=""
			data-focused-approval={focused ? "true" : undefined}
		>
			<SectionActions>
				<Badge variant="secondary">
					{item.resolution?.kind === "recording"
						? germanCopy("Recording decision", "Entscheidung wird gespeichert")
						: item.resolution?.kind === "finish"
							? germanCopy(
									"Decision incomplete",
									"Entscheidung noch nicht abgeschlossen",
								)
							: germanCopy("Waiting for approval", "Wartet auf Genehmigung")}
				</Badge>
				{item.urgent ? (
					<Badge variant="warning">{germanCopy("Urgent", "Dringend")}</Badge>
				) : null}
				{item.chip.tone === "error" ? (
					<Badge variant="error">{item.chip.label}</Badge>
				) : null}
				{expiresAt ? (
					<Badge
						title={`${germanCopy("Expires", "Läuft ab am")} ${absoluteTime(expiresAt)}`}
						variant="outline"
					>
						<time dateTime={expiresAt}>{expiryLabel(expiresAt)}</time>
					</Badge>
				) : null}
				{repeats > 1 ? (
					<Badge variant="outline">
						{germanCopy(
							`${repeats} identical`,
							`${repeats} identische Anfragen`,
						)}
					</Badge>
				) : null}
			</SectionActions>
			<div className="flex min-w-0 items-start gap-3">
				{item.tedi ? (
					<EntityAvatar
						className="mt-0.5 size-8 shrink-0"
						id={item.tedi.id}
						kind="tedi"
						name={item.tedi.name}
					/>
				) : (
					<IconFrame aria-hidden appearance="fill" size="sm" className="mt-0.5">
						<Pulse size={16} />
					</IconFrame>
				)}
				<div className="grid min-w-0 flex-1 gap-1">
					<Text as="h3" className="m-0 break-words" role="body" tone="strong">
						{title}
					</Text>
					{details.length > 0 ? (
						<Text as="p" className="m-0 break-words" role="label">
							{sanitizeUntrustedText(details.join(" · "))}
						</Text>
					) : null}
					<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-kumo-subtle type-tedix-label">
						<span className="min-w-0 break-words">
							{item.mcpReview
								? item.where && `In ${sanitizeUntrustedText(item.where)}`
								: `Asked by ${who}${item.where ? ` in ${sanitizeUntrustedText(item.where)}` : ""}`}
						</span>
						{item.requestedAt ? (
							<time
								dateTime={item.requestedAt}
								title={absoluteTime(item.requestedAt)}
							>
								{relativeTime(item.requestedAt)}
							</time>
						) : null}
					</div>
				</div>
			</div>
			<ApprovalInputsList
				inputs={item.inputs ?? []}
				omitted={item.inputsOmitted}
			/>
			{item.mcpReview ? <McpApprovalReview context={item.mcpReview} /> : null}
			<MachineApprovalReview
				payload={
					item.raw && typeof item.raw === "object" && !Array.isArray(item.raw)
						? (item.raw as Record<string, unknown>).payload
						: null
				}
			/>
			<Text as="p" className="m-0" role="body">
				{!item.approvalBlocker && (
					<span className="text-kumo-subtle">
						{germanCopy("If you approve: ", "Bei Genehmigung: ")}
					</span>
				)}
				{item.ifApproved}
			</Text>
			{item.noUndo && !item.approvalBlocker ? (
				<Text as="p" className="m-0" role="body">
					<span className="text-kumo-subtle">
						{germanCopy("Undo: ", "Rückgängig machen: ")}
					</span>
					{sanitizeUntrustedText(item.noUndo)}
				</Text>
			) : null}
			<Text as="p" className="m-0" role="body">
				<span className="text-kumo-subtle">
					{germanCopy("If you reject: ", "Bei Ablehnung: ")}
				</span>
				{sanitizeUntrustedText(item.ifRejected)}
			</Text>
			{!item.approvalBlocker &&
			item.actionType !== HOME_MACHINE_WRITE_ACTION ? (
				<Text as="p" className="m-0" role="label" tone="secondary">
					{germanCopy("Tedix suggests:", "Tedix empfiehlt:")}{" "}
					<strong className="font-medium text-kumo-default">
						{item.recommendation === "approved"
							? germanCopy("approve", "genehmigen")
							: germanCopy("reject", "ablehnen")}
					</strong>
					. {item.recommendationReason}
				</Text>
			) : null}
			{item.actionType === "browser.live_view_takeover" &&
			item.target.plane === "runtime" ? (
				<BrowserTakeoverLiveView approvalId={item.target.approvalId} />
			) : null}
			{item.resolution ? (
				<Text
					as="p"
					className="m-0"
					data-approval-resolution={item.resolution.kind}
					role="label"
					tone="secondary"
				>
					{resolutionNote(item.resolution)}
				</Text>
			) : null}
			<SectionActions>
				{machineWriteId ? (
					<Button onClick={() => setLinkedOpen(true)}>
						{germanCopy("Review request", "Anfrage prüfen")}
					</Button>
				) : (
					<ApprovalCardActions
						busy={busy}
						item={item}
						onDecide={onDecide}
						onRefresh={onRefresh}
						repeats={repeats}
					/>
				)}
				{item.canWithdraw &&
				repeats === 1 &&
				item.target.plane === "runtime" ? (
					<WithdrawApproval id={item.target.approvalId} disabled={busy} />
				) : null}
				{item.conversationId ? (
					<Link
						className="inline-flex min-h-9 items-center gap-1.5 px-2 type-tedix-control"
						href={`/chat?conversation=${encodeURIComponent(item.conversationId)}`}
					>
						<ChatCircle aria-hidden size={14} />
						{germanCopy("Ask the tedi", "Tedi fragen")}
					</Link>
				) : null}
			</SectionActions>
			{machineWriteId && (linkedOpen || focused) ? (
				<ApprovalManifestReview
					approvalRequestIds={[machineWriteId]}
					onClose={() => {
						setLinkedOpen(false);
						onRefresh();
					}}
				/>
			) : null}
			<Collapsible>
				<CollapsibleDefaultTrigger className="group/disclosure w-fit text-kumo-subtle">
					Details
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<dl className="m-0 mt-2 grid gap-2 type-tedix-label">
						{[
							["What it does", item.what],
							["Why it is waiting", item.technical ?? item.chip.label],
						].map(([label, text]) => (
							<div className="grid gap-0.5" key={label}>
								<dt className="text-kumo-subtle">{label}</dt>
								<dd className="m-0 break-words text-kumo-default">
									{sanitizeUntrustedText(text ?? "")}
								</dd>
							</div>
						))}
					</dl>
					{item.raw ? (
						<CodeBlock
							className="mt-2 max-h-64 overflow-auto"
							code={JSON.stringify(item.raw, null, 2)}
							lang="json"
							showCopyButton
						/>
					) : null}
					{item.target.plane === "runtime" && !machineWriteId ? (
						<div className="mt-2 grid gap-2">
							{linkedOpen ? (
								<ApprovalManifestReview
									approvalRequestIds={[item.target.approvalId]}
									onClose={() => setLinkedOpen(false)}
								/>
							) : (
								<Button
									className="w-fit"
									onClick={() => setLinkedOpen(true)}
									size="sm"
									variant="ghost"
								>
									{germanCopy(
										"Check linked requests",
										"Verknüpfte Anfragen prüfen",
									)}
								</Button>
							)}
						</div>
					) : null}
				</CollapsibleDefaultContent>
			</Collapsible>
		</li>
	);
}

/**
 * Only actions the server accepts: Retry (a re-read) while a decision is being
 * recorded, the one recorded decision when it did not finish, otherwise both.
 */
function ApprovalCardActions({
	item,
	repeats,
	busy,
	onDecide,
	onRefresh,
}: {
	item: ApprovalListItem;
	repeats: number;
	busy: boolean;
	onDecide: (choice: "approved" | "rejected", reason?: string) => void;
	onRefresh: () => void;
}) {
	const [rejecting, setRejecting] = useState(false);
	const resolution = item.resolution;
	if (resolution?.kind === "recording")
		return (
			<Button disabled={busy} onClick={onRefresh} variant="secondary">
				{germanCopy("Try again", "Erneut versuchen")}
			</Button>
		);
	if (resolution?.kind === "finish") {
		const approve = resolution.decision === "approve";
		return (
			<Button
				disabled={busy}
				icon={approve ? <Check size={14} /> : <X size={14} />}
				loading={busy}
				onClick={() => onDecide(approve ? "approved" : "rejected")}
			>
				{approve
					? germanCopy("Finish approval", "Genehmigung abschließen")
					: germanCopy("Finish rejection", "Ablehnung abschließen")}
			</Button>
		);
	}
	return (
		<>
			<Button
				disabled={busy || Boolean(item.approvalBlocker)}
				variant="secondary"
				icon={<Check size={14} />}
				loading={busy}
				onClick={() => onDecide("approved")}
			>
				{repeats > 1
					? germanCopy(`Approve all ${repeats}`, `Alle ${repeats} genehmigen`)
					: germanCopy("Approve", "Genehmigen")}
			</Button>
			<Button
				disabled={busy}
				icon={<X size={14} />}
				onClick={() =>
					// Home's own requests take a decision without a note.
					item.target.plane === "runtime" && repeats === 1
						? setRejecting(true)
						: onDecide("rejected")
				}
				variant="secondary"
			>
				{repeats > 1
					? germanCopy(`Reject all ${repeats}`, `Alle ${repeats} ablehnen`)
					: germanCopy("Reject", "Ablehnen")}
			</Button>
			<RejectApprovalDialog
				busy={busy}
				onOpenChange={setRejecting}
				onReject={(reason) => onDecide("rejected", reason)}
				open={rejecting}
				title={sanitizeUntrustedText(item.title)}
			/>
		</>
	);
}
