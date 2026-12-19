import { describe, expect, it, vi } from "vite-plus/test";
import type { ArtifactsBinding } from "../types";
import { digestEditableThemeSource } from "./source-provenance";
import { inspectWorkspaceSourceStatus } from "./workspace-source-status";

const COMMIT = "a".repeat(40);
const ROOT = "b".repeat(40);
const SRC = "c".repeat(40);
const PAGES = "d".repeat(40);
const PAGE_DIR = "/workspace/src/pages/";
const SOURCE = { "index.astro": "<h1>Active</h1>" };
const PROVIDER_SECRET = "test-secret-do-not-return";

type Files = Record<string, string | Uint8Array<ArrayBuffer>>;
type StatusInput = Parameters<typeof inspectWorkspaceSourceStatus>[0];

function trackReads(slow: boolean) {
	let pending = 0;
	let peak = 0;
	return {
		async read<T>(value: T) {
			if (!slow) return value;
			pending++;
			peak = Math.max(peak, pending);
			await new Promise((resolve) => setTimeout(resolve, 1));
			pending--;
			return value;
		},
		peak: () => peak,
	};
}

// These cases only need one directory of source files.
function fixture({
	workspace = SOURCE,
	committed = SOURCE,
	failure,
	slowReads = false,
}: {
	workspace?: Files;
	committed?: Files;
	failure?: "commit read" | "missing blob" | "symlink";
	slowReads?: boolean;
} = {}) {
	const sandboxReads = trackReads(slowReads);
	const artifactReads = trackReads(slowReads);
	const dispose = vi.fn();
	const createToken = vi.fn();
	const blobs = new Map<string, Blob>();
	const pageEntries = Object.entries(committed).map(
		([name, content], index) => {
			const hash = (index + 1).toString(16).padStart(40, "0");
			blobs.set(hash, new Blob([content]));
			return failure === "symlink"
				? { name, type: "symlink", mode: "120000", hash }
				: { name, type: "blob", mode: "100644", hash };
		},
	);
	const trees = new Map([
		[ROOT, [{ name: "src", type: "tree", mode: "40000", hash: SRC }]],
		[SRC, [{ name: "pages", type: "tree", mode: "40000", hash: PAGES }]],
		[PAGES, pageEntries],
	]);
	const get = vi.fn(async (name: string) => {
		if (name !== "cms-theme-acme") throw new Error("Unexpected repository");
		return {
			[Symbol.dispose]: dispose,
			createToken,
			async readCommit(commit: string) {
				if (failure === "commit read") throw new Error(PROVIDER_SECRET);
				return commit === COMMIT ? { hash: COMMIT, treeHash: ROOT } : null;
			},
			async readTree(hash: string) {
				return trees.get(hash) ?? null;
			},
			async readBlob(hash: string) {
				return artifactReads.read(
					failure === "missing blob" ? null : (blobs.get(hash) ?? null),
				);
			},
		};
	});
	const sandbox = {
		async listFiles(root: string) {
			if (root !== "/workspace/src") throw new Error("Unexpected source root");
			return Object.keys(workspace).map((name) => ({
				type: "file",
				relativePath: `pages/${name}`,
			}));
		},
		async readFile(path: string, options?: { encoding?: "none" | "utf8" }) {
			const file = path.startsWith(PAGE_DIR)
				? workspace[path.slice(PAGE_DIR.length)]
				: undefined;
			if (file === undefined) throw new Error("Missing file");
			const bytes =
				typeof file === "string" ? new TextEncoder().encode(file) : file;
			const content =
				options?.encoding === "none" ? bytes : new TextDecoder().decode(bytes);
			return sandboxReads.read({ content, size: bytes.byteLength });
		},
		writeFile: vi.fn(),
		exec: vi.fn(),
	};
	return {
		inspect: (
			revision: StatusInput["activeSourceRevision"] = {
				kind: "artifacts_commit",
				value: COMMIT,
			},
		) =>
			inspectWorkspaceSourceStatus({
				orgSlug: "acme",
				templateSlug: "tedix",
				sandbox: sandbox as unknown as StatusInput["sandbox"],
				activeVersion: 4,
				activeSourceRevision: revision,
				artifacts: { get } as unknown as ArtifactsBinding,
			}),
		workspaceDigest: () => digestEditableThemeSource(sandbox, "tedix"),
		sandbox,
		get,
		dispose,
		createToken,
		sandboxReads,
		artifactReads,
	};
}

