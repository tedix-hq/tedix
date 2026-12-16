import { formatPercentPoints } from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import {
	EXECUTOR_NAMES,
	checkAgainDesc,
	type PanelActionDesc,
} from "./desktop-panel";
import { nextFix } from "./desktop-panel-fixes";
import type { PanelState, Routing } from "./desktop-shell";

/** "just now", "5 min ago", "at 14:02": when the last look for updates ended. */
export function whenChecked(at: number | undefined): string {
	if (!at) return "";
	const minutes = Math.floor((Date.now() - at) / 60_000);
	if (minutes < 1) return "checked just now";
	if (minutes < 60) return `checked ${minutes} min ago`;
	return `checked at ${formatDateTime(new Date(at), {
		hour: "2-digit",
		minute: "2-digit",
	})}`;
}

export interface VersionItem {
	title: string;
	sub: string;
	working?: string;
	tone?: "good" | "warn" | "bad";
	controls: PanelActionDesc[];
}

/**
 * The version row says what the sidebar entry says: checking, downloading
 * with its percent, ready, failed with Try again, or up to date and when.
 */
export function versionItem(now: PanelState): VersionItem {
	const { cli } = now.setup;
	const { update } = now.app;
	const failedCli = cli.update?.ok === false && !cli.updating;
	const working = cli.updating
		? "Updating…"
		: update.kind === "working"
			? update.text
			: "";
	const ready = now.app.updateReady || now.app.cliOffer;
	const apply = (
		label: string,
		kind: "primary" | "plain",
	): PanelActionDesc => ({
		label,
		kind,
		command: { type: "panel", name: "apply-update" },
		pending: "Updating…",
		key: "apply-update",
	});
	const check = (label: string): PanelActionDesc => ({
		label,
		kind: "plain",
		command: { type: "panel", name: "check-updates" },
		pending: "Checking…",
		key: "check-updates",
	});
	const sub = working
		? working
		: update.kind === "failed"
			? (now.app.updateFailure ?? update.text)
			: update.kind === "done"
				? update.text
				: ready
					? `Update ready${now.app.updateReady ? ` · ${now.app.updateReady}` : ""}`
					: now.app.updateCheckFailure
						? ""
						: now.app.checked && now.app.checked !== "Up to date"
							? now.app.checked
							: ["Up to date", whenChecked(now.app.checkedAt)]
									.filter(Boolean)
									.join(" · ");
	return {
		title: `Tedix ${now.app.version}`,
		sub,
		working: working || undefined,
		tone:
			update.kind === "failed"
				? "bad"
				: !working &&
					  !ready &&
					  now.app.checked &&
					  now.app.checked !== "Up to date"
					? "warn"
					: update.kind === "done"
						? "good"
						: undefined,
		controls: [
			working
				? {
						label: working.replace(/ \d+%$/, "").replace(/ for updates…$/, "…"),
						kind: "plain",
						disabled: true,
						key: "update-working",
					}
				: update.kind === "failed"
					? apply("Try again", "plain")
					: ready
						? apply(
								now.app.updateReady ? "Restart to update" : "Update",
								"primary",
							)
						: check("Check for updates"),
			!working &&
				ready &&
				update.kind === "ready" &&
				check("Check for updates"),
			failedCli &&
				cli.other && {
					label: "Go back",
					kind: "quiet",
					command: { type: "panel", name: "cli-back" },
					pending: "Going back…",
					disabled: now.busy,
				},
		].filter((control): control is PanelActionDesc => Boolean(control)),
	};
}

export interface CheckItem {
	title: string;
	tone?: "warn";
	controls: PanelActionDesc[];
	details: string;
}

/**
 * Check this Mac: runs every setup check again and says the first thing to
 * fix in one sentence, with the button that fixes it.
 */
