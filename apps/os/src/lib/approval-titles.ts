/**
 * Plain-language titles for approval requests and tool calls.
 *
 * Older approval rows (and some current ones) carry a raw tool slug as their
 * title: `example-unified:tedi_146194__run_skill_workflow`, `Run
 * work.create_work_items`, `Approve Kernel write: gmail.create_draft on
 * gmail-tedix`. People should read what the action does, not its wire name,
 * so the OS formats those here. A title that already reads as a sentence is
 * returned unchanged.
 */

import { stripRetryNote } from "@tedix/api-contract/utils/approval-decision";
import { approvalTarget } from "./approval-inputs";

const APP_SUFFIXES = /[-_](?:tedix|unified|mcp|app)$/i;

/** `google-gmail-tedix` → `Google Gmail`; `example-unified` → `Example`. */
export function appLabel(slug: string | null | undefined): string | null {
	const base = slug?.trim().replace(APP_SUFFIXES, "").replace(APP_SUFFIXES, "");
	if (!base) return null;
	if (/^tedix$/i.test(base)) return "Tedix";
	return base
		.split(/[-_\s]+/)
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");
}

function words(identifier: string): string {
	return identifier
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_\-.]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

/** Tool names say "os output" and "os gadget"; people see files and apps. */
function plainNouns(value: string): string {
	return value
		.replace(/\bos output(s?)\b/g, "file$1")
		.replace(/\bos gadget(s?)\b/g, "app$1")
		.replace(/\bos (?=[a-z])/g, "");
}

function sentence(value: string): string {
	return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function stringArg(
	args: Record<string, unknown> | null | undefined,
	keys: readonly string[],
): string | null {
	for (const key of keys) {
		const value = args?.[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return null;
}

const UUID_PATTERN =
	/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const UUID_WITH_WRAPPERS =
	/(?:\s*[:—–-]\s*)?(?:\(\s*)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\s*\))?/gi;
const OWNER_ROLE_NOTE =
	/\.?\s*Only an owner(?: or admin)? can run this tool\.?\s*$/i;
const GATEWAY_CONTEXT_TAIL = /\.?\s+In\s+[^.]+\s+for\s+[^()]+\([^)]+\)\.?\s*$/i;
const GATEWAY_CONTEXT_FULL = /^In\s+(.+?)\s+for\s+(.+?)\s*\([^)]+\)\.?$/i;
const TOOL_UNAVAILABLE =
	/^Tool(?:\s+(?:"([^"]+)"|(\S+)))?\s+is no longer available on\s+(\S+)\.?$/i;

/** Remove raw UUIDs from user-facing approval copy without breaking sentences. */
export function stripRawUuids(value: string): string {
	return value
		.replace(UUID_WITH_WRAPPERS, "")
		.replace(/\(\s*\)/g, "")
		.replace(/\s+([.,;:])/g, "$1")
		.replace(/\s{2,}/g, " ")
		.replace(/[\s:—–-]+$/, "")
		.trim();
}

/** Drop the gateway's trailing role and "In <app> for <person> (<org>)" suffix. */
export function stripGatewayContext(value: string): string {
	return value
		.replace(OWNER_ROLE_NOTE, "")
		.replace(GATEWAY_CONTEXT_TAIL, "")
		.replace(/\.+$/, "")
		.trim();
}

/**
 * Format one `decision.details` entry for display on an approval card:
 * rewrites gateway context lines in plain English, hides raw `Tool: <slug>`
 * lines (which stay in the collapsible technical details), and drops UUIDs.
 */
export function plainApprovalDetail(detail: string): string | null {
	const trimmed = detail.trim();
	if (!trimmed) return null;
	if (/^Tool:\s*\S+$/i.test(trimmed)) return null;
	const context = trimmed.match(GATEWAY_CONTEXT_FULL);
	if (context?.[1] && context[2]) {
		const app = appLabel(context[1].replace(/\s+/g, "-"));
		const person = stripRawUuids(context[2]);
		if (!person) return null;
		return app && app !== "Tedix" ? `In ${app} for ${person}` : `For ${person}`;
	}
	const colon = trimmed.indexOf(":");
	if (colon > 0) {
		const key = trimmed.slice(0, colon).trim();
		const value = stripRawUuids(trimmed.slice(colon + 1));
		if (!value) return null;
		return `${key}: ${value}`;
	}
	const cleaned = stripRawUuids(trimmed);
	return cleaned || null;
}

/** Plain-English wording for a failed owner tool execution error. */
export function plainExecutionError(
	error: string,
	where: string | null,
): string {
	const trimmed = error.trim();
	const unavailable = trimmed.match(TOOL_UNAVAILABLE);
	if (unavailable) {
		const app = where ?? appLabel(unavailable[3]) ?? "the app";
		return `This action is no longer available in ${app}. The action did not run.`;
	}
	const cleaned = stripRawUuids(trimmed);
	return cleaned ? `Failed: ${cleaned}` : "Failed";
}

