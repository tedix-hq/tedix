import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
	rmSync,
	renameSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { saveUnrestoredCommit } from "../routes/admin/workstation/saved-commit";
import { repoTransactionCommand } from "./repo-preflight";
import {
	persistWorkstationRecoveryCheckpoint as persist,
	restoreWorkstationRecoveryCheckpoint as restore,
} from "./recovery-checkpoint";
import type {
	WithLockedCheckpoint,
	LockedCheckpointNative,
} from "./recovery-checkpoint-lock";

// The real deadline helper also imports the Worker-only Sandbox SDK. These
// tests execute Git locally and do not invoke the native process wait boundary.
vi.mock("@cloudflare/sandbox", () => ({
	ProcessWaitTimeoutError: class extends Error {},
}));

const comments = vi.hoisted(() => ({
	getWorkItemCommentById: vi.fn(async () => null),
	addWorkItemCommentIfAbsent: vi.fn(
		async (_db: unknown, _comment: { workItemId: string; body: string }) => {},
	),
}));
vi.mock("@tedix/db/queries/work-items/comments", () => comments);
vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("../core-store", () => ({ coreStoreReady: () => true }));

const provenance = {
	taskId: "task",
	workstationId: "workstation",
	leaseId: "lease",
	containerPlacementId: "placement",
};
const env = { ...process.env };
for (const key of Object.keys(env))
	if (key.startsWith("GIT_")) Reflect.deleteProperty(env, key);
