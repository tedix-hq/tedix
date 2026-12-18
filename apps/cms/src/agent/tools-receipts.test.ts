import git, { type TreeEntry } from "isomorphic-git";
import { GitMemoryFs } from "@tedix/worker-kit/git-memory-fs";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { toJSONSchema, type ZodType } from "zod";
import { findSecretValuePattern } from "../../../mcp/src/mcp/utils/secret-egress-scan";
const mocks = vi.hoisted(() => ({
	inputSchemas: new Map<string, ZodType>(),
	outputSchemas: new Map<string, ZodType>(),
	handlers: new Map<
		string,
		(args: Record<string, unknown>) => Promise<{
			structuredContent: Record<string, unknown>;
		}>
	>(),
	start: vi.fn(),
	read: vi.fn(),
	cancel: vi.fn(),
}));
vi.mock("@tedix/mcp-shared/server", () => ({
	createMcpServer: () => ({
		registerTool: (
			name: string,
			config: { outputSchema: ZodType; inputSchema: ZodType },
			handler: never,
		) => {
			mocks.inputSchemas.set(name, config.inputSchema);
			mocks.outputSchemas.set(name, config.outputSchema);
			mocks.handlers.set(name, handler);
		},
	}),
}));
vi.mock("./preview-exec-runner", async (original) => ({
	...(await original<object>()),
	startCmsPreviewExec: mocks.start,
	readCmsPreviewExecStatus: mocks.read,
	cancelCmsPreviewExec: mocks.cancel,
}));
vi.mock("./build-runner", async (original) => ({
	...(await original<object>()),
	readCmsSandboxBuildStatus: mocks.read,
	cancelCmsSandboxBuild: mocks.cancel,
}));
vi.mock("./theme-artifacts", async (original) => ({
	...(await original<object>()),
	readThemeArtifactRepoSeedStatus: mocks.read,
	readThemeArtifactRepoCommitStatus: mocks.read,
	cancelThemeArtifactRepoSeed: mocks.cancel,
}));
import { buildSiteBuilderMcpServer } from "./tools";
import type { SiteBuilderToolContext } from "./tools-shared";

const terminal = {
	jobId: "one",
	status: "complete",
	exitCode: 0,
	running: false,
	startedAt: "2026-09-20T03:48:24.711Z",
	durationMs: 288,
	stdoutTail: "stdout\n",
	stderrTail: "stderr\n",
	logTail: "stdout\nstderr\n",
	command: "echo ok",
	seed: { commit: "abc", ok: true },
	successMarkerDetected: true,
	message: "complete",
};
const running = {
	...terminal,
	status: "running",
	exitCode: null,
	running: true,
};
const missing = {
	...terminal,
	status: "failed",
	exitCode: null,
	running: false,
	startedAt: null,
	durationMs: null,
	...{ stdoutTail: "", stderrTail: "", logTail: "" },
	seed: null,
	message: "process was not found",
};
const observed = { ...terminal, startedAt: Date.parse(terminal.startedAt) };
const stale = { ...running, startedAt: observed.startedAt };
const done = { status: "complete", exitCode: 0, durationMs: 288 };

function setup(
	initial: Record<string, unknown> | string | null,
	overrides: Partial<SiteBuilderToolContext> = {},
) {
	let value =
		typeof initial === "string" || initial === null
			? initial
			: JSON.stringify(initial);
	let revision = 1;
	let race: (() => void) | undefined;
	const put = vi.fn(
		async (_key: string, body: string, options: R2PutOptions) => {
			race?.();
			race = undefined;
			const condition = options.onlyIf as R2Conditional;
			if (
				value !== null
					? condition.etagMatches !== String(revision)
					: condition.etagDoesNotMatch !== "*"
			)
				return null;
			value = body;
			revision++;
			return { etag: String(revision) };
		},
	);
	const storage = {
		get: vi.fn(async () => {
			const snapshot = value;
			const etag = String(revision);
			return snapshot === null
				? null
				: { etag, json: async () => JSON.parse(snapshot) };
		}),
		put,
	};
	const artifactCommitSandbox = vi.fn(() => ({}));
	buildSiteBuilderMcpServer({
		orgSlug: "acme",
		templateSlug: "tedix",
		storage,
		sandbox: {},
		artifactCommitSandbox,
		...overrides,
	} as unknown as SiteBuilderToolContext);
	return {
		put,
		artifactCommitSandbox,
		stored: () =>
			value === null ? null : (JSON.parse(value) as Record<string, unknown>),
		raceWith: (winner: Record<string, unknown>) => {
			race = () => {
				value = JSON.stringify(winner);
				revision++;
			};
		},
	};
}

beforeEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
	mocks.handlers.clear();
	mocks.outputSchemas.clear();
});

it("returns schema-valid JSON preview output when process properties are RPC stubs", async () => {
	const { startedAt } = terminal;
	const process = {
		id: () => {
			throw new Error("Do not read the RPC id property");
		},
		status: async () => ({ state: "running", command: ["astro"], startedAt }),
		logSnapshot: async () => ({ stdout: "ok", stderr: "", truncated: false }),
		waitForPort: async () => {},
	};
	setup(null, {
		previewHostname: "preview.example.com",
		sandbox: {
			getCmsJobId: vi.fn().mockResolvedValueOnce(null).mockResolvedValue("p"),
			launchCmsJob: async () => "p",
			getProcess: async () => process,
		} as unknown as SiteBuilderToolContext["sandbox"],
	});
	for (const tool of ["theme_preview_start", "theme_preview_status"]) {
		const { structuredContent } = await mocks.handlers.get(tool)!({});
		expect(structuredContent.processId).toBe("p");
		const json = JSON.parse(JSON.stringify(structuredContent));
		expect(json).toEqual(structuredContent);
		expect(mocks.outputSchemas.get(tool)!.parse(json)).toEqual(json);
	}
});

it.each([false, true])(
	"commits editable files without a sandbox and fences a concurrent push (deletion: %s)",
	async (deletion) => {
		const fs = new GitMemoryFs();
		const dir = "/remote";
		await git.init({ fs, dir, defaultBranch: "main" });
		const bytes = new TextEncoder().encode("existing");
		const blob = await git.writeBlob({ fs, dir, blob: bytes });
		const node = (path: string, oid: string, mode = "100644"): TreeEntry => ({
			path,
			oid,
			mode,
			type: mode === "040000" ? "tree" : "blob",
		});
		const writeTree = (tree: TreeEntry[]) => git.writeTree({ fs, dir, tree });
		const text = async (oid: string, filepath: string) =>
			new TextDecoder().decode(
				(await git.readBlob({ fs, dir, oid, filepath })).blob,
			);
		const list = async (oid: string, filepath: string) =>
			(await git.readTree({ fs, dir, oid, filepath })).tree;
		const pages = await writeTree([
			node("index.astro", blob, "100755"),
			node("link", blob, "120000"),
			node("sitemap-apps.xml.ts", blob),
			node("obsolete", await writeTree([node("last.astro", blob)]), "040000"),
		]);
		const tree = await writeTree([
			node("src", await writeTree([node("pages", pages, "040000")]), "040000"),
			node("README.md", blob),
		]);
		const author = { name: "T", email: "t@t", timestamp: 1, timezoneOffset: 0 };
		const base = await git.writeCommit({
			fs,
			dir,
			commit: { tree, parent: [], author, committer: author, message: "Base" },
		});
		let head = base;
		let wrongReadback = false;
		const competitor = "b".repeat(40);
		const createToken = vi.fn(async () => ({ plaintext: "fixture-private" }));
		const repo = {
			log: async () => [{ hash: head }],
			readCommit: vi.fn(async (oid: string) => ({
				hash: oid,
				treeHash:
					wrongReadback && oid !== base
						? tree
						: (await git.readCommit({ fs, dir, oid })).commit.tree,
			})),
			readTree: async (oid: string) =>
				(await git.readTree({ fs, dir, oid })).tree.map((entry) => ({
					name: entry.path,
					mode: entry.mode,
					type: entry.type,
					hash: entry.oid,
				})),
			createToken,
			[Symbol.dispose]() {},
		};
		const receipts = new Map<string, unknown>();
		const f = setup(null, {
			artifacts: { get: async () => repo } as never,
			artifactsAccountId: "a".repeat(32),
			artifactsNamespace: "test",
			storage: {
				get: async (key: string) =>
					receipts.has(key)
						? { etag: "saved", json: async () => receipts.get(key) }
						: null,
				put: async (key: string, body: string) => {
					receipts.set(key, JSON.parse(body));
					return { etag: "saved" };
				},
			} as unknown as R2Bucket,
			sandbox: new Proxy({} as SiteBuilderToolContext["sandbox"], {
				get() {
					throw new Error("Authoring sandbox unavailable");
				},
			}),
		});
		f.artifactCommitSandbox.mockImplementation(() => {
			throw new Error("Job sandbox unavailable");
		});
		let race = false;
		const ref = "refs/heads/main";
		const packet = (value: string) =>
			(value.length + 4).toString(16).padStart(4, "0") + value;
		const gitResponse = (body: string, kind: string) =>
			new Response(body, {
				headers: { "Content-Type": `application/x-git-receive-pack-${kind}` },
			});
		const fetcher = vi.fn<typeof fetch>(async (_url, init = {}) => {
			expect(new Headers(init.headers).get("Authorization")).toBe(
				"Bearer fixture-private",
			);
			expect(init.redirect).toBe("manual");
			if (init.method === "GET") {
				return gitResponse(
					packet("# service=git-receive-pack\n") +
						"0000" +
						// Captured Artifacts advertisement shape; repository names and OIDs replaced.
						packet(
							head +
								" HEAD\0agent=gitty/1.0 object-format=sha1 report-status report-status-v2 delete-refs atomic ofs-delta side-band side-band-64k symref=HEAD:refs/heads/main\n",
						) +
						packet(competitor + " refs/heads/agent/draft\n") +
						packet(head + " " + ref + "\n") +
						packet(competitor + " refs/tags/bundle-v1\n") +
						packet(head + " refs/tags/bundle-v1^{}\n") +
						"0000",
					"advertisement",
				);
			}
			const body = init.body as Uint8Array;
			const decoder = new TextDecoder();
			const size = Number.parseInt(decoder.decode(body.subarray(0, 4)), 16);
			const [oldOid, newOid] = decoder
				.decode(body.subarray(4, size))
				.split(" ");
			expect(oldOid).toBe(base);
			expect(decoder.decode(body.subarray(size, size + 4))).toBe("0000");
			if (race) head = competitor;
			let status = "ng " + ref + " failed to lock\n";
			if (oldOid === head) {
				const filepath = ".git/objects/pack/fixture.pack";
				const pack = body.subarray(size + 4);
				await fs.promises.mkdir(`${dir}/.git/objects/pack`, {
					recursive: true,
				});
				await fs.promises.writeFile(`${dir}/${filepath}`, pack);
				const { oids } = await git.indexPack({ fs, dir, filepath });
				expect(oids).toContain(newOid);
				head = newOid!;
				status = "ok " + ref + "\n";
			}
			return gitResponse(
				packet("unpack ok\n") + packet(status) + "0000",
				"result",
			);
		});
		vi.stubGlobal("fetch", fetcher);
		try {
			const commit = mocks.handlers.get("commit_theme_artifact_files")!;
			const path = "src/pages/sitemap-apps.xml.ts";
			const args = {
				expectedHead: base,
				message: "Fix app sitemap",
				themeRelease: {
					upstreamStarterRevision: "1234567890abcdef1234567890abcdef12345678",
					supportedBlocks: { marketing_hero: [1, 2] },
				},
				files: [
					...(deletion
						? [
								{ path, delete: true },
								{ path: "src/pages/obsolete/last.astro", delete: true },
								{ path: "src/pages/missing/file.astro", delete: true },
							]
						: [{ path, content: "new route\n" }]),
					{
						path: "src/pages/index.astro",
						content: deletion ? "" : "updated page\n",
					},
				],
			};
			const input = mocks.inputSchemas.get("commit_theme_artifact_files")!;
			const release = (patch: Record<string, unknown>) => ({
				...args,
				themeRelease: { ...args.themeRelease, ...patch },
			});
			const token = "ghp_" + "123456".repeat(6);
			const opaque = "AbCd0123456789".repeat(3);
			const json = JSON.stringify({ ...args.themeRelease, token: opaque });
			const releaseFile = { path: "src/theme-release.json", content: json };
			expect(input.safeParse(args).success).toBe(true);
			const jsonSchema = toJSONSchema(input, { unrepresentable: "any" });
			expect(findSecretValuePattern(args, jsonSchema)).toBeNull();
			for (const invalid of [
				release({ credential: "unexpected" }),
				{ ...args, files: [{ path, delete: true, content: "" }] },
			])
				expect(input.safeParse(invalid).success).toBe(false);
			for (const credentials of [
				{ ...args, message: "Bearer fixture_credential_1234567890" },
				{ ...args, files: [{ path, content: `token=${opaque}` }] },
				{ ...args, themeRelease: undefined, files: [releaseFile] },
				release({ supportedBlocks: { [token]: [1] } }),
				release({ upstreamStarterRevision: token }),
			])
				expect(findSecretValuePattern(credentials, jsonSchema)).not.toBeNull();
			for (const invalid of [
				{ ...args, themeRelease: undefined, files: [] },
				...[
					[{ path: "src/theme-release.json", delete: true }],
					[{ path: "package.json", delete: true }],
					[{ path: "src/pages/../index.astro", delete: true }],
					[
						{ path, delete: true },
						{ path, content: "" },
					],
				].map((files) => ({ ...args, files })),
			])
				expect(await commit(invalid)).toMatchObject({ isError: true });
			const reply = await commit(args);
			const committed = head;
			expect(reply.structuredContent).toMatchObject({
				status: "complete",
				result: { committed: true, commit: committed },
			});
			expect(JSON.stringify(reply)).not.toContain("fixture-private");
			const stored = await git.readCommit({ fs, dir, oid: committed });
			expect(stored.commit.parent).toEqual([base]);
			expect(
				JSON.parse(await text(committed, "src/theme-release.json")),
			).toEqual(args.themeRelease);
			expect(await text(committed, "README.md")).toBe("existing");
			if (deletion) {
				expect(reply.structuredContent.result).toMatchObject({
					deletedPaths: args.files
						.filter((file) => "delete" in file)
						.map((file) => file.path),
				});
				await expect(text(committed, path)).rejects.toThrow();
				expect(await text(committed, "src/pages/index.astro")).toBe("");
			} else expect(await text(committed, path)).toBe("new route\n");
			const pagesTree = await list(committed, "src/pages");
			expect(pagesTree).toContainEqual(
				expect.objectContaining({ path: "index.astro", mode: "100755" }),
			);
			expect(pagesTree).toContainEqual(node("link", blob, "120000"));
			expect(
				pagesTree.filter((entry) =>
					["obsolete", "missing", "sitemap-apps.xml.ts"].includes(entry.path),
				),
			).toHaveLength(deletion ? 0 : 2);
			const status = await mocks.handlers.get("theme_artifact_commit_status")!({
				jobId: reply.structuredContent.jobId,
			});
			expect(status.structuredContent).toMatchObject({
				result: { committed: true, commit: committed },
			});
			expect((await commit(args)).structuredContent).toMatchObject({
				result: { conflict: true, remoteHead: committed },
			});
			expect(
				(await commit({ ...args, expectedHead: committed })).structuredContent,
			).toMatchObject({ result: { unchanged: true, commit: committed } });
			await expect(
				commit({
					...args,
					expectedHead: committed,
					files: [{ path: "src/pages/link/route.ts", content: "blocked" }],
				}),
			).rejects.toThrow("parent is not a directory");
			expect(createToken).toHaveBeenCalledOnce();
			expect(fetcher).toHaveBeenCalledTimes(2);

			head = base;
			for (const path of ["src/pages/link", "src/pages/obsolete"])
				await expect(
					commit({ ...args, files: [{ path, delete: true }] }),
				).rejects.toThrow("destination is not a regular file");
			race = true;
			expect((await commit(args)).structuredContent).toMatchObject({
				result: { conflict: true, remoteHead: competitor },
			});
			head = base;
			race = false;
			if (deletion) {
				wrongReadback = true;
				await expect(commit(args)).rejects.toThrow(
					"Artifacts tree was not confirmed at commit",
				);
			} else {
				expect(
					(await commit({ ...args, files: [] })).structuredContent,
				).toMatchObject({ result: { committed: true, commit: head } });
				expect(JSON.parse(await text(head, "src/theme-release.json"))).toEqual(
					args.themeRelease,
				);
			}
			expect(f.artifactCommitSandbox).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	},
);

it("polls only an admitted isolated commit job and preserves its terminal receipt", async () => {
	const jobId = "tac-00000000-0000-4000-8000-000000000000";
	const commitStatus = () =>
		mocks.handlers.get("theme_artifact_commit_status")!({ jobId });
	let f = setup(null);
	await expect(commitStatus()).rejects.toThrow("job receipt was not found");
	expect(f.artifactCommitSandbox).not.toHaveBeenCalled();
	expect(mocks.read).not.toHaveBeenCalled();
	f = setup({ ...running, jobId });
	mocks.read.mockResolvedValue({ ...observed, jobId });
	expect((await commitStatus()).structuredContent).toMatchObject({
		jobId,
		status: "complete",
	});
	expect(f.artifactCommitSandbox).toHaveBeenCalledWith(jobId);
	expect(f.artifactCommitSandbox).toHaveBeenCalledOnce();
});

it("rejects blank and oversized preview commands and launches a trimmed command", async () => {
	setup(null);
	const input = mocks.inputSchemas.get("theme_preview_exec")!;
	for (const command of ["", " \t\n", "a".repeat(10 * 1024)]) {
		expect(input.safeParse({ command }).success).toBe(false);
	}

	mocks.start.mockResolvedValue({ jobId: observed.jobId });
	mocks.read.mockResolvedValue(observed);
	const args = input.parse({ command: "  echo ok \n", waitMs: 0 }) as Record<
		string,
		unknown
	>;
	const result = await mocks.handlers.get("theme_preview_exec")!(args);
	expect(mocks.start).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ command: "echo ok" }),
	);
	expect(result.structuredContent.status).toBe("complete");
});

