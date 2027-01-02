import { isRecord } from "@tedix/api-contract/utils/is-record";
import { callKey } from "./machine-activity";
import type { ChatStep } from "./workspace-chat-state-types";

const actions = {
	open: ["Opened a page", "open a page"],
	navigate: ["Navigated to a page", "navigate to a page"],
	list: ["Checked open tabs", "check tabs"],
	snapshot: ["Read the page", "read the page"],
	read: ["Read the page", "read the page"],
	click: ["Clicked a control", "click a control"],
	type: ["Typed into a field", "type into a field"],
	scroll: ["Scrolled", "scroll"],
	hover: ["Pointed at an item", "point at an item"],
	press: ["Pressed a key", "press a key"],
	select: ["Chose an option", "choose an option"],
	drag: ["Dragged an item", "drag an item"],
	confirm: ["Did a step you allowed", "do a step that needs your answer"],
	wait_for: ["Waited for the page", "wait for the page"],
	screenshot: ["Took a screenshot", "take a screenshot"],
	take_picture: ["Took a screenshot", "take a screenshot"],
	record_video: ["Started recording", "start recording"],
	// Steps saved before the two names above.
	start_recording: ["Started recording", "start recording"],
	stop_recording: ["Stopped recording", "stop recording"],
	upload: ["Requested a file", "request a file"],
	handoff: ["Handed control to a person", "hand over control"],
	close: ["Closed the tab", "close the tab"],
	execute: ["Used the browser", "use the browser"],
	scrape: ["Read a page", "read a page"],
	takeover: ["Asked a person to take control", "request a handoff"],
	status: ["Checked who had control", "check control"],
} as const;
type Action = keyof typeof actions;
type Call = {
	key: string;
	at: string;
	name: string;
	args: unknown;
	result?: unknown;
	status: ChatStep["status"];
};
export type BrowserEntry = {
	key: string;
	at: string;
	action: string;
	site?: string;
	browser: "Desktop" | "Cloud";
	control: "Tedi" | "Person";
	status: ChatStep["status"];
};

function object(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		try {
			value = JSON.parse(
				value.replace(
					/^<<<external_(?:machine_tool|tedi_tool_result)>>>\n|\n<<<end_external_(?:machine_tool|tedi_tool_result)>>>$/g,
					"",
				),
			);
		} catch {
			return {};
		}
	}
	return isRecord(value) ? value : {};
}

function siteName(value: unknown) {
	if (typeof value !== "string") return;
	try {
		const url = new URL(value);
		if (url.protocol === "https:" || url.protocol === "http:")
			return url.hostname;
	} catch {
		/* Missing or truncated addresses have no trustworthy site. */
	}
}

const cloud = new Map<string, Action>([
	["browser_open", "open"],
	["browser_click", "click"],
	["browser_type", "type"],
	["browser_screenshot", "screenshot"],
	["browser_execute", "execute"],
	["browser_scrape", "scrape"],
	["request_browser_takeover", "takeover"],
	["get_browser_takeover_status", "status"],
]);

// A page can put arbitrary private data into a label or selector.
function actionLabel(
	action: Action,
	selector: unknown,
	status: ChatStep["status"],
) {
	const [done, verb] = actions[action];
	if (status === "error") return "Couldn’t " + verb;
	if (status === "running") return "Trying to " + verb;
	if (status === "unknown") return "Unconfirmed request to " + verb;
	if (typeof selector === "string") {
		if (
			action === "type" &&
			/^(?:input\[type="search"\]|#search|\[role="searchbox"\])$/i.test(
				selector,
			)
		)
			return "Typed into Search";
		const button =
			/^\[aria-label="(Post|Search|Next|Back|Save|Submit|Send|Continue|Cancel|Close)"\]$/.exec(
				selector,
			);
		if (action === "click" && button) return "Clicked " + button[1];
	}
	return done;
}