export function checkItem(now: PanelState): CheckItem {
	const { cli } = now.setup;
	const next = nextFix(now);
	const details = [
		`Tedix ${now.app.version}`,
		now.app.updateFailure,
		`Command-line tool ${cli.version || "not found"} (${cli.kind})`,
		now.summary,
		cli.update?.text,
		next?.text,
		now.setup.reachDetail,
	]
		.filter(Boolean)
		.join("\n");
	return {
		title: now.setup.looking
			? "Checking this Mac…"
			: (next?.text ?? "Everything on this Mac works"),
		tone: next && !now.setup.looking ? "warn" : undefined,
		controls: [
			!now.setup.looking && next?.fix,
			// A fix that is itself a check makes a second check button needless.
			!next?.fix?.recheck && checkAgainDesc("Check this Mac"),
			next && {
				label: "Copy details",
				kind: "quiet",
				command: { type: "copy", text: details },
				done: "Copied",
			},
		].filter((control): control is PanelActionDesc => Boolean(control)),
		details,
	};
}

const tasksStopped = (now: PanelState) =>
	!now.app.paused &&
	((Boolean(now.app.problem) && now.app.runnerState !== "starting") ||
		now.status.runners.some(
			(runner) => runner.enabled && !runner.running && runner.problem,
		));
export { tasksStopped };

/** The tool's own usage report, cut to what a person can act on. */
export function plainUsage(text: string, toolName: string): string {
	const prefix = new RegExp(`^${toolName.replace(/[^\w]/g, "\\$&")}\\s+`, "i");
	const windows = [
		...text.matchAll(
			/([A-Za-z0-9][\w -]*?): (\d+)% used(?: \([^)]*\))?(?:, resets ([A-Z][a-z]{2} \d{1,2}))?/g,
		),
	].map(([, name = "", used, reset]) => {
		const period = name.trim().replace(prefix, "").toLowerCase();
		const label = /^\d+h$/.test(period)
			? `${period.slice(0, -1)}-hour`
			: period;
		return `${formatPercentPoints(Number(used))} of ${label} limit used${reset ? ` · resets ${reset}` : ""}`;
	});
	return windows.slice(0, 2).join(" · ");
}

export interface SetupDetailsItem {
	title: string;
	sub: string;
	controls: PanelActionDesc[];
}

/** What setup found on this Mac, to send when an agent will not connect. */
export function setupDetails(now: PanelState): SetupDetailsItem {
	return {
		title: "Get help",
		sub:
			now.helpNote ||
			"If an agent will not connect, send Tedix support what Tedix found on this Mac. You see it and approve it before it is sent.",
		controls: [
			{
				label: "Get help",
				kind: "plain",
				command: { type: "panel", name: "get-help" },
				pending: "Opening…",
				key: "get-help",
			},
			{
				label: "Copy details",
				kind: "quiet",
				command: { type: "copy", text: now.setup.report },
				done: "Copied",
			},
		],
	};
}

const toolNames = (tools: string[]) =>
	tools.map((tool) => EXECUTOR_NAMES[tool] ?? tool).join(", then ");

export interface RoutingItem {
	title: string;
	sub?: string;
	plain?: boolean;
	action?: PanelActionDesc;
}

/** Which tool takes which tasks, in plain words. */
export function routingItems(routing: Routing): RoutingItem[] {
	const same = routing.rules.every(
		(rule) => toolNames(rule.tools) === toolNames(routing.rules[0]!.tools),
	);
	const changed = routing.changedAt
		? formatDateTime(new Date(routing.changedAt), {
				day: "numeric",
				month: "short",
			})
		: "";
	const clef = routing.clef;
	const items: RoutingItem[] = [
		...(clef
			? [
					{
						title:
							"Tedix picks the best agent for each task. If it cannot, these rules decide.",
						plain: true,
					},
				]
			: []),
		{
			title: same
				? `${clef ? "Otherwise every" : "Right now every"} task goes to ${toolNames(routing.rules[0]!.tools)}.`
				: clef
					? "Otherwise each kind of task goes to its own agent."
					: "Each kind of task goes to its own agent.",
			plain: true,
			sub: routing.file
				? `Set on this Mac${changed ? ` on ${changed}` : ""}.`
				: "Tedix's default.",
		},
	];
	if (!same)
		for (const rule of routing.rules)
			items.push({
				title: `${rule.kind} → ${toolNames(rule.tools)}`,
				plain: true,
			});
	if (routing.file)
		items.push({
			title: "Rules file",
			action: {
				label: "Open",
				kind: "plain",
				command: { type: "panel", name: "open-routing" },
			},
		});
	return items;
}
