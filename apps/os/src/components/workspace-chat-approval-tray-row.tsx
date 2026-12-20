import { Button } from "@/components/kumo/button";
import { CodeInline } from "@/components/kumo/code";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { appEditRequestFrom } from "@/lib/app-edit-approval";
import {
	approvalAction,
	approvalLine,
} from "@/lib/workspace-chat-approval-groups";
import type { ApprovalDecision } from "@/lib/workspace-chat-protocol";
import type { WaitingApproval } from "@/lib/workspace-chat-state";
import {
	approvalTitle,
	webPageRequest,
} from "@/lib/workspace-chat-web-approval";
import { useWorkspaceChatAuthor } from "./workspace-chat-author";

function Requester({
	id,
	kind,
	actingTediId,
	tediNames,
}: {
	id: string;
	kind: "person" | "tedi";
	/** The tedi the person addressed; it applies the change once approved. */
	actingTediId?: string;
	tediNames: Record<string, string>;
}) {
	const { name } = useWorkspaceChatAuthor(id, kind, tediNames);
	const acting = useWorkspaceChatAuthor(actingTediId ?? "", "tedi", tediNames);
	return (
		<Text as="span" role="caption" tone="secondary">
			Asked by {name}
			{actingTediId ? `. ${acting.name} will apply it.` : null}
		</Text>
	);
}

export function ApprovalTrayRow({
	request,
	subject,
	alone,
	here,
	decision,
	busy,
	tediNames,
	onDecide,
	onOpenConversation,
}: {
	request: WaitingApproval;
	subject: string;
	alone: boolean;
	here: boolean;
	decision: ApprovalDecision | undefined;
	busy: boolean;
	tediNames: Record<string, string>;
	onDecide: (decision: ApprovalDecision) => void;
	onOpenConversation?: (conversationId: string) => void;
}) {
	const action = approvalAction(request);
	const page = webPageRequest(request);
	// An app draft is accepted or rejected as a whole, as on its card.
	const draft = appEditRequestFrom(request.input) !== null;
	const no = draft ? "Reject" : "Deny";
	const yes = draft ? "Accept" : "Approve";
	const text = (
		<>
			<Text as="span" role="body" className="workspace-chat-tray-title">
				{action ? (
					<>
						{action.text}
						{action.code ? (
							<>
								{" "}
								<CodeInline>{action.code}</CodeInline>
							</>
						) : null}
					</>
				) : // Inside a group its name already says which item.
				alone ? (
					approvalLine(request)
				) : (
					approvalTitle(request)
				)}
			</Text>
			{page ? (
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="workspace-chat-tray-url"
				>
					{page.url}
				</Text>
			) : null}
			{request.requester ? (
				<Requester
					{...request.requester}
					actingTediId={request.actingTediId}
					tediNames={tediNames}
				/>
			) : null}
			{alone && !here ? (
				<Text as="span" role="caption" tone="secondary">
					Asked in another chat
				</Text>
			) : null}
		</>
	);
	return (
		<li className="workspace-chat-tray-row">
			{here ? (
				<Tooltip>
					<TooltipTrigger
						render={
							<Link
								className="workspace-chat-tray-item"
								href={`#approval-${request.approvalId}`}
								variant="plain"
							/>
						}
					>
						{text}
					</TooltipTrigger>
					<TooltipContent>Show the proposal in the conversation</TooltipContent>
				</Tooltip>
			) : onOpenConversation ? (
				<Button
					className="workspace-chat-tray-item"
					multiline
					onClick={() => onOpenConversation(request.conversationId)}
					title="Open the chat that asked"
					variant="ghost"
				>
					{text}
				</Button>
			) : (
				<span className="workspace-chat-tray-item">{text}</span>
			)}
			<Button
				aria-label={`${no} ${subject}`}
				disabled={busy || decision !== undefined}
				onClick={() => onDecide("deny")}
				size="sm"
				variant="outline"
			>
				{no}
			</Button>
			<Button
				aria-label={`${yes} ${subject}`}
				disabled={busy || decision !== undefined}
				onClick={() => onDecide("approve")}
				size="sm"
			>
				{decision === "approve" ? (draft ? "Accepting…" : "Approving…") : yes}
			</Button>
		</li>
	);
}
