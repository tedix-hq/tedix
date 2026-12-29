import { appEditRequestFrom } from "@/lib/app-edit-approval";
import type {
	ApprovalNotice,
	ApprovalRun,
	ChatApproval,
	WaitingApproval,
} from "@/lib/workspace-chat-state";
import type { ApprovalDecision } from "@/lib/workspace-chat-protocol";
import {
	approvalTitle,
	webPageRequest,
} from "@/lib/workspace-chat-web-approval";
import { asRecord } from "@tedix/api-contract/utils/is-record";

/** The item a proposal is for, when it names one. */
export function approvalTarget(approval: ChatApproval): string | null {
	if (approval.target?.title) return approval.target.title;
	const input = approval.input;
	if (input && typeof input === "object" && !Array.isArray(input)) {
		const title = (input as Record<string, unknown>).title;
		if (typeof title === "string" && title.trim()) return title;
		// A new app is named, not titled.
		const name = (input as Record<string, unknown>).name;
		if (typeof name === "string" && name.trim()) return name;
	}
	return null;
}

/** One line for a request: "Editing document blocks: Plan". */
export function approvalLine(approval: ChatApproval): string {
	const target = approvalTarget(approval);
	return `${approvalTitle(approval)}${target ? `: ${target}` : ""}`;
}

/**
 * What will happen if the person approves, in plain words: "Run on Aaron's
 * MacBook:" with the command as `code`, or "Using the tedi's tool
 * send_email to ana@example.com". `code` is cut short; Technical details
 * keeps the whole request.
 */
export type ApprovalAction = { text: string; code?: string };

const ACTION_CODE_CHARS = 120;

function text(value: unknown): string | null {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return null;
}

const MACHINE_ACTIONS: Record<string, { verb: string; field: string }> = {
	run_command: { verb: "Run on", field: "command" },
	control_mac: { verb: "Control the Mac on", field: "task" },
	browser_tab: { verb: "Use a browser tab on", field: "action" },
	terminal_open: { verb: "Open a terminal on", field: "command" },
	terminal_write: { verb: "Type into a terminal on", field: "text" },
	write_file: { verb: "Write a file on", field: "path" },
	edit_file: { verb: "Edit a file on", field: "path" },
	open_workspace: { verb: "Open a workspace on", field: "name" },
	close_workspace: { verb: "Close a workspace on", field: "workspace" },
	list_folder: { verb: "List a folder on", field: "path" },
	read_file: { verb: "Read a file on", field: "path" },
};

/** Who receives it and how much, when the request names them. */
function recipientAndAmount(args: Record<string, unknown> | null): string {
	if (!args) return "";
	const to = [args.to, args.recipient, args.recipients, args.email]
		.flatMap((value) => (Array.isArray(value) ? value : [value]))
		.map(text)
		.filter((value): value is string => value !== null);
	const amount = text(args.amount);
	const currency = text(args.currency);
	return [
		to.length
			? ` to ${to.slice(0, 3).join(", ")}${to.length > 3 ? ` and ${to.length - 3} more` : ""}`
			: "",
		amount ? ` for ${amount}${currency ? ` ${currency}` : ""}` : "",
	].join("");
}

export function approvalAction(approval: ChatApproval): ApprovalAction | null {
	const input = asRecord(approval.input);
	const machine = text(input?.machine);
	const tool = text(input?.tool);
	if (input && machine && tool) {
		const args = asRecord(input.input);
		if (tool === "push_branch" && args) {
			const folder = text(args.folder) ?? text(args.workspace);
			return {
				text: folder
					? `Push branch from ${folder} on ${machine}`
					: `Push branch from ${machine}`,
				code: `${text(args.branch)} → ${text(args.remote)} at ${text(args.commit)}`,
			};
		}
		const action = MACHINE_ACTIONS[tool];
		const code = action ? text(args?.[action.field]) : null;
		const label = action
			? `${action.verb} ${machine}`
			: `Use ${tool} on ${machine}`;
		if (!code) return { text: label };
		return {
			text: `${label}:`,
			code:
				code.length > ACTION_CODE_CHARS
					? `${code.slice(0, ACTION_CODE_CHARS - 1)}…`
					: code,
		};
	}
	// A tedi's tool: { tool, args }.
	if (input && tool && "args" in input)
		return {
			text: `${approval.title.trim()}: ${tool}${recipientAndAmount(asRecord(input.args))}`,
		};
	const extra = recipientAndAmount(input);
	return extra ? { text: `${approvalLine(approval)}${extra}` } : null;
}

