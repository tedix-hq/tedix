import { execFile, execFileSync } from "node:child_process";
import nodeFs from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import git from "isomorphic-git";
import { sendArtifactsCommit } from "@tedix/worker-kit/artifacts-git-push";
import {
	listTenantBundleVersions,
	recordTenantBundleSourceCommit,
} from "@tedix/provisioning/cms";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { CMS_TEMPLATE_SLUGS, type CmsTemplateSlug } from "../template-policy";
import { TEMPLATE_SNAPSHOTS } from "../template-snapshot";
import {
	authoringWorkspaceState,
	prepareAuthoringWorkspace,
} from "./authoring-workspace";
import { createSourceWorkspace } from "./deploy-source-workspace";
import { deployStatusKey } from "./deploy-status";
import {
	saveDeployedThemeSource,
	stageDeployedThemeSource,
} from "./deployed-theme-source";
import { digestEditableThemeSource } from "./source-provenance";
import { commitThemeArtifactFiles } from "./theme-artifact-commit";
import { themeArtifactRemote } from "./theme-artifact-repo";

vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class extends Error {},
}));
vi.mock("@tedix/db/core-store/scope", () => ({ coreQueryDb: () => ({}) }));
vi.mock("@tedix/provisioning/cms", () => ({
	listTenantBundleVersions: vi.fn(async () => []),
	recordTenantBundleSourceCommit: vi.fn(async () => undefined),
}));
vi.mock("@tedix/worker-kit/artifacts-git-push", () => ({
	sendArtifactsCommit: vi.fn(),
}));

const exec = promisify(execFile);
const site = {
	siteId: "a1301c17-8061-49c3-afe3-7b4721a52fee",
	slug: "acme",
	restoreEpoch: 0,
};
const V1 = `cms-${site.siteId}-e0-v1`;

let root: string;
const onDisk = (value: string) =>
	value
		.replace(
			/(?<![\w-])\/(?=workspace|tmp\/(?:tedix-cms-deploy|cms-authoring|tedix-theme-source)-)/g,
			`${root}/`,
		)
		.replaceAll(themeArtifactRemote("account", site.slug), `${root}/theme.git`)
		.replace("bun install --frozen-lockfile", "true");

async function writeStarter(slug: CmsTemplateSlug, target: string) {
	for (const [path, content] of Object.entries(TEMPLATE_SNAPSHOTS[slug]!)) {
		await mkdir(dirname(join(root, target, path)), { recursive: true });
		await writeFile(join(root, target, path), content);
	}
}

/** A builder container's disk: every starter, and "tedix" in /workspace. */
function builder() {
	const sandbox = {
		exec: async ([, flag, script]: string[]) => ({
			output: async () => {
				const result = await exec("bash", [
					flag === "-lc" ? "-c" : flag!,
					// Unlike the builder's cp, macOS cp -n exits 1 when it skips a file.
					onDisk(script!).replace(/^cp -an .+$/, "$& || true"),
				]);
				return { ...result, exitCode: 0 };
			},
		}),
		readFile: async (path: string, options?: { encoding?: string }) => ({
			content: await readFile(
				onDisk(path),
				options?.encoding === "none" ? null : "utf8",
			),
		}),
		listFiles: async (path: string) =>
			Object.keys(await files(path)).map((relativePath) => ({
				type: "file",
				relativePath,
			})),
		writeFile: (path: string, content: string) =>
			writeFile(onDisk(path), content),
		mkdir: (path: string) => mkdir(onDisk(path), { recursive: true }),
		getAuthoringWorkspaceState: () => authoringWorkspaceState(sandbox as never),
	};
	return sandbox;
}

