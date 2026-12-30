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
	personalChange,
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

const CHANGE_LINES = 4;
const CHANGE_LINE_CHARS = 160;

/** The lines of a change, cut to fit; says when some are left out. */
function ChangeLines({ lines }: { lines: string[] }) {
	const given = lines.filter((line) => line.trim());
	const hidden = given.length - CHANGE_LINES;
	return (
		<Text as="span" role="caption" className="workspace-chat-tray-lines">
			{given
				.slice(0, CHANGE_LINES)
				.map((line) =>
					line.length > CHANGE_LINE_CHARS
						? `${line.slice(0, CHANGE_LINE_CHARS - 1)}…`
						: line,
				)
				.join("\n")}
			{hidden > 0
				? `\n… and ${hidden} more ${hidden === 1 ? "line" : "lines"}`
				: null}
		</Text>
	);
}

export function ApprovalTrayRow({
	request,
	subject,
	alone,
	groupKey,
	position,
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
	groupKey: string;
	position: string;
	here: boolean;
	decision: ApprovalDecision | undefined;
	busy: boolean;
	tediNames: Record<string, string>;
	onDecide: (decision: ApprovalDecision) => void;
	onOpenConversation?: (conversationId: string) => void;
}) {
	const action = approvalAction(request);
	const change = personalChange(request.input);
	const page = webPageRequest(request);
	// An app draft is accepted or rejected as a whole, as on its card.
	const draft = appEditRequestFrom(request.input) !== null;
	const no = draft ? "Reject" : "Deny";
	const yes = draft ? "Accept" : "Approve";
	const text = (
		<>
			<Text as="span" role="body" className="workspace-chat-tray-title">
				{change ? (
					`${change.title}${change.lines.length ? ":" : ""}`
				) : action ? (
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
			{change?.lines.length ? <ChangeLines lines={change.lines} /> : null}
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
			<Text as="span" role="caption" tone="secondary">
				{position}
				{!here ? " · Asked in another chat" : ""}
			</Text>
		</>
	);
	return (
		<li
			className="workspace-chat-tray-row"
			data-tray-row={request.approvalId}
			data-tray-group={groupKey}
			data-tray-top={alone || undefined}
		>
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
					<TooltipContent>Show the proposal in the chat</TooltipContent>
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
				<span tabIndex={-1} className="workspace-chat-tray-item">
					{text}
				</span>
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