// A commit otherwise starts detached maintenance that can still write to .git
// while cleanup deletes the repository.
Object.assign(env, {
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: "maintenance.auto",
	GIT_CONFIG_VALUE_0: "false",
});
function run(cwd: string, command: string): string {
	return execFileSync("bash", ["-c", command], {
		cwd,
		env,
		encoding: "utf8",
		maxBuffer: 24 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
}
function storageFixture() {
	const objects = new Map<string, { text: string; etag: string }>();
	let version = 0;
	const storage = {
		get: vi.fn(async (key: string) => {
			const value = objects.get(key);
			return value
				? {
						etag: value.etag,
						size: Buffer.byteLength(value.text),
						text: async () => value.text,
					}
				: null;
		}),
		put: vi.fn(
			async (
				key: string,
				text: string,
				options?: {
					onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
				},
			) => {
				const previous = objects.get(key);
				if (
					(options?.onlyIf?.etagMatches !== undefined &&
						previous?.etag !== options.onlyIf.etagMatches) ||
					(options?.onlyIf?.etagDoesNotMatch === "*" && previous)
				)
					return null;
				const value = { text, etag: `version-${++version}` };
				objects.set(key, value);
				return { etag: value.etag };
			},
		),
	};
	return { objects, storage };
}
function nativeFixture(cwd: string) {
	let locked = false;
	const native: LockedCheckpointNative = {
		exec: vi.fn(async (command) => {
			expect(locked).toBe(true);
			try {
				return { exitCode: 0, stdout: run(cwd, command), stderr: "" };
			} catch (error) {
				const e = error as { status: number; stdout: string; stderr: string };
				return { exitCode: e.status, stdout: e.stdout, stderr: e.stderr };
			}
		}),
		writeFile: vi.fn(async (path, content) => {
			expect(locked).toBe(true);
			writeFileSync(path, content);
		}),
	};
	const withLockedCheckpoint: WithLockedCheckpoint = async (operation) => {
		expect(locked).toBe(false);
		locked = true;
		try {
			return await operation(native);
		} finally {
			locked = false;
		}
	};
	return { native, withLockedCheckpoint };
}
let seed:
	| {
			directory: string;
			source: string;
			target: string;
			preparedStartSha: string;
	  }
	| undefined;
beforeAll(() => {
	const directory = mkdtempSync(join(tmpdir(), "checkpoint-git-seed-"));
	const source = join(directory, "source");
	const target = join(directory, "target");
	run(directory, "git init -q source");
	for (const [path, text] of Object.entries({
		"file.txt": "original\n",
		"delete.txt": "delete me\n",
		"rename.txt": "rename me\n",
		".gitignore": "ignored\n",
	}))
		writeFileSync(join(source, path), text);
	writeFileSync(join(source, "binary.dat"), Buffer.from([0, 1, 2, 255]));
	run(
		source,
		"git config user.name Checkpoint; git config user.email checkpoint@example.test; git add .; git commit -qm initial",
	);
	const preparedStartSha = run(source, "git rev-parse HEAD").trim();
	run(directory, "git clone --quiet --no-local source target");
	seed = { directory, source, target, preparedStartSha };
});
afterAll(() => {
	if (seed) rmSync(seed.directory, { recursive: true, force: true });
});
function fixture() {
	if (!seed) throw new Error("checkpoint seed is unavailable");
	const directory = mkdtempSync(join(tmpdir(), "checkpoint-git-"));
	const source = join(directory, "source");
	const target = join(directory, "target");
	cpSync(seed.source, source, { recursive: true });
	cpSync(seed.target, target, { recursive: true });
	const preparedStartSha = seed.preparedStartSha;
	const store = storageFixture();
	const producer = nativeFixture(source);
	const consumer = nativeFixture(target);
	const common = {
		manifestKey: "task/active.json",
		storage: store.storage,
		workdir: "/repo",
		preparedStartSha,
		provenance,
	};
	return {
		directory,
		source,
		target,
		store,
		producer,
		consumer,
		preparedStartSha,
		capture: {
			...common,
			...producer,
			patchPrefix: "task/patches",
			reason: "terminal-observation",
		},
		restore: {
			...common,
			...consumer,
			provenance: {
				...provenance,
				leaseId: "replacement",
				containerPlacementId: "new-placement",
			},
		},
		cleanup: () => rmSync(directory, { recursive: true, force: true }),
		manifest: () => JSON.parse(store.objects.get(common.manifestKey)!.text),
	};
}
async function savePatch(f: ReturnType<typeof fixture>, text = "saved\n") {
	writeFileSync(join(f.source, "file.txt"), text);
	const saved = await persist(f.capture);
	expect(saved.status, saved.error).toBe("persisted");
	return saved.patchKey!;
}
async function usingFixture(
	operation: (f: ReturnType<typeof fixture>) => Promise<void>,
) {
	const f = fixture();
	try {
		await operation(f);
	} finally {
		f.cleanup();
	}
}
function commit(source: string, text: string): string {
	writeFileSync(join(source, "file.txt"), text);
	run(source, "git add file.txt; git commit -qm saved");
	return run(source, "git rev-parse HEAD").trim();
}

describe("Git checkpoint preservation", () => {
	it("restores unpublished ancestry plus binary, rename, deletion and untracked bytes", async () =>
		usingFixture(async (f) => {
			const first = commit(f.source, "first commit\n");
			const head = commit(f.source, "second commit\n");
			writeFileSync(
				join(f.source, "file.txt"),
				Buffer.from([0x61, 0xff, 0x0a]),
			);
			writeFileSync(join(f.source, "new ' file.txt"), "new\n");
			writeFileSync(join(f.source, "binary.dat"), Buffer.from([0, 99, 255, 7]));
			writeFileSync(join(f.source, "new.bin"), Buffer.from([0, 200, 9]));
			writeFileSync(join(f.source, "-option.txt"), "literal filename\n");
			writeFileSync(join(f.source, "ignored"), "excluded\n");
			renameSync(join(f.source, "rename.txt"), join(f.source, "renamed.txt"));
			rmSync(join(f.source, "delete.txt"));
			expect((await persist(f.capture)).status).toBe("persisted");
			const restored = await restore(f.restore);
			expect(restored.status, restored.error).toBe("restored");
			expect(run(f.target, "git rev-parse HEAD").trim()).toBe(head);
			expect(run(f.target, "git rev-parse HEAD^").trim()).toBe(first);
			for (const path of [
				"file.txt",
				"new ' file.txt",
				"-option.txt",
				"binary.dat",
				"new.bin",
				"renamed.txt",
			])
				expect(readFileSync(join(f.target, path))).toEqual(
					readFileSync(join(f.source, path)),
				);
			for (const path of ["delete.txt", "rename.txt", "ignored"])
				expect(existsSync(join(f.target, path))).toBe(false);
			writeFileSync(join(f.target, "file.txt"), "later edit\n");
			expect((await restore(f.restore)).status).toBe("already_restored");
			expect(readFileSync(join(f.target, "file.txt"), "utf8")).toBe(
				"later edit\n",
			);
		}));
	it("restores a rebased checkout even when its publication alias is absent", async () =>
		usingFixture(async (f) => {
			run(f.source, "git checkout -qb work");
			const beforeRebase = commit(f.source, "local work\n");
			run(f.source, `git checkout --detach ${f.preparedStartSha}`);
			writeFileSync(join(f.source, "upstream.txt"), "new upstream\n");
			run(
				f.source,
				"git add upstream.txt; git commit -qm upstream; git rebase HEAD work",
			);
			const rebased = run(f.source, "git rev-parse HEAD").trim();
			expect(rebased).not.toBe(beforeRebase);
			writeFileSync(join(f.source, "file.txt"), "dirty work after rebase\n");
			expect((await persist(f.capture)).status).toBe("persisted");

			const restoreInput = {
				...f.restore,
				canonicalCommit: async (sha: string) =>
					sha === rebased ? "e".repeat(40) : sha,
			};
			const restored = await restore(restoreInput);
			expect(restored.status, restored.error).toBe("restored");
			expect(run(f.target, "git rev-parse HEAD").trim()).toBe(rebased);
			expect(readFileSync(join(f.target, "file.txt"), "utf8")).toBe(
				"dirty work after rebase\n",
			);
			expect((await restore(restoreInput)).status).toBe("already_restored");
		}));
	it("reads existing version-one patch-only artifacts through the same parser", async () =>
		usingFixture(async (f) => {
			const patchKey = await savePatch(f, "old persisted patch\n");
			const manifest = f.manifest();
			delete manifest.provenance;
			delete manifest.preparedStartSha;
			const oldSha = "e".repeat(40);
			manifest.baseCommit = oldSha;
			const patch = Buffer.from(
				f.store.objects.get(patchKey)!.text,
				"base64",
			).toString("utf8");
			const hash = createHash("sha256").update(patch).digest("hex");
			manifest.patchKey = `task/patches/${hash}.patch`;
			delete manifest.patchEncoding;
			await f.store.storage.put(manifest.patchKey, patch);
			await f.store.storage.put(
				f.capture.manifestKey,
				JSON.stringify(manifest),
			);
			expect(
				(
					await restore({
						...f.restore,
						canonicalCommit: async (sha) =>
							sha === oldSha ? f.preparedStartSha : sha,
					})
				).status,
			).toBe("restored");
			expect(readFileSync(join(f.target, "file.txt"), "utf8")).toBe(
				"old persisted patch\n",
			);
		}));
	it("restores a clean checkpoint without dropping the earlier patch", async () =>
		usingFixture(async (f) => {
			const patchKey = await savePatch(f);
			writeFileSync(join(f.source, "file.txt"), "original\n");
			expect((await persist(f.capture)).status).toBe("clean");
			expect(f.store.objects.has(patchKey)).toBe(true);
			expect((await restore(f.restore)).status).toBe("clean");
			expect(f.consumer.native.exec).not.toHaveBeenCalled();
			const withLockedCheckpoint: WithLockedCheckpoint = async () => {
				throw new Error("replacement generation unavailable");
			};
			expect(
				await restore({ ...f.restore, withLockedCheckpoint }),
			).toMatchObject({
				status: "failed",
				error: "replacement generation unavailable",
			});
		}));
	it.each(["first publication", "clean replacement"])(
		"stale %s cannot replace a winner",
		async (scenario) =>
			usingFixture(async (f) => {
				if (scenario === "clean replacement") {
					expect((await persist(f.capture)).status).toBe("clean");
				} else {
					writeFileSync(join(f.source, "file.txt"), "stale\n");
				}
				const withLockedCheckpoint: WithLockedCheckpoint = async (
					operation,
				) => {
					const value = await f.producer.withLockedCheckpoint(operation);
					writeFileSync(join(f.source, "file.txt"), "winner\n");
					expect((await persist(f.capture)).status).toBe("persisted");
					return value;
				};
				expect(
					await persist({ ...f.capture, withLockedCheckpoint }),
				).toMatchObject({
					status: "failed",
					error: expect.stringContaining("conflict"),
				});
				expect((await restore(f.restore)).status).toBe("restored");
				expect(readFileSync(join(f.target, "file.txt"), "utf8")).toBe(
					"winner\n",
				);
			}),
	);
	it("retains last good checkpoint on upload or generation validation failure", async () =>
		usingFixture(async (f) => {
			await savePatch(f, "last good\n");
			const previous = f.store.objects.get(f.capture.manifestKey)?.text;
			writeFileSync(join(f.source, "file.txt"), "new\n");
			f.store.storage.put.mockRejectedValueOnce(new Error("R2 upload failed"));
			expect((await persist(f.capture)).status).toBe("failed");
			expect(f.store.objects.get(f.capture.manifestKey)?.text).toBe(previous);
			const withLockedCheckpoint: WithLockedCheckpoint = async (operation) => {
				await f.producer.withLockedCheckpoint(operation);
				throw new Error("original generation changed");
			};
			const calls = f.store.storage.put.mock.calls.length;
			expect(
				await persist({ ...f.capture, withLockedCheckpoint }),
			).toMatchObject({
				status: "failed",
				error: "original generation changed",
			});
			expect(f.store.storage.put.mock.calls.length).toBe(calls);
		}));
	it.each(["patch", "bundle", "missing bundle", "wrong task"])(
		"rejects an invalid checkpoint (%s) before staging files",
		async (kind) =>
			usingFixture(async (f) => {
				commit(f.source, "unpublished\n");
				await savePatch(f);
				const manifest = f.manifest();
				if (kind === "wrong task") {
					manifest.provenance.taskId = "other-task";
					await f.store.storage.put(
						f.capture.manifestKey,
						JSON.stringify(manifest),
					);
				} else if (kind === "missing bundle") {
					f.store.objects.delete(manifest.bundle.key);
				} else {
					const key =
						kind === "patch" ? manifest.patchKey : manifest.bundle.key;
					const { text } = f.store.objects.get(key)!;
					// Change the content without tripping the size guard first.
					await f.store.storage.put(
						key,
						`${text[0] === "A" ? "B" : "A"}${text.slice(1)}`,
					);
				}
				expect((await restore(f.restore)).status).toBe("failed");
				expect(f.consumer.native.writeFile).not.toHaveBeenCalled();
				expect(f.consumer.native.exec).not.toHaveBeenCalled();
			}),
	);
	it.each(["patch", "bundle"])(
		"rejects an oversized %s before reading its body",
		async (kind) =>
			usingFixture(async (f) => {
				commit(f.source, "unpublished\n");
				await savePatch(f);
				const manifest = f.manifest();
				const key = kind === "patch" ? manifest.patchKey : manifest.bundle.key;
				const object = (await f.store.storage.get(key))!;
				const text = vi.fn(object.text);
				expect(
					await restore({
						...f.restore,
						storage: {
							...f.store.storage,
							get: async (requestedKey) =>
								requestedKey === key
									? { ...object, size: object.size + 1, text }
									: f.store.storage.get(requestedKey),
						},
					}),
				).toMatchObject({
					status: "failed",
					error: `recovery ${kind} integrity check failed`,
				});
				expect(text).not.toHaveBeenCalled();
			}),
	);
	it("refuses dirty work and incompatible newer preparation without changing checkout", async () =>
		usingFixture(async (f) => {
			commit(f.source, "saved\n");
			await persist(f.capture);
			writeFileSync(join(f.target, "file.txt"), "user work\n");
			expect(await restore(f.restore)).toMatchObject({
				status: "failed",
				error: expect.stringContaining("dirty work"),
			});
			expect(readFileSync(join(f.target, "file.txt"), "utf8")).toBe(
				"user work\n",
			);
			run(
				f.target,
				"git config user.name Checkpoint; git config user.email checkpoint@example.test; git add file.txt; git commit -qm different",
			);
			const newer = run(f.target, "git rev-parse HEAD").trim();
			expect(
				await restore({ ...f.restore, preparedStartSha: newer }),
			).toMatchObject({
				status: "failed",
				error: expect.stringContaining("incompatible"),
			});
			expect(run(f.target, "git rev-parse HEAD").trim()).toBe(newer);
		}));
	it("fails on unavailable bundle prerequisites without fetching network history", async () =>
		usingFixture(async (f) => {
			commit(f.source, "saved\n");
			await persist(f.capture);
			rmSync(f.target, { recursive: true, force: true });
			run(f.directory, "git init -q target");
			writeFileSync(join(f.target, "unrelated"), "different\n");
			run(
				f.target,
				"git add .; git -c user.name=Checkpoint -c user.email=checkpoint@example.test commit -qm unrelated",
			);
			const head = run(f.target, "git rev-parse HEAD").trim();
			expect(
				(await restore({ ...f.restore, preparedStartSha: head })).status,
			).toBe("failed");
			expect(run(f.target, "git rev-parse HEAD").trim()).toBe(head);
			expect(readFileSync(join(f.target, "unrelated"), "utf8")).toBe(
				"different\n",
			);
		}));
	it("bounds capture output and preserves prior checkpoint", async () =>
		usingFixture(async (f) => {
			await savePatch(f);
			const previous = f.store.objects.get(f.capture.manifestKey)?.text;
			writeFileSync(
				join(f.source, "huge.txt"),
				"x".repeat(8 * 1024 * 1024 + 1),
			);
			expect(await persist(f.capture)).toMatchObject({
				status: "failed",
				error: expect.stringContaining("exceeds"),
			});
			expect(f.store.objects.get(f.capture.manifestKey)?.text).toBe(previous);
		}));
	it("distinguishes unavailable, missing and invalid metadata", async () =>
		usingFixture(async (f) => {
			expect((await persist({ ...f.capture, storage: null })).status).toBe(
				"unavailable",
			);
			expect((await restore(f.restore)).status).toBe("missing");
			await f.store.storage.put(f.capture.manifestKey, "broken");
			expect((await restore(f.restore)).status).toBe("failed");
			expect((await persist(f.capture)).status).toBe("failed");
			expect(f.producer.native.exec).not.toHaveBeenCalled();
		}));
	it("preserves a checkpoint when a hash-addressed payload already exists with corrupt bytes", async () =>
		usingFixture(async (f) => {
			const patchKey = await savePatch(f);
			const previous = f.store.objects.get(f.capture.manifestKey)?.text;
			await f.store.storage.put(patchKey, "corrupt");
			expect(await persist(f.capture)).toMatchObject({
				status: "failed",
				error: expect.stringContaining("immutable"),
			});
			expect(f.store.objects.get(f.capture.manifestKey)?.text).toBe(previous);
		}));
	it("restores a clean unpublished commit captured from a shallow checkout", async () =>
		usingFixture(async (f) => {
			rmSync(f.target, { recursive: true, force: true });
			run(f.directory, `git clone --quiet --depth=1 file://${f.source} target`);
			expect(
				run(f.target, "git rev-parse --is-shallow-repository").trim(),
			).toBe("true");
			run(
				f.target,
				"git config user.name Checkpoint; git config user.email checkpoint@example.test",
			);
			const head = commit(f.target, "shallow local commit\n");
			const captured = await persist({
				...f.capture,
				withLockedCheckpoint: f.consumer.withLockedCheckpoint,
			});
			expect(captured.status, captured.error).toBe("persisted");
			expect(
				await restore({
					...f.restore,
					withLockedCheckpoint: f.producer.withLockedCheckpoint,
				}),
			).toMatchObject({ status: "restored" });
			expect(run(f.source, "git rev-parse HEAD").trim()).toBe(head);
			expect(run(f.source, "git status --porcelain")).toBe("");
		}));
	/** A one-commit checkout, prepared the way a reopened computer prepares it. */
	function reopen(f: ReturnType<typeof fixture>, resumeSha: string) {
		rmSync(f.target, { recursive: true, force: true });
		run(f.directory, `git clone --quiet --depth=1 file://${f.source} target`);
		run(
			f.target,
			"git config user.name Checkpoint; git config user.email checkpoint@example.test",
		);
		return prepare(f, resumeSha);
	}
	function prepare(f: ReturnType<typeof fixture>, resumeSha: string) {
		return JSON.parse(
			run(
				f.directory,
				repoTransactionCommand({
					mode: "preflight",
					workdir: f.target,
					branch: run(f.source, "git branch --show-current").trim(),
					turnKey: `attempt-${crypto.randomUUID()}`,
					at: new Date().toISOString(),
					resumeSha,
				}),
			),
		) as { outcome: string; startSha: string; resumeError?: string };
	}
	/** Saves a commit from a computer, then moves the branch on without it. */
	async function saveThenAdvance(f: ReturnType<typeof fixture>) {
		reopen(f, f.preparedStartSha);
		const saved = commit(f.target, "saved commit\n");
		const captured = await persist({
			...f.capture,
			withLockedCheckpoint: f.consumer.withLockedCheckpoint,
		});
		expect(captured.status, captured.error).toBe("persisted");
		return { saved, main: commit(f.source, "main moved on\n") };
	}
	it("reopens a saved commit in a one-commit checkout after main moved on", async () =>
		usingFixture(async (f) => {
			const { saved } = await saveThenAdvance(f);
			const prepared = reopen(f, f.preparedStartSha);
			expect(prepared).toMatchObject({
				outcome: "clean",
				startSha: f.preparedStartSha,
			});
			const restored = await restore(f.restore);
			expect(restored.status, restored.error).toBe("restored");
			expect(run(f.target, "git rev-parse HEAD").trim()).toBe(saved);
			// The next attempt can get the same disk back.
			prepare(f, f.preparedStartSha);
			expect((await restore(f.restore)).status).toBe("restored");
			expect(run(f.target, "git rev-parse HEAD").trim()).toBe(saved);
			commit(f.target, "continued work\n");
			const next = await persist({
				...f.capture,
				withLockedCheckpoint: f.consumer.withLockedCheckpoint,
			});
			expect(next.status, next.error).toBe("persisted");
		}));
	it("keeps the saved commit reachable when its start cannot be fetched", async () =>
		usingFixture(async (f) => {
			const { saved } = await saveThenAdvance(f);
			const manifest = f.store.objects.get(f.capture.manifestKey)?.text;
			const checkout = join(f.directory, "has-start");
			run(f.directory, `git clone --quiet ${f.source} has-start`);
			// The remote was rewritten and no longer has the start commit.
			rmSync(f.source, { recursive: true, force: true });
			run(
				f.directory,
				"git init -q source && cd source && git -c user.name=Checkpoint -c user.email=checkpoint@example.test commit -q --allow-empty -m rewritten",
			);
			const prepared = reopen(f, f.preparedStartSha);
			expect(prepared.outcome).toBe("clean");
			expect(prepared.resumeError).toContain(f.preparedStartSha);
			const failed = await restore({
				...f.restore,
				preparedStartSha: prepared.startSha,
			});
			expect(failed).toMatchObject({
				status: "failed",
				missingStartSha: f.preparedStartSha,
				baseCommit: saved,
				bundleKey: expect.any(String),
			});

			const close = () =>
				persist({
					...f.capture,
					preparedStartSha: prepared.startSha,
					withLockedCheckpoint: f.consumer.withLockedCheckpoint,
				});
			expect((await close()).status).toBe("clean");
			writeFileSync(join(f.target, "new.txt"), "unrelated work\n");
			expect(await close()).toMatchObject({
				status: "failed",
				error: expect.stringContaining(saved),
			});
			expect(f.store.objects.get(f.capture.manifestKey)?.text).toBe(manifest);

			const context = {
				env: { TEDI_STORAGE: f.store.storage },
				get: (key: string) =>
					key === "tediConfig"
						? { id: "tedi-1", organizationId: "org-1" }
						: { workItemId: "work-1" },
			} as unknown as Parameters<typeof saveUnrestoredCommit>[0];
			const message = await saveUnrestoredCommit(
				context,
				failed,
				prepared.resumeError,
			);
			expect(message).toContain(
				`starts from commit ${f.preparedStartSha}, and that commit could not be fetched`,
			);
			expect(message).toContain(
				`${saved} is not lost: it is on Work Item work-1`,
			);
			expect(message).toContain(prepared.resumeError);
			const [[, comment]] = comments.addWorkItemCommentIfAbsent.mock.calls as [
				[unknown, { workItemId: string; body: string }],
			];
			expect(comment.workItemId).toBe("work-1");
			run(
				checkout,
				`git config user.name Runner; git config user.email runner@example.test; git reset -q --hard ${f.preparedStartSha}\n${/```sh\n([\s\S]*)```/.exec(comment.body)![1]}`,
			);
			rmSync(`/tmp/tedix-saved-commit-${saved}.base64`, { force: true });
			rmSync(`/tmp/tedix-saved-commit-${saved}.bundle`, { force: true });
			expect(run(checkout, "git rev-parse FETCH_HEAD").trim()).toBe(saved);
			expect(readFileSync(join(checkout, "file.txt"), "utf8")).toBe(
				"saved commit\n",
			);
		}));
	it("bounds unresponsive scratch staging before any protected restore", async () =>
		usingFixture(async (f) => {
			await savePatch(f);
			vi.useFakeTimers();
			try {
				let writeStarted = false;
				const withLockedCheckpoint: WithLockedCheckpoint = (operation) =>
					f.consumer.withLockedCheckpoint((native) =>
						operation({
							...native,
							writeFile: () => {
								writeStarted = true;
								return new Promise<never>(() => {});
							},
						}),
					);
				const promise = restore({ ...f.restore, withLockedCheckpoint });
				await vi.waitFor(() => expect(writeStarted).toBe(true));
				await vi.advanceTimersByTimeAsync(60_001);
				expect(await promise).toMatchObject({
					status: "failed",
					error: expect.stringContaining("checkpoint write observation"),
				});
				expect(run(f.target, "git status --porcelain")).toBe("");
			} finally {
				vi.useRealTimers();
			}
		}));

	it("refuses ignored-file collisions before changing HEAD or user bytes", async () =>
		usingFixture(async (f) => {
			commit(f.source, "saved commit\n");
			writeFileSync(join(f.source, "ignored"), "captured file\n");
			run(f.source, "git add -f ignored");
			expect((await persist(f.capture)).status).toBe("persisted");
			writeFileSync(join(f.target, "ignored"), "user ignored bytes\n");
			expect((await restore(f.restore)).status).toBe("failed");
			expect(run(f.target, "git rev-parse HEAD").trim()).toBe(
				f.preparedStartSha,
			);
			expect(readFileSync(join(f.target, "ignored"), "utf8")).toBe(
				"user ignored bytes\n",
			);
		}));

	it("reports cleanup failure without pretending an applied restore rolled back", async () =>
		usingFixture(async (f) => {
			await savePatch(f);
			const withLockedCheckpoint: WithLockedCheckpoint = (operation) =>
				f.consumer.withLockedCheckpoint((native) =>
					operation({
						...native,
						// Surface an rm failure after removing the real scratch files.
						exec: (command, options) =>
							native.exec(
								`rm() { command rm "$@"; return 1; }; export -f rm; ${command}`,
								options,
							),
					}),
				);
			expect(
				await restore({ ...f.restore, withLockedCheckpoint }),
			).toMatchObject({
				status: "failed",
				error: expect.stringContaining("recovery cleanup failed"),
			});
			expect(readFileSync(join(f.target, "file.txt"), "utf8")).toBe("saved\n");
			expect((await restore(f.restore)).status).toBe("already_restored");
		}));

	it("preserves the native capture identity when observation is unknown", async () =>
		usingFixture(async (f) => {
			const { WorkstationDispatchUnknownError } =
				await import("./computer-body");
			const withLockedCheckpoint: WithLockedCheckpoint = (operation) =>
				operation({
					exec: async () => {
						throw new WorkstationDispatchUnknownError("capture-original");
					},
					writeFile: async () => {},
				});
			expect(
				await persist({ ...f.capture, withLockedCheckpoint }),
			).toMatchObject({
				status: "failed",
				executionId: "capture-original",
				observation: "unknown",
			});
			expect(f.store.objects.size).toBe(0);
		}));
});
