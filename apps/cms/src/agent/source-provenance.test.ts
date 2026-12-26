import { execFile } from "node:child_process";
import {
	mkdtemp,
	mkdir,
	readFile,
	readdir,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { CmsSandbox } from "../sandbox";
import { CMS_TEMPLATE_SLUGS, lockedFilesForTemplate } from "../template-policy";
import { TEMPLATE_SNAPSHOTS } from "../template-snapshot";
import { isPathEditable } from "./constraints";
import {
	digestEditableThemeSource,
	materializeEditableThemeSource,
	requirePinnedEditableThemeSource,
} from "./source-provenance";
import { resyncTemplate } from "./template-sync";

function sourceFixture(files: Record<string, string>, root = "/workspace") {
	const source = join(root, "src");
	return {
		async listFiles(path: string) {
			if (path !== source) return [];
			return Object.keys(files).map((relativePath) => ({
				type: "file",
				relativePath,
			}));
		},
		async readFile(path: string) {
			const content = files[relative(source, path)];
			if (content === undefined) throw new Error(`Missing file: ${path}`);
			return { content, size: Buffer.byteLength(content) };
		},
	};
}

describe("editable CMS source digest", () => {
	const page = "<h1>Tenant home</h1>";
	const style = ":root { color: blue; }";
	const theme = {
		"pages/index.astro": page,
		"middleware.ts": "platform middleware",
		"styles/theme.css": style,
	};

	it("matches preflight in a private copy despite reordered files and a locked update", async () => {
		const pinned = await digestEditableThemeSource(
			sourceFixture(theme),
			"tedix",
		);
		const workspace = "/tmp/private-build";
		const copy = sourceFixture(
			{
				"styles/theme.css": style,
				"middleware.ts": "updated platform middleware",
				"pages/index.astro": page,
			},
			workspace,
		);

		expect(pinned.fileCount).toBe(2);
		await expect(
			requirePinnedEditableThemeSource(
				copy,
				"tedix",
				pinned,
				undefined,
				workspace,
			),
		).resolves.toEqual(pinned);
	});

	it("rejects a reset build workspace as non-retryable even when its file count matches", async () => {
		const pinned = await digestEditableThemeSource(
			sourceFixture(theme),
			"tedix",
		);
		const reset = sourceFixture({
			...theme,
			"pages/index.astro": "<BlogIndex />",
		});
		class NonRetryableError extends Error {}

		await expect(
			requirePinnedEditableThemeSource(
				reset,
				"tedix",
				pinned,
				(message) => new NonRetryableError(message),
			),
		).rejects.toThrow(NonRetryableError);
	});

	it("refuses to identify a tree containing only locked files", async () => {
		await expect(
			digestEditableThemeSource(
				sourceFixture({ "middleware.ts": theme["middleware.ts"] }),
				"tedix",
			),
		).rejects.toThrow("no editable source files");
	});
});

const exec = promisify(execFile);
const blank = TEMPLATE_SNAPSHOTS.blank!;
const pagePath = "src/pages/index.astro";
const manifestPath = "src/theme-source.json";
// Astro stops a build when a listed font file cannot be downloaded. With no font
// list, fetched or cached, it uses fallback fonts and needs no font service.
const buildWithoutFonts = `import config from "./astro.config.mjs";
const request = globalThis.fetch;
globalThis.fetch = (input, init) =>
	new URL(input.url ?? input).hostname.startsWith("fonts.")
		? Promise.reject(new Error("No font service in tests"))
		: request(input, init);
export default { ...config, cacheDir: "./.astro-cache" };
`;

async function write(path: string, content: string) {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, content);
}

const localSandbox = {
	async listFiles(path: string) {
		const entries = await readdir(path, {
			recursive: true,
			withFileTypes: true,
		});
		return entries.map((entry) => ({
			type: entry.isFile() ? "file" : "directory",
			relativePath: relative(path, join(entry.parentPath, entry.name)),
		}));
	},
	async readFile(path: string) {
		const content = await readFile(path, "utf8");
		return { content, size: Buffer.byteLength(content) };
	},
	writeFile: write,
	async mkdir(path: string) {
		await mkdir(path, { recursive: true });
	},
	async exec([command, ...args]: [string, ...string[]]) {
		return {
			async output() {
				return { ...(await exec(command, args)), exitCode: 0 };
			},
		};
	},
};