function deploy(
	templateSlug: string,
	expectedActiveVersion: number | null,
	receipts: Record<string, unknown> = {},
	source: { sourceCommit?: string; artifacts?: unknown } = {},
) {
	const env = {
		ARTIFACTS: source.artifacts,
		CF_ACCOUNT_ID: "account",
		SITE_BUILDER_STORAGE: {
			get: async (key: string) =>
				key in receipts ? { json: async () => receipts[key] } : null,
		},
	};
	return createSourceWorkspace(builder() as never, {
		env: env as never,
		jobId: V1,
		site,
		sourceCommit: source.sourceCommit,
		expectedActiveVersion,
		templateSlug,
	});
}

/** The site's theme repository: absent until created, then a real Git repository. */
function themeArtifacts() {
	const gitdir = join(root, "theme.git");
	const run = (args: string[], input?: Uint8Array) =>
		execFileSync("git", ["--git-dir", gitdir, ...args], { input })
			.toString()
			.trim();
	const at = { fs: nodeFs, gitdir };
	const repo = {
		createToken: async () => ({ plaintext: "token" }),
		log: async ({ ref }: { ref: string }) => {
			const head = run([
				"for-each-ref",
				"--format=%(objectname)",
				`refs/heads/${ref}`,
			]);
			return head ? [{ hash: head }] : [];
		},
		readCommit: async (oid: string) => ({
			hash: oid,
			treeHash: (await git.readCommit({ ...at, oid })).commit.tree,
		}),
		readTree: async (oid: string) =>
			(await git.readTree({ ...at, oid })).tree.map((entry) => ({
				name: entry.path,
				hash: entry.oid,
				mode: entry.mode,
				type: entry.type,
			})),
	};
	vi.mocked(sendArtifactsCommit).mockImplementation(async (push) => {
		run(["index-pack", "--stdin", "--fix-thin"], push.pack);
		run(["update-ref", push.targetRef, push.commitOid, push.expectedOldOid]);
		return {
			kind: "acknowledged",
			ref: push.targetRef,
			oldOid: push.expectedOldOid,
			newOid: push.commitOid,
		};
	});
	return {
		repo: repo as unknown as ArtifactsRepo,
		binding: {
			get: async () => {
				if (!nodeFs.existsSync(gitdir)) throw new Error("NOT_FOUND");
				return repo;
			},
			create: async () => execFileSync("git", ["init", "-q", "--bare", gitdir]),
		},
	};
}

/** A restarted builder: only the starters, with "tedix" in /workspace. */
async function restartBuilder() {
	await rm(join(root, "workspace"), { recursive: true });
	await writeStarter("tedix", "workspace");
}