it("allows a native container cold start beyond the short probe timeout", async () => {
	vi.useFakeTimers();
	setup(null);
	mocks.start.mockImplementation(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30_000));
		const { jobId, startedAt } = observed;
		return { jobId, processId: "native-one", startedAt };
	});
	mocks.read.mockResolvedValue(observed);
	const result = mocks.handlers.get("theme_preview_exec")!({
		command: "echo ok",
		waitMs: 0,
	});
	let settled = false;
	void result.finally(() => (settled = true));
	await vi.advanceTimersByTimeAsync(25_001);
	expect(settled).toBe(false);
	await vi.advanceTimersByTimeAsync(4_999);
	expect((await result).structuredContent.status).toBe("complete");
});

it("rewrites a corrupt preview command receipt with a fresh observation", async () => {
	const f = setup("not JSON");
	mocks.read.mockResolvedValue(observed);

	const result = await mocks.handlers.get("theme_preview_exec_status")!({
		jobId: observed.jobId,
	});

	expect(mocks.read).toHaveBeenCalledOnce();
	expect(result.structuredContent).toMatchObject(done);
	expect(f.put.mock.calls[0]![2].onlyIf).toEqual({ etagMatches: "1" });
	expect(f.stored()).toEqual(result.structuredContent);
});

describe.each(["theme_preview_exec", "theme_build", "theme_artifact_seed"])(
	"%s receipts",
	(tool) => {
		const call = (suffix: string) =>
			mocks.handlers.get(`${tool}_${suffix}`)!({ jobId: "one" });
		it.each([
			["complete", 0],
			["timeout", 124],
			["cancelled", null],
			["failed", 1],
		])(
			"retains %s after process loss on status and cancel",
			async (status, exitCode) => {
				const receipt = { ...terminal, status, exitCode };
				const f = setup(receipt);
				expect((await call("status")).structuredContent).toEqual(receipt);
				expect((await call("cancel")).structuredContent).toEqual({
					...receipt,
					cancelled: false,
					previousStatus: status,
				});
				expect(mocks.read).not.toHaveBeenCalled();
				expect(mocks.cancel).not.toHaveBeenCalled();
				expect(f.put).not.toHaveBeenCalled();
				expect(f.stored()).toEqual(receipt);
			},
		);
		it("does not turn loss of a running process into a terminal proof", async () => {
			const f = setup(running);
			mocks.read.mockResolvedValue(missing);
			const { logTail } = terminal;
			const lost = { ...done, status: "failed", exitCode: null, logTail };
			expect((await call("status")).structuredContent).toMatchObject(lost);
			mocks.read.mockResolvedValue(observed);
			expect((await call("status")).structuredContent.status).toBe("complete");
			expect(f.stored()?.status).toBe("complete");
			expect(mocks.read).toHaveBeenCalledTimes(2);
		});
		it("persists the first observed terminal result with an absence condition", async () => {
			const f = setup(null);
			mocks.read.mockResolvedValue(observed);
			expect((await call("status")).structuredContent).toMatchObject(done);
			expect(f.put).toHaveBeenCalledOnce();
			expect(f.put.mock.calls[0]![2].onlyIf).toEqual({ etagDoesNotMatch: "*" });
			expect(f.stored()).toMatchObject(done);
		});
		it.each([null, running])(
			"a stale observation cannot overwrite a concurrent terminal receipt",
			async (initial) => {
				const f = setup(initial);
				mocks.read.mockResolvedValue(stale);
				f.raceWith(terminal);
				expect((await call("status")).structuredContent).toEqual(terminal);
				expect(f.stored()).toEqual(terminal);
				expect(mocks.read).toHaveBeenCalledOnce();
			},
		);
		it("surfaces repeated CAS conflicts without an unconditional write or repeated cancellation", async () => {
			const f = setup(running);
			f.put.mockResolvedValue(null);
			mocks.cancel.mockResolvedValue({
				...observed,
				cancelled: false,
				previousStatus: "complete",
			});
			await expect(call("cancel")).rejects.toThrow("changed concurrently");
			expect(mocks.cancel).toHaveBeenCalledOnce();
			expect(f.stored()).toEqual(running);
			for (const [, , options] of f.put.mock.calls)
				expect(options.onlyIf).toEqual({ etagMatches: "1" });
		});
		it("cancel preserves terminal winner and does not repeat the native effect after CAS conflict", async () => {
			const f = setup(running);
			const native = { ...observed, status: "cancelled", exitCode: 143 };
			const result = { ...native, cancelled: true, previousStatus: "running" };
			mocks.cancel.mockResolvedValue(result);
			f.raceWith(terminal);
			const winner = { ...done, cancelled: false };
			expect((await call("cancel")).structuredContent).toMatchObject(winner);
			expect(f.stored()).toEqual(terminal);
			expect(mocks.cancel).toHaveBeenCalledOnce();
		});
	},
);