describe("editable CMS source from a Git commit", () => {
	let directory: string;
	let workspace: string;
	let repository: string;

	beforeEach(async () => {
		directory = await mkdtemp(
			fileURLToPath(new URL("../../.committed-build-", import.meta.url)),
		);
		workspace = join(directory, "build");
		repository = join(directory, "source");
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	async function commitSource() {
		await exec("git", ["init", "-q", repository]);
		await exec("git", ["-C", repository, "add", "."]);
		await exec("git", [
			"-C",
			repository,
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			"Theme source",
		]);
		const { stdout } = await exec("git", [
			"-C",
			repository,
			"rev-parse",
			"HEAD",
		]);
		return stdout.trim();
	}

	function materialize(commit: string) {
		return materializeEditableThemeSource(localSandbox, {
			remote: repository,
			token: "fixture-read-token",
			commit,
			templateSlug: "blank",
			workspace,
		});
	}

	it.each([undefined, "not json", '{"version":1}'])(
		"refuses an unmigrated manifest (%s) without changing existing presentation",
		async (manifest) => {
			const layout = join(workspace, "src/layouts/Base.astro");
			await write(layout, "<ExactExistingLayout />");
			await write(join(repository, pagePath), "<OldSite />");
			if (manifest !== undefined)
				await write(join(repository, manifestPath), manifest);

			await expect(materialize(await commitSource())).rejects.toThrow(
				"requires the site-owned presentation migration",
			);
			await expect(readFile(layout, "utf8")).resolves.toBe(
				"<ExactExistingLayout />",
			);
		},
	);

	it("refuses an abbreviated commit SHA", async () => {
		await expect(materialize("257f82713b61")).rejects.toThrow(
			"Invalid theme source commit",
		);
	});

	it(
		"restores the exact committed theme and builds it with resynced platform helpers",
		{ timeout: 120_000 },
		async () => {
			const helpers = [
				...new Set(CMS_TEMPLATE_SLUGS.flatMap(lockedFilesForTemplate)),
			].filter((path) => path.startsWith("src/lib/"));
			const imports = helpers.map(
				(path, index) =>
					`import * as helper${index} from ${JSON.stringify(`../${path.slice(4)}`)};`,
			);
			const page = `---\n${imports.join("\n")}\nconst helpers = [${helpers.map((_, index) => `helper${index}`).join(",")}];\n---\n<html><body>{helpers.map(helper => <p>{Object.keys(helper).join(",")}</p>)}</body></html>`;
			for (const [path, content] of Object.entries(blank)) {
				// The build must get its locked helpers from resync, not the starter.
				if (!path.startsWith("src/lib/"))
					await write(join(workspace, path), content);
				if (isPathEditable(path, "blank"))
					await write(join(repository, path), content);
			}
			await write(join(workspace, "src/layouts/Removed.astro"), "<slot />");
			await write(join(repository, pagePath), page);
			await write(join(repository, manifestPath), '{"version":2}');
			const middleware = "src/middleware.ts";
			await write(
				join(repository, middleware),
				"must not replace platform middleware",
			);

			await materialize(await commitSource());
			await expect(readFile(join(workspace, middleware), "utf8")).resolves.toBe(
				blank[middleware],
			);
			await resyncTemplate(localSandbox as unknown as CmsSandbox, {
				scope: "locked",
				templateSlug: "blank",
				workspace,
			});
			// Also detects stale workspace files or resync overwriting tenant source.
			const committed = await digestEditableThemeSource(
				localSandbox,
				"blank",
				repository,
			);
			await expect(
				digestEditableThemeSource(localSandbox, "blank", workspace),
			).resolves.toEqual(committed);

			await symlink(
				fileURLToPath(
					new URL("../../templates/blank/node_modules", import.meta.url),
				),
				join(workspace, "node_modules"),
				"dir",
			);
			await write(join(workspace, "test.config.mjs"), buildWithoutFonts);
			await exec("bun", ["run", "build", "--config", "test.config.mjs"], {
				cwd: workspace,
				timeout: 90_000,
				maxBuffer: 8 * 1024 * 1024,
			});
		},
	);
});