/**
 * What a change to a person's current priorities (`person.savePriorities`)
 * does to the saved list, and its lines. Its title says "Saving" even when it
 * removes them all.
 */
function prioritiesChange(
	value: unknown,
): { title: string; lines: string[] } | null {
	const input = asRecord(value);
	if (typeof input?.replace !== "boolean" || typeof input.text !== "string")
		return null;
	if (!input.text) return { title: "Remove all saved priorities", lines: [] };
	return {
		title: input.replace
			? "Replace all saved priorities with"
			: "Add to saved priorities",
		lines: input.text.split("\n"),
	};
}

const ROUTING_SCOPES: Record<string, string> = {
	organization: "the organization",
	project: "project",
	work_item: "Work Item",
	owner: "member",
};

const SUPPORT_LINES = [
	["title", "Title"],
	["expected", "Expected"],
	["actual", "What happened"],
	["steps", "Steps"],
	["impact", "Impact"],
	["page", "Page"],
	["lastError", "Last error"],
	["retest", "Tried the answer"],
	["ticketId", "Adds to request"],
] as const;

/**
 * What a change through `env.settings` does, for the ones that always ask: a
 * rule, whose approval here also makes it active, routing, promoting an agent version, and a request to Tedix Support, whose
 * lines are the whole text that is sent.
 */
function settingsChange(
	value: unknown,
): { title: string; lines: string[] } | null {
	const input = asRecord(value);
	if (!input) return null;
	if (text(input.expected) && text(input.actual) && text(input.observedAt))
		return {
			title: "Send this to Tedix Support",
			lines: SUPPORT_LINES.flatMap(([field, label]) => {
				const line = text(input[field]);
				return line ? [`${label}: ${line}`] : [];
			}),
		};
	if (text(input.versionId) && Object.keys(input).length === 1)
		return {
			title: "Promote an agent version",
			lines: [`Version: ${input.versionId}`],
		};
	const rule = text(input.text);
	if (input.action === "create" && rule)
		return {
			title:
				input.scope === "personal"
					? "Add a personal rule"
					: "Add a team rule for everyone",
			lines: rule.split("\n"),
		};
	if (input.action === "update" && text(input.ruleId) && rule)
		return { title: "Change a rule to", lines: rule.split("\n") };
	const scope = ROUTING_SCOPES[String(input.scope)];
	if (!scope || !("mode" in input || "patch" in input)) return null;
	const target = [scope, text(input.scopeId)].filter(Boolean).join(" ");
	if ("mode" in input)
		return {
			title: `${input.mode === null ? "Remove the routing mode of" : "Set the routing mode of"} ${target}`,
			lines: [
				...(input.mode === null ? [] : [`Mode: ${text(input.mode)}`]),
				...(input.economySuccessFloor === undefined
					? []
					: [`Lowest success rate: ${text(input.economySuccessFloor)}`]),
			],
		};
	const patch = asRecord(input.patch);
	return {
		title: `${patch ? "Change the preferred agents and models of" : "Remove the preferred agents and models of"} ${target}`,
		lines: Object.entries(patch ?? {}).map(
			([field, change]) => `${field}: ${JSON.stringify(change)}`,
		),
	};
}

/** A change to the person's own things that its card spells out line by line. */
export function personalChange(
	value: unknown,
): { title: string; lines: string[] } | null {
	return prioritiesChange(value) ?? settingsChange(value);
}

/** The requests waiting on one thing: a file, an app, a site. */
export type ApprovalGroup = {
	/** Stable while the group has requests; names what is being changed. */
	key: string;
	title: string;
	/** Oldest first, the order they are approved in. */
	requests: WaitingApproval[];
	/** None of its requests was raised in the open chat. */
	askedElsewhere: boolean;
};