// Only a site and fixed labels may leave this projection. Neither a selector
// nor a target ID proves that the text entered there was safe to disclose.
function history(calls: Iterable<Call>): BrowserEntry[] {
	const sites = new Map<string, string>();
	const rows: BrowserEntry[] = [];
	for (const call of calls) {
		const desktop = call.name === "use_machine_browser";
		const outer = object(call.args);
		const args = desktop ? object(outer.request) : outer;
		const signedIn = call.name === "use_signed_in_site";
		const action = desktop || signedIn ? args.action : cloud.get(call.name);
		if (typeof action !== "string" || !Object.hasOwn(actions, action)) continue;
		const result = object(call.result);
		if (result.status === "browserApprovalRequired") continue;
		const response =
			desktop || result.status === "ok" ? object(result.result) : result;
		const tab = desktop
			? (args.tab ?? response.tab)
			: (args.tabId ?? response.tabId);
		const tabKey =
			typeof tab === "string"
				? JSON.stringify([desktop ? outer.machine : null, tab])
				: null;
		const reply =
			desktop && typeof result.result === "string"
				? result.result.replace(
						/^<<<external_machine_tool>>>\n|\n<<<end_external_machine_tool>>>$/g,
						"",
					)
				: "";
		const paused = reply.startsWith("Paused for human control.");
		const status =
			paused ||
			reply === "Browser busy" ||
			reply === "Outside approved site" ||
			// The person said no, or did not answer, so the step was not done.
			reply.startsWith("The person chose Not now in the tab") ||
			reply.startsWith("The tab asked the person before this step") ||
			reply === "The person ended your access to this tab." ||
			response.error ||
			result.error ||
			result.ok === false ||
			["failed", "expired", "refused"].includes(String(result.status))
				? "error"
				: ["pending", "claimed", "running"].includes(String(result.status))
					? "running"
					: call.status;
		const site =
			siteName(response.origin) ??
			siteName(args.url) ??
			(signedIn &&
			typeof args.site === "string" &&
			/^[a-z0-9.-]+\.[a-z]+$/i.test(args.site)
				? siteName("https://" + args.site)
				: undefined) ??
			(tabKey ? sites.get(tabKey) : undefined);
		if (tabKey && status === "ok") {
			if ((action === "open" || (desktop && action === "navigate")) && site)
				sites.set(tabKey, site);
			if (action === "close" || response.navigated === true)
				sites.delete(tabKey);
		}
		rows.push({
			key: call.key,
			at: call.at,
			browser: desktop ? "Desktop" : "Cloud",
			site,
			status,
			control:
				paused || (action === "handoff" && status === "ok") ? "Person" : "Tedi",
			action: paused
				? "Paused for a person"
				: actionLabel(action as Action, args.selector, status),
		});
	}
	return rows;
}

export function workspaceBrowserActivity(
	turns: readonly { turnId: string; steps: readonly ChatStep[] }[],
) {
	const calls: Call[] = [];
	for (const turn of turns)
		for (const step of turn.steps) {
			if (step.tool !== "machine.call" && step.tool !== "tedi.call") continue;
			const input = object(step.input);
			if (typeof input.tool !== "string") continue;
			const desktop = step.tool === "machine.call";
			if (desktop && input.tool !== "browser_tab") continue;
			calls.push({
				key: turn.turnId + ":" + step.stepId,
				at: step.finishedAt ?? step.startedAt,
				status: step.status,
				name: desktop ? "use_machine_browser" : input.tool,
				args: desktop
					? { request: input.input, machine: input.machine }
					: input.args,
				result: step.result,
			});
		}
	return history(calls);
}

export type BrowserEvent = {
	id?: string;
	kind: string;
	createdAt?: string;
	payload?: unknown;
	toolCallId?: string | null;
	runId?: string | null;
};
export function isBrowserEvent(event: BrowserEvent): event is BrowserEvent & {
	payload: Record<string, unknown> & { name: string };
	createdAt: string;
} {
	if (
		!event.kind.startsWith("tool.") ||
		!event.createdAt ||
		!isRecord(event.payload)
	)
		return false;
	const name = event.payload.name;
	return (
		typeof name === "string" &&
		(cloud.has(name) ||
			name === "use_machine_browser" ||
			name === "use_signed_in_site")
	);
}

export function homeBrowserActivity(events: readonly BrowserEvent[]) {
	const calls = new Map<string, Call>();
	for (const event of events) {
		if (!isBrowserEvent(event)) continue;
		const id = callKey(event);
		if (!id) continue;
		const key = JSON.stringify([event.runId, id]);
		const p = event.payload;
		if (event.kind === "tool.started") {
			const existing = calls.get(key);
			if (existing) {
				existing.args = p.arguments;
				continue;
			}
			calls.set(key, {
				key,
				name: event.payload.name,
				at: event.createdAt,
				args: p.arguments,
				status: "running",
			});
		} else if (
			event.kind === "tool.completed" ||
			event.kind === "tool.failed"
		) {
			const call = calls.get(key);
			calls.set(key, {
				key,
				name: event.payload.name,
				at: event.createdAt,
				args: call?.args,
				status: event.kind === "tool.failed" || p.ok === false ? "error" : "ok",
				result: p.resultPreview,
			});
		}
	}
	return history(
		[...calls.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
	);
}