describe("CMS builder workspace source status", () => {
	// The final bytes both decode to a replacement character but hash differently.
	const image = new Uint8Array([137, 80, 78, 71, 0, 255]);
	const active = { ...SOURCE, "image.png": image };

	it("matches editable text and binary files despite locked file differences, without writing or minting credentials", async () => {
		const f = fixture({
			workspace: { ...active, "rss.xml.ts": "workspace lock" },
			committed: { ...active, "rss.xml.ts": "commit lock" },
		});
		expect(await f.inspect()).toMatchObject({
			status: "matches_active_source",
			activeVersion: 4,
			activeSourceCommit: COMMIT,
		});
		expect(f.dispose).toHaveBeenCalledOnce();
		expect(f.createToken).not.toHaveBeenCalled();
		expect(f.sandbox.writeFile).not.toHaveBeenCalled();
		expect(f.sandbox.exec).not.toHaveBeenCalled();
	});

	it.each([
		[
			"changed binary bytes",
			{
				workspace: {
					...active,
					"image.png": new Uint8Array([137, 80, 78, 71, 0, 254]),
				},
				committed: active,
			},
		],
		["added file", { workspace: active }],
		["removed file", { committed: active }],
	] as const)("reports drift for %s", async (_case, files) => {
		expect((await fixture(files).inspect()).status).toBe(
			"differs_from_active_source",
		);
	});

	it("reads concurrently without starting every read at once on either side", async () => {
		const fileCount = 20;
		const source = Object.fromEntries(
			Array.from({ length: fileCount }, (_, index) => [
				`page-${index}.astro`,
				`<p>${index}</p>`,
			]),
		);
		const f = fixture({
			workspace: source,
			committed: source,
			slowReads: true,
		});
		await f.inspect();
		for (const reads of [f.sandboxReads, f.artifactReads]) {
			expect(reads.peak()).toBeGreaterThan(1);
			expect(reads.peak()).toBeLessThan(fileCount);
		}
	});

	it("reports absent source without contacting Artifacts", async () => {
		const f = fixture();
		expect((await f.inspect(null)).status).toBe("no_artifacts_source");
		expect(f.get).not.toHaveBeenCalled();
	});

	it.each([
		["matching", SOURCE, "matches_active_source"],
		[
			"changed",
			{ "index.astro": "<h1>Draft</h1>" },
			"differs_from_active_source",
		],
		["empty", {}, "unavailable"],
	] as const)(
		"checks a %s workspace against the active digest without Artifacts",
		async (_case, workspace, status) => {
			const { digest } = await fixture().workspaceDigest();
			const f = fixture({ workspace });
			expect(
				await f.inspect({ kind: "editable_source_digest", value: digest }),
			).toMatchObject({
				status,
				activeSourceCommit: null,
				activeSourceDigest: digest,
			});
			expect(f.get).not.toHaveBeenCalled();
		},
	);

	it.each(["commit read", "missing blob", "symlink"] as const)(
		"fails closed and releases the repository on %s",
		async (failure) => {
			const f = fixture({ failure });
			const result = await f.inspect();
			expect(result.status).toBe("unavailable");
			expect(f.dispose).toHaveBeenCalledOnce();
			if (failure === "commit read") {
				expect(JSON.stringify(result)).not.toContain(PROVIDER_SECRET);
			}
		},
	);
});