/**
 * The verb phrase for one tool: `work.create_work_items` → `Create work
 * items`; `tedi_146194__run_skill_workflow` → `Run skill`. The namespace
 * before the last dot and any `<prefix>__` routing prefix are routing detail.
 */
export function plainToolTitle(
	toolName: string,
	args?: Record<string, unknown> | null,
): string {
	const bare = toolName
		.trim()
		.replace(/^.*[.:]/, "")
		.replace(/^[a-z0-9_-]+__/i, "");
	if (/^run_skill(?:_workflow)?$|^start_skill(?:_run)?$/i.test(bare)) {
		const skill = stringArg(args, [
			"skillName",
			"skillTitle",
			"skillSlug",
			"slug",
			"skill",
		]);
		return skill ? `Run skill: ${sentence(words(skill))}` : "Run a skill";
	}
	return sentence(plainNouns(words(bare))) || toolName;
}

const SLUG_TOKEN = /^[\w-]+(?:[.:][\w-]+)+$|^[a-z0-9]+(?:_[a-z0-9]+)+$/i;
const KERNEL_WRITE = /^approve kernel write:\s*(\S+)\s+on\s+(\S+)\s*$/i;
const VERB_SLUG = /^(?:run|approve|call|use)\s+(\S+?)…?$/i;

/** `app:tool` or `tool` from one slug-shaped token. */
function splitSlug(token: string): { app: string | null; tool: string } {
	const colon = token.indexOf(":");
	return colon > 0
		? { app: token.slice(0, colon), tool: token.slice(colon + 1) }
		: { app: null, tool: token };
}

type TitlePayload = {
	toolName?: unknown;
	toolId?: unknown;
	appSlug?: unknown;
	args?: unknown;
} | null;

/**
 * The title a person reads for one approval: what it does, then who it
 * reaches or what it is about when its inputs say so.
 */
export function plainApprovalTitle(
	title: string,
	payload?: TitlePayload,
): string {
	return withApprovalTarget(plainActionTitle(title, payload), payload);
}

/** Add who or what an action is for, unless the title already names it. */
export function withApprovalTarget(
	title: string,
	payload?: TitlePayload,
): string {
	const target = approvalTarget(payload?.args);
	if (!target) return title;
	const bare = target.replace(/^to /, "").replace(/^“|”$|…”$/g, "");
	return title.toLowerCase().includes(bare.toLowerCase())
		? title
		: `${title.replace(/\.$/, "")} ${target}`;
}

/**
 * The action alone. `title` is the backend title; `payload` supplies the
 * exact tool and app when the request carries them.
 */
export function plainActionTitle(
	title: string,
	payload?: TitlePayload,
): string {
	// The gateway's retry note ("Nothing has run yet; …", "After deciding in
	// Tedix OS, retry …") and trailing role/org suffix are context, not the action's name.
	const stripped = stripRetryNote(title).trim();
	const hasGatewayTail =
		OWNER_ROLE_NOTE.test(stripped) || GATEWAY_CONTEXT_TAIL.test(stripped);
	const raw = hasGatewayTail ? stripGatewayContext(stripped) : stripped;
	const args =
		payload?.args && typeof payload.args === "object"
			? (payload.args as Record<string, unknown>)
			: null;
	const fallbackTool =
		typeof payload?.toolName === "string"
			? payload.toolName
			: typeof payload?.toolId === "string"
				? payload.toolId
				: "";
	const fallbackApp =
		typeof payload?.appSlug === "string" ? payload.appSlug : null;
	const withApp = (tool: string, app: string | null) => {
		const action = plainToolTitle(tool, args);
		const label = appLabel(app);
		return label &&
			label !== "Tedix" &&
			!action.toLowerCase().startsWith(label.toLowerCase())
			? `${action} in ${label}`
			: action;
	};
	const kernel = raw.match(KERNEL_WRITE);
	if (kernel?.[1]) return withApp(kernel[1], kernel[2] ?? null);
	const verb = raw.match(VERB_SLUG);
	if (verb?.[1] && SLUG_TOKEN.test(verb[1])) {
		const { app, tool } = splitSlug(verb[1]);
		return withApp(tool, app ?? fallbackApp);
	}
	if (!raw || SLUG_TOKEN.test(raw)) {
		const { app, tool } = splitSlug(raw || fallbackTool);
		if (!tool) return title;
		return withApp(tool, app ?? fallbackApp);
	}
	if (UUID_PATTERN.test(raw)) {
		const cleaned = stripRawUuids(raw);
		if (cleaned) return plainNouns(cleaned);
		if (fallbackTool) {
			const { app, tool } = splitSlug(fallbackTool);
			if (tool) return withApp(tool, app ?? fallbackApp);
		}
	}
	return plainNouns(raw);
}
