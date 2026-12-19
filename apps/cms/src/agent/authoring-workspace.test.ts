import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { prepareAuthoringWorkspace } from "./authoring-workspace";
import { materializeEditableThemeSource } from "./source-provenance";

vi.mock("./source-provenance", () => ({
	materializeEditableThemeSource: vi.fn(),
}));

const exec = promisify(execFile);
const main = "a".repeat(40);
const source = { remote: "https://example.test/repo.git", token: "private" };
const existing = { templateSlug: "marketing", existingSite: true };
const starter = { ...existing, existingSite: false };
const index = "/workspace/src/index.astro";
const ready = "/workspace/.tedix-authoring-ready";

function diskSandbox(root: string) {
	const mapPath = (value: string) =>
		value.replace(
			/\/workspace-templates|\/workspace|\/tmp\/cms-authoring-/g,
			(path) => join(root, path === "/tmp/cms-authoring-" ? "prepared-" : path),
		);
	const resolveMain = vi.fn(() => `${main}\trefs/heads/main`);
	const installDependencies = vi.fn(() => "true");
	const sandbox = {
		exec: async (args: string[]) => ({
			output: async () => {
				const script = args[2]!;
				if (script.includes("git ls-remote")) {
					return { stdout: resolveMain(), stderr: "", exitCode: 0 };
				}
				try {
					const result = await exec("sh", [
						"-c",
						mapPath(script).replace(
							"bun install --frozen-lockfile",
							installDependencies,
						),
					]);
					return { ...result, exitCode: 0 };
				} catch (error) {
					const { stdout, stderr, code } = error as {
						stdout: string;
						stderr: string;
						code: number;
					};
					return { stdout, stderr, exitCode: code };
				}
			},
		}),
		writeFile: vi.fn((path: string, content: string) =>
			writeFile(mapPath(path), content),
		),
		readFile: async (path: string) => {
			const content = await readFile(mapPath(path), "utf8");
			return { content, size: Buffer.byteLength(content) };
		},
		listFiles: async () => [],
		mkdir: async (path: string) => {
			await mkdir(mapPath(path), { recursive: true });
		},
	};
	return { sandbox, resolveMain, installDependencies };
}

let root: string;
let fixture: ReturnType<typeof diskSandbox>;

beforeEach(async () => {
	vi.mocked(materializeEditableThemeSource).mockReset();
	root = await mkdtemp(join(tmpdir(), "cms-hydration-"));
	fixture = diskSandbox(root);
	for (const slug of ["tedix", "marketing"]) {
		const template = join(root, "workspace-templates", slug);
		await mkdir(join(template, "src"), { recursive: true });
		await writeFile(join(template, "src", "index.astro"), slug);
	}
	await cp(
		join(root, "workspace-templates", "tedix"),
		join(root, "workspace"),
		{
			recursive: true,
		},
	);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it("hydrates the existing site's main in private before activating it", async () => {
	const { sandbox } = fixture;
	vi.mocked(materializeEditableThemeSource).mockImplementationOnce(
		async (target, { commit, templateSlug, workspace }) => {
			expect(commit).toBe(main);
			expect(templateSlug).toBe("marketing");
			const stagedIndex = `${workspace}/src/index.astro`;
			expect((await target.readFile(stagedIndex)).content).toBe("marketing");
			await target.writeFile(stagedIndex, "restored tenant source");
			expect((await target.readFile(index)).content).toBe("tedix");
		},
	);

	await prepareAuthoringWorkspace(sandbox, { ...existing, source });
	expect((await sandbox.readFile(index)).content).toBe(
		"restored tenant source",
	);
});

it("installs the configured starter for a new site", async () => {
	const { sandbox } = fixture;
	expect(await prepareAuthoringWorkspace(sandbox, starter)).toBe("starter");
	expect((await sandbox.readFile(index)).content).toBe("marketing");
});

it("refreshes a ready workspace's locked files once without replacing a draft", async () => {
	const { sandbox, installDependencies, resolveMain } = fixture;
	await sandbox.writeFile(ready, "{}");
	await sandbox.writeFile(index, "unsaved draft");
	const input = { ...existing, source };

	expect(await prepareAuthoringWorkspace(sandbox, input)).toBe("ready");
	const metadata = await sandbox.readFile(
		"/workspace/src/plugins/tedix-seo-aeo/metadata.ts",
	);
	expect(metadata.content).toContain("seoAeoPluginMetadata");
	expect((await sandbox.readFile(index)).content).toBe("unsaved draft");

	sandbox.writeFile.mockClear();
	await prepareAuthoringWorkspace(sandbox, input);
	expect(sandbox.writeFile).not.toHaveBeenCalled();
	expect(installDependencies).toHaveBeenCalledOnce();
	expect(resolveMain).not.toHaveBeenCalled();
});

it("leaves a modified workspace alone even when main is available", async () => {
	const { sandbox, resolveMain } = fixture;
	await sandbox.mkdir("/workspace/public");
	const asset = "/workspace/public/custom.svg";
	await sandbox.writeFile(asset, "custom asset");
	sandbox.writeFile.mockClear();

	expect(
		await prepareAuthoringWorkspace(sandbox, { ...existing, source }),
	).toBe("modified");
	expect((await sandbox.readFile(asset)).content).toBe("custom asset");
	expect(sandbox.writeFile).not.toHaveBeenCalled();
	expect(resolveMain).not.toHaveBeenCalled();
});

it("refuses to open a starter for an existing site with no recoverable source", async () => {
	const { sandbox } = fixture;
	await expect(prepareAuthoringWorkspace(sandbox, existing)).rejects.toThrow(
		"no recoverable",
	);
	expect((await sandbox.readFile(index)).content).toBe("tedix");
});

it("leaves the live workspace untouched when staged source fails validation", async () => {
	const { sandbox } = fixture;
	vi.mocked(materializeEditableThemeSource).mockImplementationOnce(
		async (target, { workspace }) => {
			await target.writeFile(`${workspace}/src/index.astro`, "invalid source");
			throw new Error("missing migration marker");
		},
	);

	await expect(
		prepareAuthoringWorkspace(sandbox, { ...existing, source }),
	).rejects.toThrow("missing migration marker");
	expect((await sandbox.readFile(index)).content).toBe("tedix");
	await expect(sandbox.readFile(ready)).rejects.toMatchObject({
		code: "ENOENT",
	});
});

it("preserves a file added to the live workspace during preparation", async () => {
	const { sandbox } = fixture;
	const asset = "/workspace/public/during-prepare.svg";
	const racing = {
		...sandbox,
		writeFile: async (path: string, content: string) => {
			await sandbox.writeFile(path, content);
			if (path.endsWith("/.tedix-authoring-ready")) {
				await sandbox.mkdir("/workspace/public");
				await sandbox.writeFile(asset, "keep this");
			}
		},
	};

	await expect(prepareAuthoringWorkspace(racing, starter)).rejects.toThrow(
		"existing source was preserved",
	);
	expect((await sandbox.readFile(asset)).content).toBe("keep this");
});
