import { chatScheduleWords } from "@tedix/api-contract/utils/chat-schedule-time";
import { firstRun, scheduleInput } from "./chat-schedules";
import {
	APPROVAL_MODE_TEXT,
	type ActionClass,
} from "@tedix/api-contract/utils/approval-holds";
import type { CallRefusedError } from "@tedix/agent-governance/wrap-binding";
import type { FolderChangePreview } from "@tedix/api-contract/schemas/local-folder";
import type { BindingName } from "./binding-names";
import { FOLDER_SECRET_RESOURCE } from "./approval-modes";
import { commandRuleScope } from "./command-rules";
import { boundedEventInput } from "./event-ledger";
import { stepLabel } from "./step-labels";
import { webApprovalTitle } from "./web";
import { newAppCardInput } from "./workspace-app-cards";
import type { TurnPolicy } from "./workspace-binding-call";
import { approvalParties, type TurnRow } from "./workspace-chat-rows";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { folderArchiveTitle } from "./file-actions";

export interface BindingApprovalCardContext {
	binding: BindingName;
	method: string;
	args: unknown[];
	stepId: string;
	policy: TurnPolicy;
	backgroundTask: boolean;
	ownComputer: boolean;
	appStepEffect: "read" | "write" | undefined;
}

// Only a pending review gets a larger inline copy. Do not change the
// event log default or the separate check for reusable command approvals.
const REVIEW_INPUT_CHARS = 32_000;

/** What a reminder or repeating task will do, for the person who approves it. */
function scheduleSentence(
	method: string,
	request: unknown,
	timeZone: string | null,
): string {
	if (method !== "scheduleTask" && method !== "remind") return "";
	const parsed = scheduleInput.safeParse(request);
	if (!parsed.success) return "";
	const { text: task, paused, ...timing } = parsed.data;
	const now = Date.now();
	let when: string;
	try {
		when = chatScheduleWords(
			{
				...timing,
				at: firstRun(timing, timeZone, now),
				timeZone: timeZone ?? undefined,
			},
			now,
		);
	} catch {
		// The call itself says what is wrong with its time.
		return "";
	}
	return `${paused ? "Save paused — " : ""}${when}: “${task}”${/[.!?]$/.test(task) ? "" : "."} `;
}

export function bindingApprovalCard(
	turnId: string,
	origin: TurnRow | undefined,
	error: CallRefusedError,
	call: BindingApprovalCardContext,
	card: {
		cls: ActionClass;
		appliesNow: boolean;
		target: { id: string; title: string } | null;
		mayRead: string[];
		change?: FolderChangePreview;
		/** The person's, for the day and time of a schedule. */
		timeZone: string | null;
	},
) {
	const {
		binding,
		method,
		args,
		stepId,
		policy,
		backgroundTask,
		ownComputer,
		appStepEffect,
	} = call;
	const { cls, appliesNow, target, mayRead, change } = card;
	const request = args[0];
	const archiveTitle =
		binding === "outputs" && method === "archive" && isRecord(request)
			? folderArchiveTitle(request.folder)
			: undefined;
	const review =
		binding === "machine" &&
		method === "call" &&
		(request as { tool?: unknown } | null)?.tool === "run_review";
	return {
		type: "approval.requested" as const,
		...approvalParties(origin),
		turnId,
		stepId,
		approvalId: error.record.id,

		title: review
			? "Asking Claude for a second opinion"
			: (archiveTitle ??
				(binding === "web" && method === "fetch"
					? webApprovalTitle(request)
					: null) ??
				(binding === "connections" ||
				(binding === "work" && method === "createFactory") ||
				(binding === "tedi" && method === "call") ||
				["team", "chat", "sharing"].includes(binding)
					? stepLabel(binding, method, request).label
					: stepLabel(binding, method, undefined, appStepEffect).label)),
		reason: error.decision.reason,
		reviewExplanation: review
			? (policy.shared
					? "Other people can open this workspace, so Tedix asks for approval before sending this review. "
					: "This chat is private. ") +
				"The computer owner pays for the review through their Claude plan. Claude reads only the text supplied for review and cannot run commands or change files."
			: error.record.resource === FOLDER_SECRET_RESOURCE
				? "Files like this can hold passwords and keys, so Tedix asks each time before a chat reads one."
				: cls === "always"
					? "This action needs a person's decision in every approval mode."
					: `${binding === "chat" ? scheduleSentence(method, request, card.timeZone) : ""}${APPROVAL_MODE_TEXT[policy.mode].label}: this ${backgroundTask ? "background task" : "action"} requires review.`,
		policy: error.decision.gate,
		input: change
			? { folderChange: change }
			: binding === "apps" && method === "create"
				? newAppCardInput(request, mayRead, !appliesNow)
				: boundedEventInput(
						binding === "apps" && method === "allowRead"
							? { ...(request as object), mayRead }
							: request,
						!appliesNow &&
							(binding === "outputs" ||
								binding === "connections" ||
								binding === "settings" ||
								(binding === "tedi" && method === "call"))
							? REVIEW_INPUT_CHARS
							: undefined,
					),
		...(target ? { target: { id: target.id, title: target.title } } : {}),
		...(appliesNow ? { automatic: true as const } : {}),
		...(ownComputer &&
		policy.mode !== "read_only" &&
		cls !== "always" &&
		boundedEventInput(request) === request &&
		commandRuleScope(error.record.resource, method, args)
			? { canAlwaysAllowCommand: true as const }
			: {}),
		// What Tedix always asks for is decided one at a time.
		...(!appliesNow && cls !== "always"
			? { approveAllInTurn: true as const }
			: {}),
	};
}
