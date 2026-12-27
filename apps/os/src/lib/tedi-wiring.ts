import type { TediSetup } from "@tedix/api-contract/contracts/tedis";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { appLabel, plainToolTitle } from "@/lib/approval-titles";

/**
 * Pure rendering of "what is this tedi wired to" from its stored configuration.
 * Nothing here is per-tenant: every line comes from the tedi row and its setup
 * checklist, so the same output can later feed a Workspace Output.
 */

export interface TediWiringSection {
	id: "purpose" | "model" | "tools" | "skills" | "setup";
	title: string;
	lines: string[];
}

export interface TediWiring {
	title: string;
	sections: TediWiringSection[];
	markdown: string;
}

type TediWiringInput = Pick<
	TediType,
	| "name"
	| "displayName"
	| "personality"
	| "primaryModel"
	| "installedSkills"
	| "installedPlugins"
	| "toolPolicy"
	| "runtimeOverrides"
>;

const NONE = "None yet.";

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function modelConfig(overrides: TediWiringInput["runtimeOverrides"]) {
	const model = asRecord(
		asRecord(asRecord(overrides?.agents)?.defaults)?.model,
	);
	const primary = typeof model?.primary === "string" ? model.primary : null;
	const fallbacks = Array.isArray(model?.fallbacks)
		? model.fallbacks.filter((m): m is string => typeof m === "string")
		: [];
	return { primary, fallbacks };
}

export const APPROVAL_LABEL: Record<string, string> = {
	"always-allow": "runs without asking",
	"approve-first-then-allow": "asks once, then runs",
	"always-approve": "always asks a person first",
};

/** Connections arrive under the service's key, such as `google_gmail`. */
export function itemLabel(item: TediSetup["items"][number]): string {
	return item.kind === "connection"
		? (appLabel(item.label) ?? item.label)
		: item.label;
}

function setupStateLabel(state: "ready" | "missing" | "needs_you") {
	return state === "ready"
		? "ready"
		: state === "missing"
			? "missing"
			: "needs a person";
}

export function renderTediWiring(
	tedi: TediWiringInput,
	setup?: TediSetup | null,
): TediWiring {
	const name = tedi.displayName ?? tedi.name;
	const sections: TediWiringSection[] = [];

	sections.push({
		id: "purpose",
		title: "Purpose",
		lines: [tedi.personality?.trim() || "No purpose has been written yet."],
	});

	const { primary: storedPrimary, fallbacks } = modelConfig(
		tedi.runtimeOverrides,
	);
	const primary =
		tedi.primaryModel === undefined ? storedPrimary : tedi.primaryModel?.label;
	sections.push({
		id: "model",
		title: "Model",
		lines: primary
			? [
					`Main model: ${primary}`,
					fallbacks.length
						? `If that is not available: ${fallbacks.join(", ")}`
						: "No second model is set.",
				]
			: ["No model is set on this tedi; the organization default applies."],
	});

	const toolLines: string[] = [];
	const connectionItems = (setup?.items ?? []).filter(
		(item) => item.kind === "tool" || item.kind === "connection",
	);
	for (const item of connectionItems) {
		toolLines.push(`${itemLabel(item)} (${setupStateLabel(item.state)})`);
		for (const capability of item.capabilities ?? []) {
			toolLines.push(`  - ${capability.label}`);
		}
	}
	const policy = tedi.toolPolicy;
	if (policy?.runtimeTools?.length) {
		toolLines.push(
			`Built-in tools allowed: ${policy.runtimeTools.map((tool) => plainToolTitle(tool)).join(", ")}`,
		);
	}
	if (policy) {
		toolLines.push(
			`Shell commands: ${APPROVAL_LABEL[policy.bash] ?? policy.bash}`,
			`Deploys: ${APPROVAL_LABEL[policy.deploy] ?? policy.deploy}`,
		);
	}
	sections.push({
		id: "tools",
		title: "Tools",
		lines: toolLines.length ? toolLines : [NONE],
	});

	const skills = [
		...(tedi.installedSkills ?? []),
		...(tedi.installedPlugins ?? []).map((p) => `${p} (plugin)`),
	];
	sections.push({
		id: "skills",
		title: "Skills",
		lines: skills.length ? skills : [NONE],
	});

	const outstanding = (setup?.items ?? []).filter(
		(i) => i.state !== "ready" && i.actionable !== false,
	);
	sections.push({
		id: "setup",
		title: "What needs setup",
		lines: !setup
			? ["Setup has not been checked yet."]
			: outstanding.length
				? outstanding.map(
						(item) =>
							`${itemLabel(item)} (${setupStateLabel(item.state)}): ${item.detail}`,
					)
				: ["Nothing needs your attention."],
	});

	const markdown = [
		"<!-- generated: tedi-wiring; regenerated from configuration, do not hand edit -->",
		`# ${name}: wiring`,
		...sections.map(
			(s) =>
				`\n## ${s.title}\n\n${s.lines
					.map((l) => (l.startsWith("  - ") ? l : `- ${l}`))
					.join("\n")}`,
		),
		"",
	].join("\n");

	return { title: `${name}: wiring`, sections, markdown };
}
