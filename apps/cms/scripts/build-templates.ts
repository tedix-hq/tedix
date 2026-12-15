import { CMS_TEMPLATE_SLUGS } from "../src/template-policy";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { cp, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { checkPublicJsBudget } from "./public-js-budget";

const templateFlag = process.argv.indexOf("--template");
const selectedTemplate =
	templateFlag === -1 ? null : process.argv[templateFlag + 1];
const installOnly = process.argv.includes("--install-only");
// The CMS tests and type-check import files from these templates'
// node_modules; the others (about 1 GB each) are needed only to build them.
const IMPORTED_BY_CMS_CHECKS: readonly string[] = [
	"tedix",
	"marketing",
	"blank",
];
const templates = CMS_TEMPLATE_SLUGS.filter((slug) =>
	selectedTemplate === null
		? !installOnly || IMPORTED_BY_CMS_CHECKS.includes(slug)
		: slug === selectedTemplate,
);
if (templates.length === 0)
	throw new Error(`Unknown CMS template: ${selectedTemplate}`);

const validationConfig = fileURLToPath(
	new URL("./template-validation.config.mjs", import.meta.url),
);
const generatedEntries = new Set(["node_modules", "dist", ".astro"]);

const templateDirectory = (slug: string) =>
	realpath(fileURLToPath(new URL(`../templates/${slug}/`, import.meta.url)));

class CommandFailure extends Error {
	constructor(
		command: string[],
		readonly code: number,
	) {
		super(`${command.join(" ")} exited with code ${code}`);
	}
}

async function run(command: string[], cwd: string) {
	const code = await Bun.spawn(command, {
		cwd,
		stdout: "inherit",
		stderr: "inherit",
	}).exited;
	if (code !== 0) throw new CommandFailure(command, code);
}

// Starters share platform files with templates/tedix through symlinks, and
// Node and Vite resolve a symlink's imports from its target's directory, so a
// starter on its own EmDash version would load templates/tedix/node_modules.
// Deploys build from the snapshot, where those files are real. Build a copy
// with the same layout inside the template, so packages still resolve from
// the template's own node_modules.
async function buildFromSnapshotLayout(slug: string, templateDir: string) {
	const buildDir = join(templateDir, "dist", "snapshot-build");
	await rm(buildDir, { recursive: true, force: true });
	await mkdir(buildDir, { recursive: true });
	try {
		for (const entry of await readdir(templateDir)) {
			if (generatedEntries.has(entry)) continue;
			await cp(join(templateDir, entry), join(buildDir, entry), {
				recursive: true,
				dereference: true,
			});
		}
		// Astro joins --config onto the project root.
		await run(
			["bun", "run", "build", "--config", relative(buildDir, validationConfig)],
			buildDir,
		);
		console.log(
			`[${slug}] public JS:`,
			await checkPublicJsBudget(join(buildDir, "dist/client")),
		);
	} finally {
		await rm(buildDir, { recursive: true, force: true });
	}
}

try {
	for (const slug of templates) {
		const cwd = await templateDirectory(slug);
		await run(["bun", "install", "--frozen-lockfile"], cwd);
		if (!installOnly) await buildFromSnapshotLayout(slug, cwd);
	}
} catch (error) {
	if (!(error instanceof CommandFailure)) throw error;
	process.exitCode = error.code;
}