async function files(path: string) {
	const directory = onDisk(path);
	const entries = await readdir(directory, {
		recursive: true,
		withFileTypes: true,
	});
	return Object.fromEntries(
		await Promise.all(
			entries
				.filter((entry) => entry.isFile())
				.map(async (entry) => {
					const file = join(entry.parentPath, entry.name);
					return [relative(directory, file), await readFile(file, "utf8")];
				}),
		),
	);
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cms-deploy-source-"));
	await mkdir(join(root, "tmp"));
	for (const slug of CMS_TEMPLATE_SLUGS)
		await writeStarter(slug, `workspace-templates/${slug}`);
	await writeStarter("tedix", "workspace");
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("theme deploy source without a commit", () => {
	it.each(CMS_TEMPLATE_SLUGS)(
		"builds a new %s site from only that starter's files",
		async (slug) => {
			const { path } = await deploy(slug, null);
			expect(await files(path)).toEqual(TEMPLATE_SNAPSHOTS[slug]);
		},
	);

	it("builds an edited workspace as it is", async () => {
		const page = join(root, "workspace/src/pages/index.astro");
		await writeFile(page, "edited page");
		const { path } = await deploy("marketing", 1);
		expect((await files(path))["src/pages/index.astro"]).toBe("edited page");
	});

	it.each(["tedix", "marketing"] as const)(
		"never replaces a customized live %s theme with the starter after a builder reset",
		async (slug) => {
			await expect(deploy(slug, 1)).rejects.toMatchObject({
				code: "THEME_SOURCE_UNAVAILABLE",
			});
		},
	);

	it("rebuilds a live theme that is exactly the starter", async () => {
		const { digest } = await digestEditableThemeSource(
			builder() as never,
			"tedix",
		);
		vi.mocked(listTenantBundleVersions).mockResolvedValueOnce([
			{
				version: 1,
				sourceRevision: { kind: "editable_source_digest", value: digest },
			},
		] as never);
		const { path } = await deploy("tedix", 1);
		expect(await files(path)).toEqual(TEMPLATE_SNAPSHOTS.tedix);
	});

	it("lets a first version that failed its health check be deployed again", async () => {
		const { path } = await deploy("marketing", 1, {
			[deployStatusKey(V1)]: {
				status: "failed",
				details: { phase: "health-check" },
			},
		});
		expect(await files(path)).toEqual(TEMPLATE_SNAPSHOTS.marketing);
	});
});

it.each(["tedix", "marketing"] as const)(
	"keeps a new %s site's theme through builder restarts",
	async (templateSlug) => {
		const { repo, binding } = themeArtifacts();
		const remote = themeArtifactRemote("account", site.slug);
		const page = "src/pages/index.astro";
		const layout = "src/components/Added.astro";

		// First version: the starter with one edit, deployed without a commit.
		await prepareAuthoringWorkspace(builder() as never, {
			templateSlug,
			existingSite: false,
		});
		await writeFile(join(root, "workspace", page), "first edit");
		const first = await deploy(templateSlug, null);
		const staged = new Map<string, string>();
		const bucket = {
			put: async (key: string, value: string) => staged.set(key, value),
			get: async (key: string) =>
				staged.has(key)
					? { json: async () => JSON.parse(staged.get(key)!) }
					: null,
		};
		const { digest } = await digestEditableThemeSource(
			builder() as never,
			templateSlug,
			first.path,
		);
		await stageDeployedThemeSource({
			sandbox: builder() as never,
			bucket: bucket as never,
			orgSlug: site.slug,
			stagingAttemptId: first.stagingAttemptId,
			templateSlug,
			workspace: first.path,
		});

		// The builder may restart before the health check; the save needs no disk.
		await restartBuilder();
		const save = () =>
			saveDeployedThemeSource({
				env: {
					ARTIFACTS: binding,
					CF_ACCOUNT_ID: "account",
					SITE_BUILDER_STORAGE: bucket,
				} as never,
				orgSlug: site.slug,
				stagingAttemptId: first.stagingAttemptId,
				published: {
					version: 1,
					etag: "etag",
					sourceRevision: { kind: "editable_source_digest", value: digest },
				},
			});
		const saved = await save();
		expect(await save()).toBe(saved);
		expect(recordTenantBundleSourceCommit).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({ version: 1, etag: "etag", commit: saved }),
		);

		// Opened again: the site's own theme with its edit, not the default starter.
		await prepareAuthoringWorkspace(builder() as never, {
			templateSlug,
			existingSite: true,
			source: { remote, token: "token" },
		});
		const { digest: reopened } = await digestEditableThemeSource(
			builder() as never,
			templateSlug,
		);
		expect(reopened).toBe(digest);

		// Changed and deployed from the saved theme after one more restart.
		await restartBuilder();
		const change = await commitThemeArtifactFiles({
			repo,
			remote,
			expectedHead: saved!,
			files: [{ path: layout, content: "second edit" }],
			message: "Second edit",
		});
		const { path } = await deploy(
			templateSlug,
			1,
			{},
			{
				sourceCommit: (change as { commit: string }).commit,
				artifacts: binding,
			},
		);
		expect(await files(path)).toEqual({
			...TEMPLATE_SNAPSHOTS[templateSlug],
			[page]: "first edit",
			[layout]: "second edit",
		});
	},
	30_000,
);
