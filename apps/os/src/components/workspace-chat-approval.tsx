import { ShieldCheck } from "@phosphor-icons/react";
import { lazy, Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	FolderChangeActions,
	FolderChangeLines,
} from "@/components/local-folder";
import { ChatCard } from "@/components/workspace-chat-card";
import { CodeInline } from "@/components/kumo/code";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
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
import {
	approvalBadge,
	approvalPreview,
	approvalStatus,
} from "./workspace-chat-approval-preview";
import type { FolderChangePreview } from "@tedix/api-contract/schemas/local-folder";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export {
	approvalBadge,
	approvalStatus,
} from "./workspace-chat-approval-preview";

const NewAppApprovalPreview = lazy(async () => ({
	default: (await import("./new-app-approval-preview")).NewAppApprovalPreview,
}));

const AppEditDiff = lazy(async () => ({
	default: (await import("./app-edit-approval")).AppEditDiff,
}));
const AppEditUndo = lazy(async () => ({
	default: (await import("./app-edit-approval")).AppEditUndo,
}));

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
	undone,
}: {
	approval: ChatApproval;
	workspaceId: string;
	onDecide: DecideApproval;
	/** Approved together with the rest of its reply; the decision is on its way. */
	approving: boolean;
	canAlwaysAllow: boolean;
	undone?: boolean;
}) {
	const [own, setSent] = useState<"approve" | "deny" | null>(null);
	const sent = own ?? (approving ? "approve" : null);
	const decided = approval.decision ?? sent;
	const input = asRecord(approval.input);
	const folderChange = asRecord(
		input?.folderChange,
	) as unknown as FolderChangePreview | null;
	const target = approvalTarget(approval);
	const readsFile = approval.title.startsWith("Reading a file");
	const newApp =
		input?.kind === "app.create" || approval.title === "Creating a new app";
	const { previewFiles, ...requestDetails } = input ?? {};
	const mayRead = Array.isArray(input?.mayRead)
		? input.mayRead.filter((name): name is string => typeof name === "string")
		: [];
	const outputAction = typeof input?.outputId === "string" && target;
	const renamed = outputAction
		? input?.title
		: target && typeof input?.workspaceId === "string"
			? input.name
			: null;
	const newTitle =
		/^renam(?:e|ing)\b/i.test(approval.title) && typeof renamed === "string"
			? renamed.trim()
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
	const plainTitle = approvalTitle(approval);
	const found = approvalAction(approval);
	// "Send an email to Ana" says all that "Send an email" does.
	const fullTitle =
		found && !found.code && found.text.startsWith(plainTitle)
			? found.text
			: null;
	const action = fullTitle ? null : found;
	const appEdit = appEditRequestFrom(approval.input);
	const preview = appEdit || newApp ? "" : approvalPreview(input);
	const failed = approval.execution?.status === "failed";
	const subject = approvalSubject(approval);
	const page = webPageRequest(approval);
	const open = !approval.decision && !approval.execution;
	const applied = approval.execution?.status === "applied";
	const showsReason =
		open &&
		!newApp &&
		!approval.automatic &&
		Boolean(approval.reviewExplanation || approval.reason.includes(" "));
	return (
		<ChatCard
			attention={open && !sent}
			id={`approval-${approval.approvalId}`}
			tabIndex={-1}
			data-decision={approval.decision ?? (sent ? "pending" : "open")}
			data-testid="workspace-chat-approval"
			icon={<ShieldCheck />}
			title={
				newApp
					? target
						? `Create ${target}`
						: "Create a new app"
					: (fullTitle ?? plainTitle)
			}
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
				) : applied && approval.execution?.folderChange ? (
					<FolderChangeActions
						workspaceId={workspaceId}
						approvalId={approval.approvalId}
						change={approval.execution.folderChange}
						undone={undone}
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
			{!newApp && action ? (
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
			) : !newApp &&
			  target &&
			  !fullTitle &&
			  (target !== plainTitle || newTitle || destinationId) ? (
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
			{newApp && open ? (
				<>
					{typeof input?.description === "string" &&
					input.description.trim() ? (
						<Text role="body" className="wrap-anywhere">
							{input.description}
						</Text>
					) : null}
					<Text role="body" className="wrap-anywhere">
						{mayRead.length > 0 ? (
							<>
								<strong>May read</strong> {mayRead.join(", ")}. It can’t change
								workspace files.
							</>
						) : input?.kind === "app.create" ? (
							"It can’t read or change workspace files."
						) : null}{" "}
						{input?.kind === "app.create"
							? "What people enter is saved in the app."
							: null}
					</Text>
					{previewFiles ? (
						<Suspense
							fallback={
								<Text role="caption" tone="secondary">
									Loading preview…
								</Text>
							}
						>
							<NewAppApprovalPreview
								name={target ?? "new app"}
								files={previewFiles}
							/>
						</Suspense>
					) : (
						<Text role="caption" tone="secondary">
							A preview is unavailable for this app.
						</Text>
					)}
				</>
			) : (
				<Text role="body" tone="secondary">
					{approval.execution?.status === "unknown"
						? newApp
							? "Tedix could not confirm whether the app was created."
							: approval.execution.error
						: failed && folderChange
							? approval.execution?.error
							: failed
								? "The workspace could not apply this action. See Technical details for the recorded error."
								: applied
									? readsFile
										? "The agent read this file."
										: page
											? "The agent read this page."
											: "The workspace applied this change."
									: approval.decision === "deny"
										? approval.withdrawn
											? "You stopped the reply, so this was not done."
											: "The action was denied."
										: approval.automatic
											? "Applying…"
											: approval.decision === "approve"
												? "Your approval was recorded. The action's result has not been recorded."
												: page
													? `The agent wants to read this page. If you approve, it can read pages on ${page.site} for the rest of this chat.`
													: found
														? "This happens only if you approve it."
														: readsFile
															? "The agent wants to read this file."
															: "Review the proposed change, then approve or deny it."}
				</Text>
			)}
			{showsReason && (
				<Text role="body" tone="secondary">
					{approval.reviewExplanation ?? approval.reason}
				</Text>
			)}
			{appEdit ? (
				<div className="workspace-chat-approval-preview">
					<Suspense
						fallback={
							<LoadingArea
								className="h-16"
								label="Loading what this changes"
								size="base"
							/>
						}
					>
						<AppEditDiff workspaceId={workspaceId} edit={appEdit} />
						{applied ? (
							<AppEditUndo workspaceId={workspaceId} edit={appEdit} />
						) : null}
					</Suspense>
				</div>
			) : null}
			{folderChange ? <FolderChangeLines change={folderChange} /> : null}
			{input?.truncated === true && typeof input.chars === "number" ? (
				<Text role="caption" tone="secondary">
					This request is too large to show in full. Ask for smaller changes
					before approving.
				</Text>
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
					{showsReason && !approval.reviewExplanation ? null : (
						<Text role="caption" tone="secondary">
							Reason: {approval.reason}
						</Text>
					)}
					{approval.policy ? (
						<Text role="caption" tone="mono-secondary">
							Policy: {approval.policy}
						</Text>
					) : null}
					{approval.decidedBy && !approval.withdrawn ? (
						<Text role="caption" tone="mono-secondary">
							Decision by: {approval.decidedBy}
						</Text>
					) : null}
					{approval.execution?.error ? (
						<Text role="caption" tone="error">
							Error: {approval.execution.error}
						</Text>
					) : null}
					{newApp ? (
						<Text role="caption" tone="mono-secondary">
							Request ID: {approval.approvalId}
						</Text>
					) : null}
					{approval.input !== undefined ? (
						<pre>
							{JSON.stringify(
								newApp && input ? requestDetails : approval.input,
								null,
								2,
							)}
						</pre>
					) : null}
				</CollapsibleDefaultContent>
			</Collapsible>
		</ChatCard>
	);
}
