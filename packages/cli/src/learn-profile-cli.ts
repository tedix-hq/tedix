import type { SessionFacts } from "./learn-facts";
import { parseLearningDate } from "./learn-options";
import { SUMMARY_BATCH } from "./learn-profile-digest";
import type { ActionLink } from "./learn-profile-document";
import type { PersonProfile } from "./learn-profile-insights";
import type { Meter } from "./learn-profile-model";
import { usageStats } from "./learn-profile-stats";
import type { Workstream } from "./learn-profile-workstream-types";
import { unknownOptionError } from "./unknown-option";

export function profileOptions(args: string[]) {
	const options = {
		dryRun: false,
		noUpload: false,
		json: false,
		since: "",
		space: "",
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const value = () => {
			const v = args[++i];
			if (!v || v.startsWith("--")) throw new Error(`${arg} needs a value`);
			return v;
		};
		if (arg === "--dry-run") options.dryRun = true;
		else if (arg === "--no-upload") options.noUpload = true;
		else if (arg === "--json") options.json = true;
		else if (arg === "--since")
			options.since = parseLearningDate(value(), "--since").toISOString();
		else if (arg === "--space") options.space = value();
		else if (arg === "--no-model")
			throw new Error(
				"learn profile needs your local model; use --dry-run to count without it",
			);
		else
			throw unknownOptionError("learn profile", arg, [
				"--dry-run",
				"--no-upload",
				"--json",
				"--since",
				"--space",
				"--no-model",
			]);
	}
	return options;
}

export function formatDryRunReport(
	input: {
		files: number;
		sessions: SessionFacts[];
		kinds: Array<[string, number]>;
		pending: number;
	},
	json: boolean,
): string {
	const { files, sessions, kinds, pending } = input;
	const stats = usageStats(sessions);
	const report = {
		files,
		sessions: sessions.length,
		kinds: Object.fromEntries(kinds),
		pendingSummaries: pending,
		modelCalls: Math.ceil(pending / SUMMARY_BATCH) + 3,
		commits: stats.commits,
		workItems: stats.workItems,
		from: stats.from,
		to: stats.to,
	};
	return json
		? JSON.stringify(report)
		: `  ${pending} need a summary (about ${report.modelCalls} model calls); ${stats.commits} commits and ${stats.workItems} Work Items seen. Dry run: nothing sent.`;
}

export type ProfileReport = ReturnType<typeof profileReport> & {
	document?: string;
	workspaceId?: string;
	documentError?: string;
};

export function profileReport(input: {
	files: number;
	sessions: number;
	workstreams: Workstream[];
	profile: PersonProfile;
	actions: ActionLink[];
	withdrawn: string[];
	model: string;
	meter: Meter;
	seconds: number;
	preview: string;
}) {
	const { workstreams, profile, actions, meter } = input;
	return {
		files: input.files,
		sessions: input.sessions,
		workstreams: workstreams.length,
		active: workstreams.filter((w) => w.status !== "done").length,
		openLoops: workstreams.reduce(
			(n, w) => n + (w.status === "done" ? 0 : w.openLoops.length),
			0,
		),
		workflows: profile.workflows.length,
		people: profile.people.length,
		proposals: actions.filter((a) => a.state === "proposed").length,
		withdrawn: input.withdrawn,
		actions: actions.map((a) => ({
			title: a.title,
			state: a.state,
			link: a.link,
		})),
		model: input.model,
		modelCalls: meter.calls,
		failedCalls: meter.failed,
		reused: meter.cached,
		costUsd: Math.round(meter.costUsd * 100) / 100,
		seconds: input.seconds,
		preview: input.preview,
	};
}

export function formatProfileReport(
	report: ProfileReport,
	json: boolean,
): string[] {
	if (json) return [JSON.stringify(report)];
	return [
		`  ${report.workstreams} workstreams (${report.active} active), ${report.openLoops} open loops, ${report.workflows} workflows, ${report.proposals} new proposals; ${report.modelCalls} model calls, $${report.costUsd}, ${report.seconds}s.`,
		report.document
			? `What Tedix knows about you: ${report.document}`
			: `Not uploaded${report.documentError ? ` (${report.documentError})` : ""}; local preview: ${report.preview}`,
	];
}
