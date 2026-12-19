import { ShieldCheck } from "@phosphor-icons/react";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { ChatCard } from "@/components/workspace-chat-card";
import { CodeInline } from "@/components/kumo/code";
import { Text } from "@/components/kumo/text";
import { AppEditDiff, AppEditUndo } from "@/components/app-edit-approval";
import { appEditRequestFrom } from "@/lib/app-edit-approval";
import { workspaceDetailQueryOptions } from "@/lib/query-options/workspaces";
import { type ChatApproval } from "@/lib/workspace-chat-state";
import { approvalSubject } from "@/components/workspace-chat-approval-tray";
import {
	approvalAction,
	approvalTarget,
} from "@/lib/workspace-chat-approval-groups";
import {
	approvalTitle,
	webPageRequest,
} from "@/lib/workspace-chat-web-approval";
import {
	OpenChangedFile,
	OpenCreatedApp,
} from "@/components/workspace-chat-step-detail";

export function approvalStatus(approval: ChatApproval) {
	if (approval.execution?.status === "applied") return "Applied";
	if (approval.execution?.status === "failed") return "Failed";
	if (approval.decision === "deny") return "Denied";
	if (approval.automatic) return "Applying…";
	if (approval.decision === "approve") return "Approved";
	return "Waiting for approval";
}

export function approvalBadge(approval: ChatApproval): BadgeVariant {
	if (approval.execution?.status === "applied") return "success";
	if (approval.execution?.status === "failed") return "error";
	if (approval.decision === null && !approval.automatic) return "warning";
	return "secondary";
}