/**
 * What a request changes. An existing file or app is known by its id, so two
 * edits of one document share a group even after a rename; a web page by its
 * site; anything new by what it does and what it is called.
 */
function groupOf(approval: WaitingApproval): { key: string; title: string } {
	const page = webPageRequest(approval);
	if (page) return { key: `site:${page.site}`, title: page.site };
	if (approval.target)
		return { key: `file:${approval.target.id}`, title: approval.target.title };
	// Never folded together: a group would hide what each one saves or removes.
	if (personalChange(approval.input))
		return { key: `personal:${approval.approvalId}`, title: approval.title };
	const edit = appEditRequestFrom(approval.input);
	const named = approvalTarget(approval);
	if (edit) return { key: `app:${edit.appId}`, title: named ?? approval.title };
	return named
		? { key: `new:${approval.title}:${named}`, title: named }
		: { key: `action:${approval.title}`, title: approval.title };
}

/**
 * Groups the workspace's waiting requests by what each one changes. The
 * groups the open chat asked for come first and the ones asked elsewhere
 * after them; within each, the group holding the oldest request leads.
 * `waiting` arrives oldest first and every group keeps that order.
 */
export function approvalGroups(
	waiting: readonly WaitingApproval[],
	conversationId: string | null,
): ApprovalGroup[] {
	const groups = new Map<string, ApprovalGroup>();
	for (const request of waiting) {
		const { key, title } = groupOf(request);
		const group = groups.get(key);
		const elsewhere = request.conversationId !== conversationId;
		if (group) {
			group.requests.push(request);
			group.askedElsewhere &&= elsewhere;
		} else
			groups.set(key, {
				key,
				title,
				requests: [request],
				askedElsewhere: elsewhere,
			});
	}
	const all = [...groups.values()];
	return [
		...all.filter((group) => !group.askedElsewhere),
		...all.filter((group) => group.askedElsewhere),
	];
}

/** How many requests were raised outside the open chat. */
export function askedElsewhereCount(
	waiting: readonly WaitingApproval[],
	conversationId: string | null,
): number {
	return waiting.filter((request) => request.conversationId !== conversationId)
		.length;
}

/**
 * The order a run decides requests in: approving goes oldest first, because
 * a later change may build on an earlier one; denying goes newest first, so
 * nothing is withdrawn from under a request that was written after it.
 */
export function approvalRunOrder(
	requests: readonly WaitingApproval[],
	decision: ApprovalDecision,
): string[] {
	const ids = requests.map((request) => request.approvalId);
	return decision === "approve" ? ids : ids.reverse();
}

/** "Approving 2 of 5…" while a run works through its requests. */
export function approvalRunProgress(
	run: ApprovalRun,
	waiting: readonly WaitingApproval[],
): string {
	const total = run.requests.length;
	const left = run.requests.filter((request) =>
		waiting.some((item) => item.approvalId === request.approvalId),
	).length;
	const current = Math.min(total - left + 1, total);
	return `${run.decision === "approve" ? "Approving" : "Denying"} ${current} of ${total}…`;
}

/** What a decision that did not go as asked tells the person. */
export function approvalNoticeText(notice: ApprovalNotice): string {
	if (notice.kind === "disconnected")
		return `The connection dropped before every answer came back. Check what is still waiting before you ${notice.decision === "approve" ? "approve" : "deny"} again.`;
	const name = notice.request
		? `“${approvalLine(notice.request)}”`
		: "One request";
	if (notice.kind === "already_decided")
		return `${name} was already decided by someone else.`;
	const approving = notice.decision === "approve";
	const why =
		notice.reason === "unknown"
			? `${name}: ${notice.error ?? "Result unknown. Check the destination before trying again."}`
			: notice.reason === "failed"
				? `${name} could not be applied${notice.error ? `: ${notice.error.trim().replace(/[.\s]+$/, "")}` : ""}.`
				: approving
					? `${name} was denied by someone else.`
					: `${name} was approved before it could be denied.`;
	if (notice.total === 1) return why;
	const rest = notice.total - notice.done - 1;
	return `${approving ? "Approved" : "Denied"} ${notice.done} of ${notice.total}. ${why}${rest > 0 ? " The rest are still waiting." : ""}`;
}
