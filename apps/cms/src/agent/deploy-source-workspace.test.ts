import { execFile } from "node:child_process";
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
import { authoringWorkspaceState } from "./authoring-workspace";
import { createSourceWorkspace } from "./deploy-source-workspace";
import { deployStatusKey } from "./deploy-status";

vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class extends Error {},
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
	value.replace(
		/(?<![\w-])\/(?=workspace|tmp\/tedix-cms-deploy-)/g,
		`${root}/`,
	);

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
		readFile: async (path: string) => ({
			content: await readFile(onDisk(path), "utf8"),
		}),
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
) {
	const env = {
		SITE_BUILDER_STORAGE: {
			get: async (key: string) =>
				key in receipts ? { json: async () => receipts[key] } : null,
		},
	};
	return createSourceWorkspace(builder() as never, {
		env: env as never,
		jobId: V1,
		site,
		expectedActiveVersion,
		templateSlug,
	});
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

	it("never replaces a healthy live theme with the starter after a builder reset", async () => {
		await expect(deploy("marketing", 1)).rejects.toMatchObject({
			code: "THEME_SOURCE_UNAVAILABLE",
		});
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