function objectValue(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function blockPreview(value: unknown): string {
	const block = objectValue(value);
	if (!block) return "";
	if (typeof block.text === "string") return block.text;
	if (Array.isArray(block.items))
		return block.items
			.map((item) =>
				typeof item === "string" ? item : objectValue(item)?.text,
			)
			.filter((item) => typeof item === "string")
			.join("\n");
	if (Array.isArray(block.rows))
		return [block.headers, ...block.rows]
			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n");
	return "";
}

function approvalPreview(input: Record<string, unknown> | null): string {
	if (!input) return "";
	if (
		typeof input.requestId === "string" &&
		typeof input.expectedRequestVersion === "number" &&
		typeof input.body === "string"
	)
		return input.body;
	if (Array.isArray(input.cells))
		return `Edit cells at row ${Number(input.startRow ?? 0) + 1}, column ${Number(input.startColumn ?? 0) + 1}:\n${input.cells
			.slice(0, 6)
			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n")}`.slice(0, 2_000);
	if (Array.isArray(input.ops)) {
		const hidden = input.ops.length - 6;
		const shown = input.ops
			.slice(0, 6)
			.map((value) => {
				const operation = objectValue(value);
				if (!operation) return "";
				if (operation.op === "move")
					return `Move slide ${Number(operation.from) + 1} to position ${Number(operation.to) + 1}`;
				const position =
					typeof operation.index === "number"
						? ` at position ${operation.index + 1}`
						: "";
				const unit =
					operation.slide || input.kind === "presentation" ? "slide" : "block";
				const action =
					operation.op === "delete"
						? `Delete a ${unit}${position}`
						: operation.op === "insert"
							? `Insert a ${unit}${position}`
							: `Replace a ${unit}${position}`;
				const slide = objectValue(operation.slide);
				const text = slide
					? [
							slide.title,
							...(Array.isArray(slide.bullets) ? slide.bullets : []),
							slide.notes,
						]
							.filter((value) => typeof value === "string")
							.join("\n")
					: blockPreview(operation.block);
				return text ? `${action}: ${text}` : action;
			})
			.join("\n")
			.slice(0, 2_000);
		return hidden > 0
			? `${shown}\n… and ${hidden} more ${hidden === 1 ? "operation" : "operations"} not shown`
			: shown;
	}
	const content = objectValue(input.content);
	if (Array.isArray(content?.blocks))
		return content.blocks
			.map(blockPreview)
			.filter(Boolean)
			.join("\n\n")
			.slice(0, 2_000);
	if (Array.isArray(content?.rows))
		return content.rows
			.slice(0, 6)
			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n")
			.slice(0, 2_000);
	if (Array.isArray(content?.slides))
		return content.slides
			.slice(0, 6)
			.map((slide) => {
				const value = objectValue(slide);
				return typeof value?.title === "string" ? value.title : "";
			})
			.filter(Boolean)
			.join("\n")
			.slice(0, 2_000);
	// A new app: what it is for, the workspace files it may read, then the
	// files it starts with. An existing app asking to read files names them.
	const mayRead = Array.isArray(input.mayRead)
		? input.mayRead.filter((title) => typeof title === "string")
		: [];
	const reads = mayRead.length ? `May read: ${mayRead.join(", ")}` : "";
	const files = objectValue(input.files);
	if (files)
		return [
			typeof input.description === "string" ? input.description : "",
			reads,
			`Files: ${Object.keys(files).join(", ")}`,
		]
			.filter(Boolean)
			.join("\n\n")
			.slice(0, 2_000);
	if (reads) return reads.slice(0, 2_000);
	if (typeof input.description === "string")
		return input.description.slice(0, 2_000);
	return "";
}

/** `likeThis` also approves the same kind of action for the rest of that turn. */
export type DecideApproval = (
	approvalId: string,
	decision: "approve" | "deny",
	options?: { likeThis?: boolean; alwaysAllow?: boolean },
) => void;

/** The decision and the action's recorded result remain separate. */
export function ApprovalCard({
	approval,
	workspaceId,
	onDecide,
	approving,
	canAlwaysAllow,
}: {
	approval: ChatApproval;
	workspaceId: string;
	onDecide: DecideApproval;
	/** Approved together with the rest of its reply; the decision is on its way. */
	approving: boolean;
	canAlwaysAllow: boolean;
}) {
	const [own, setSent] = useState<"approve" | "deny" | null>(null);
	const sent = own ?? (approving ? "approve" : null);
	const decided = approval.decision ?? sent;
	const input = objectValue(approval.input);
	const target = approvalTarget(approval);
	const outputAction = typeof input?.outputId === "string" && target;
	const newTitle =
		outputAction &&
		/^renam(?:e|ing)\b/i.test(approval.title) &&
		typeof input?.title === "string"
			? input.title.trim()
			: null;
	const destinationId =
		outputAction &&
		/^mov(?:e|ing)\b/i.test(approval.title) &&
		typeof input?.workspaceId === "string"
			? input.workspaceId
			: null;
	const destination = useQuery({
		...workspaceDetailQueryOptions(destinationId ?? ""),
		enabled: destinationId !== null,
		staleTime: 60_000,
	});
	const action = approvalAction(approval);
	const appEdit = appEditRequestFrom(approval.input);
	const preview = appEdit ? "" : approvalPreview(input);
	const failed = approval.execution?.status === "failed";
	const subject = approvalSubject(approval);
	const page = webPageRequest(approval);
	const open = !approval.decision && !approval.execution;
	const applied = approval.execution?.status === "applied";
	return (
		<ChatCard
			attention={open && !sent}
			id={`approval-${approval.approvalId}`}
			data-decision={approval.decision ?? (sent ? "pending" : "open")}
			data-testid="workspace-chat-approval"
			icon={<ShieldCheck />}
			title={approvalTitle(approval)}
			status={
				<Badge
					variant={approvalBadge(approval)}
					data-testid="workspace-chat-approval-status"
				>
					{open && sent ? "Recording your decision…" : approvalStatus(approval)}
				</Badge>
			}
			actions={
				open ? (
					<>
						{canAlwaysAllow ? (
							<Button
								disabled={decided !== null}
								onClick={() => {
									onDecide(approval.approvalId, "approve", {
										alwaysAllow: true,
									});
								}}
								size="sm"
								title="Allow this command and its options on your computer in this workspace. Commands use each chat’s working folder. Manage rules in chat settings."
								variant="ghost"
							>
								Always allow
							</Button>
						) : null}
						{approval.approveAllInTurn ? (
							<Button
								aria-label={`Approve ${subject} and all like it in this turn`}
								disabled={decided !== null}
								onClick={() => {
									setSent("approve");
									onDecide(approval.approvalId, "approve", { likeThis: true });
								}}
								size="sm"
								title="Also approves the same kind of action for the rest of this reply. The next message asks again."
								variant="ghost"
							>
								Approve all like this in this turn
							</Button>
						) : null}
						<Button
							aria-label={`${appEdit ? "Reject" : "Deny"} ${subject}`}
							disabled={decided !== null}
							onClick={() => {
								setSent("deny");
								onDecide(approval.approvalId, "deny");
							}}
							size="sm"
							variant="outline"
						>
							{appEdit ? "Reject" : "Deny"}
						</Button>
						<Button
							aria-label={`${appEdit ? "Accept" : "Approve"} ${subject}`}
							disabled={decided !== null}
							onClick={() => {
								setSent("approve");
								onDecide(approval.approvalId, "approve");
							}}
							size="sm"
						>
							{sent === "approve"
								? appEdit
									? "Accepting…"
									: "Approving…"
								: appEdit
									? "Accept"
									: "Approve"}
						</Button>
					</>
				) : applied && approval.execution?.output && !appEdit ? (
					<OpenChangedFile
						outputId={approval.execution.output.outputId}
						title={target}
					/>
				) : applied && approval.execution?.app ? (
					<OpenCreatedApp
						workspaceId={workspaceId}
						appId={approval.execution.app.appId}
						name={approval.execution.app.name}
					/>
				) : null
			}
		>
			{page ? (
				<Text
					role="body"
					className="workspace-chat-approval-url"
					data-testid="workspace-chat-approval-url"
				>
					{page.url}
				</Text>
			) : null}
			{action ? (
				<Text
					role="body"
					className="workspace-chat-approval-target"
					data-testid="workspace-chat-approval-action"
				>
					<strong>{action.text}</strong>
					{action.code ? (
						<>
							{" "}
							<CodeInline>{action.code}</CodeInline>
						</>
					) : null}
				</Text>
			) : target ? (
				<Text
					as="strong"
					role="body"
					className="workspace-chat-approval-target"
				>
					{target}
					{newTitle ? ` → ${newTitle}` : null}
					{destinationId
						? ` → ${destination.data?.workspace.name || "Destination workspace"}`
						: null}
				</Text>
			) : null}
			<Text role="body" tone="secondary">
				{failed
					? "The workspace could not apply this action. See Technical details for the recorded error."
					: applied
						? page
							? "The agent read this page."
							: "The workspace applied this change."
						: approval.decision === "deny"
							? "The action was denied."
							: approval.automatic
								? "Applying…"
								: approval.decision === "approve"
									? "Your approval was recorded. The action's result has not been recorded."
									: page
										? `The agent wants to read this page. If you approve, it can read pages on ${page.site} for the rest of this conversation.`
										: action
											? "This happens only if you approve it."
											: "Review the proposed change, then approve or deny it."}
			</Text>
			{open &&
				!approval.automatic &&
				(approval.reviewExplanation || approval.reason.includes(" ")) && (
					<Text role="body" tone="secondary">
						{approval.reviewExplanation ?? approval.reason}
					</Text>
				)}
			{appEdit ? (
				<div className="workspace-chat-approval-preview">
					<AppEditDiff workspaceId={workspaceId} edit={appEdit} />
					{applied ? (
						<AppEditUndo workspaceId={workspaceId} edit={appEdit} />
					) : null}
				</div>
			) : null}
			{preview ? (
				<div className="workspace-chat-approval-preview">
					<Text role="caption" tone="secondary">
						Preview · full request in Technical details
					</Text>
					<pre>{preview}</pre>
				</div>
			) : null}
			<Collapsible className="workspace-chat-approval-details">
				<CollapsibleDefaultTrigger>Technical details</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<Text role="caption" tone="secondary">
						Reason: {approval.reason}
					</Text>
					{approval.policy ? (
						<Text role="caption" tone="mono-secondary">
							Policy: {approval.policy}
						</Text>
					) : null}
					{approval.decidedBy ? (
						<Text role="caption" tone="mono-secondary">
							Decision by: {approval.decidedBy}
						</Text>
					) : null}
					{approval.execution?.error ? (
						<Text role="caption" tone="error">
							Error: {approval.execution.error}
						</Text>
					) : null}
					{approval.input !== undefined ? (
						<pre>{JSON.stringify(approval.input, null, 2)}</pre>
					) : null}
				</CollapsibleDefaultContent>
			</Collapsible>
		</ChatCard>
	);
}
