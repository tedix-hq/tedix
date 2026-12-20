import { dim, green, red, yellow } from "./format-colors";

export interface FactoryOptions {
	goal?: string;
	owner?: string;
	cadence?: string;
	everyHours?: string;
	output?: string;
	outputKind?: string;
	template?: string;
	slug?: string;
	name?: string;
	maxProposals?: string;
	workspaceId?: string;
	project?: string;
	dryRun?: boolean;
	runs?: number;
}

export function factoryUsage(): string {
	return [
		"tedix factory — build a factory from a goal and check that it delivers",
		"",
		"Verbs:",
		'  tedix factory create --goal "<what it delivers>" [--owner <tedi>]',
		"        [--cadence daily|twice_daily|hourly] [--every-hours <n>]",
		"        [--output <id or title>] [--output-kind document|sheet]",
		"        [--template report] [--name <text>]",
		"        [--slug <slug>] [--max-proposals <n>] [--workspace-id <uuid>]",
		"        [--project <KEY>] [--dry-run] [--json]",
		"  tedix factory status [<slug>] [--limit <runs>] [--json]",
		"  tedix factory pause <slug> [--json]",
		"  tedix factory resume <slug> [--json]",
		"  tedix factory archive <slug> [--json]",
		"",
		"`create` makes the Work project and objective, a scheduled lane skill from",
		"the template and a standing health Work Item in one call. Re-running it with",
		"the same slug changes nothing. Factories run daily by default, or twice",
		"daily, hourly or every N hours, at a minute other than :00 or :30.",
		"--output appends each run's summary to a Tedix document (a dated section)",
		"or sheet (a row). A title that matches no Output in --workspace-id is",
		"created on the first run.",
		"",
		"`status` gives each factory one verdict: healthy, idle (ran but delivered",
		"nothing), failing, not_firing, paused (schedule turned off) or pending.",
		"With a slug it lists the recent runs and what each delivered.",
		"",
		"`pause` and `resume` use improve_skills; `archive` uses archive_factory. See",
		"docs/public/factory-agent-guide.md (Pause or archive a factory).",
	].join("\n");
}

const VERDICT_COLORS: Record<
	string,
	(text: string, color: { enabled: boolean }) => string
> = {
	healthy: green,
	pending: dim,
	paused: dim,
	idle: yellow,
	failing: red,
	not_firing: red,
};

export function verdictLabel(
	verdict: string,
	color: { enabled: boolean },
): string {
	const paint = VERDICT_COLORS[verdict] ?? ((text: string) => text);
	return paint(verdict.padEnd(11), color);
}

/** Build the `create_factory` input; omitted flags take the server defaults. */
export function createFactoryInput(
	options: FactoryOptions,
): Record<string, unknown> {
	if (!options.goal?.trim()) {
		throw new Error('tedix factory create needs --goal "<what it delivers>"');
	}
	const input: Record<string, unknown> = { goal: options.goal.trim() };
	// Without --owner the server picks the organization's default tedi.
	if (options.owner?.trim()) input.ownerTedi = options.owner.trim();
	if (options.cadence) input.cadence = options.cadence;
	if (options.everyHours !== undefined) {
		if (options.cadence !== "hourly") {
			throw new Error("--every-hours needs --cadence hourly");
		}
		const value = Number(options.everyHours);
		if (!Number.isInteger(value) || ![1, 2, 3, 4, 6, 8, 12].includes(value)) {
			throw new Error(
				"--every-hours must be a whole number in 1, 2, 3, 4, 6, 8, 12",
			);
		}
		input.everyHours = value;
	}
	if (options.output?.trim()) input.output = options.output.trim();
	if (options.outputKind !== undefined) {
		if (!options.output?.trim()) {
			throw new Error("--output-kind needs --output");
		}
		if (options.outputKind !== "document" && options.outputKind !== "sheet") {
			throw new Error("--output-kind must be document or sheet");
		}
		input.outputKind = options.outputKind;
	}
	if (options.template) input.template = options.template;
	if (options.slug) input.slug = options.slug;
	if (options.name) input.name = options.name;
	if (options.workspaceId) input.workspaceId = options.workspaceId;
	if (options.project) input.projectKey = options.project;
	if (options.dryRun) input.dryRun = true;
	if (options.maxProposals !== undefined) {
		const raw = options.maxProposals.trim();
		const value = Number(raw);
		// Number("") and Number(" ") are 0; only plain digits count.
		if (!/^\d+$/.test(raw) || value > 10) {
			throw new Error("--max-proposals must be a whole number from 0 to 10");
		}
		input.maxProposals = value;
	}
	return input;
}

/** Change only the direct enabled child of frontmatter capabilities.schedule. */
export function setScheduleEnabled(content: string, enabled: boolean): string {
	const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	const text = (index: number) => (lines[index] ?? "").replace(/\r?\n$/, "");
	const end = lines.findIndex((_, i) => i > 0 && /^---[ \t]*$/.test(text(i)));
	const missing = () =>
		new Error("Skill frontmatter has no capabilities.schedule block");
	if (text(0) !== "---" || end < 0) throw missing();
	const capabilities = lines.findIndex(
		(_, i) => i > 0 && i < end && /^capabilities:[ \t]*(?:#.*)?$/.test(text(i)),
	);
	if (capabilities < 0) throw missing();
	let capabilitiesEnd = capabilities + 1;
	while (capabilitiesEnd < end && !/^[^\s#]/.test(text(capabilitiesEnd)))
		capabilitiesEnd++;
	const indent = (i: number) => /^ */.exec(text(i))![0].length;
	const isKey = (i: number) => /^ +[^\s#][^:]*:/.test(text(i));
	const keys = Array.from(
		{ length: capabilitiesEnd - capabilities - 1 },
		(_, i) => capabilities + 1 + i,
	).filter(isKey);
	const childIndent = Math.min(...keys.map(indent));
	const schedule = keys.find(
		(i) =>
			indent(i) === childIndent && /^ +schedule:[ \t]*(?:#.*)?$/.test(text(i)),
	);
	if (schedule === undefined) throw missing();
	let scheduleEnd = schedule + 1;
	while (
		scheduleEnd < capabilitiesEnd &&
		(!text(scheduleEnd).trim() ||
			/^\s*#/.test(text(scheduleEnd)) ||
			indent(scheduleEnd) > childIndent)
	)
		scheduleEnd++;
	const children = Array.from(
		{ length: scheduleEnd - schedule - 1 },
		(_, i) => schedule + 1 + i,
	).filter(isKey);
	const enabledIndent = children.length
		? Math.min(...children.map(indent))
		: childIndent + 2;
	const existing = children.filter(
		(i) => indent(i) === enabledIndent && /^ +enabled:/.test(text(i)),
	);
	const newline = lines[0]!.endsWith("\r\n") ? "\r\n" : "\n";
	if (enabled) {
		for (const i of existing.reverse()) lines.splice(i, 1);
	} else if (existing.length) {
		for (const i of existing)
			lines[i] = `${" ".repeat(enabledIndent)}enabled: false${newline}`;
	} else {
		lines.splice(
			schedule + 1,
			0,
			`${" ".repeat(enabledIndent)}enabled: false${newline}`,
		);
	}
	return lines.join("");
}
