import {
	markSessionsChosen,
	SESSION_TOOLS,
	sessionOrganization,
	sessionProjects,
} from "./setup-routing-status";
import { must, tedix } from "./setup-runtime";
import { organization, scopeArgs, signedIn } from "./setup-sign-ins";
import { step } from "./setup-step";

export async function setSessionReporting(
	id: string,
	on: boolean,
): Promise<void> {
	// `id` is "<tool or *>|<project ids>", with an optional third field for
	// projects to switch on for every tool before applying this choice.
	const [who = "", list = "", first = ""] = id.split("|");
	const defaults = sessionProjects.filter((project) =>
		first.split(",").includes(project.id),
	);
	const org = organization();
	const tools = who === "*" ? SESSION_TOOLS : [who];
	const projects = sessionProjects.filter((project) =>
		list.split(",").includes(project.id),
	);
	if (
		!projects.length ||
		!tools.every((tool) => SESSION_TOOLS.includes(tool)) ||
		!signedIn ||
		org !== sessionOrganization
	)
		return;
	const selectors = scopeArgs();
	await step(`sessions:${who}`, async () => {
		if (defaults.length)
			for (const tool of SESSION_TOOLS) {
				await must(
					tedix(
						[
							...selectors,
							"setup",
							"agents",
							"context",
							"session-reporting",
							"--state",
							"on",
							"--project",
							defaults.map((project) => project.id).join(","),
							"--harness",
							tool,
							"--json",
						],
						{ timeoutMs: 30_000 },
					),
				);
				for (const project of defaults) project.on[tool] = true;
			}
		for (const tool of tools)
			await must(
				tedix(
					[
						...selectors,
						"setup",
						"agents",
						"context",
						"session-reporting",
						"--state",
						on ? "on" : "off",
						"--project",
						projects.map((project) => project.id).join(","),
						"--harness",
						tool,
						"--json",
					],
					{ timeoutMs: 30_000 },
				),
			);
		if (org === organization()) {
			markSessionsChosen();
			for (const project of projects)
				for (const tool of tools) project.on[tool] = on;
		}
		return "";
	});
}
