import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	PortableTediGitReadAccessOutputSchema,
	PortableTediImportBeginOutputSchema,
	PortableTediManifestSchema,
	PortableTediSnapshotSectionSchema,
	PortableTediSnapshotPageOutputSchema,
	type PortableTediManifest,
} from "@tedix/api-contract/schemas/portable-tedi";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	parsePortableTediImportSnapshot,
	verifyPortableTediSnapshotFiles,
} from "@tedix/api-contract/utils/portable-tedi";
import { platformDomainForEnvironment } from "@tedix/tenant-directory";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import type { TedixHomeClient } from "./home-client";

const PORTABLE_DIR = ".tedix-portable";
const PORTABLE_EXPORT_EMAIL = `portable-export@${platformDomainForEnvironment("production")}`;
const CREDENTIAL_PATTERN =
	/-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----|\b(?:sk_|ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9_-]{24,}\b|\bBearer\s+[A-Za-z0-9._~+/-]{24,}\b|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:password|client_secret|api_key|access_token)\s*[:=]\s*[^\s]{8,}/i;

type Section = (typeof PortableTediSnapshotSectionSchema.options)[number];
type GitAccess = ReturnType<typeof PortableTediGitReadAccessOutputSchema.parse>;
type ImportAccess = ReturnType<
	typeof PortableTediImportBeginOutputSchema.parse
>;

function portableGatewayValue(raw: unknown): unknown {
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) {
		throw new Error(truncationErrorMessage(normalized));
	}
	const value = normalized.value;
	if (isRecord(value) && value.ok === false) {
		const detail = value.error;
		const message =
			typeof detail === "string"
				? detail
				: isRecord(detail) && typeof detail.message === "string"
					? detail.message
					: "Portable tedi gateway call failed";
		throw new Error(message);
	}
	return value;
}

const PORTABLE_REQUEST_TIMEOUT_MS = 120_000;

/** Bound one signed HTTP request, including its body, so a stalled server fails plainly. */
async function withRequestTimeout<T>(
	label: string,
	timeoutMs: number,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	try {
		return await run(AbortSignal.timeout(timeoutMs));
	} catch (error) {
		if (error instanceof Error && error.name === "TimeoutError") {
			throw new Error(
				`${label} timed out after ${Math.ceil(timeoutMs / 1000)}s; retry when Tedix responds`,
			);
		}
		throw error;
	}
}

export interface PortableTediSource {
	gitAccess(tediId: string): Promise<GitAccess>;
	readPage(input: {
		access: GitAccess;
		tediId: string;
		section: Section;
		afterId?: string;
	}): Promise<{ text: string; nextAfterId: string | null; rowCount: number }>;
}

export interface PortableTediDestination {
	begin(
		manifest: PortableTediManifest,
		destinationSlug: string,
	): Promise<ImportAccess>;
	upload(input: {
		access: ImportAccess;
		section: Section | "skillLinks";
		rows: unknown[];
	}): Promise<void>;
	verify(input: {
		tediId: string;
		manifest: PortableTediManifest;
	}): Promise<void>;
}

export function gatewayPortableTediDestination(
	client: TedixHomeClient,
	{ requestTimeoutMs = PORTABLE_REQUEST_TIMEOUT_MS } = {},
): PortableTediDestination {
	const readback = gatewayPortableTediSource(client, { requestTimeoutMs });
	return {
		async begin(manifest, destinationSlug) {
			const value = portableGatewayValue(
				await client.runCode(
					`async () => await tedis.begin_portable_tedi_import(${JSON.stringify({ manifest, destinationSlug })})`,
				),
			);
			if (!isRecord(value))
				throw new Error("Invalid portable import access result");
			const payload = { ...value };
			delete payload.completionEvidence;
			return PortableTediImportBeginOutputSchema.parse(payload);
		},
		async upload({ access, section, rows }) {
			const base = new URL(access.snapshot.url);
			if (
				base.pathname !== `/portable/tedis/${access.tediId}/import` ||
				base.username ||
				base.password ||
				base.search ||
				base.hash
			) {
				throw new Error("Portable import URL does not match the destination");
			}
			const url = new URL(`${base.pathname}/${section}`, base.origin);
			const receipt = await withRequestTimeout(
				`Portable import ${section}`,
				requestTimeoutMs,
				async (signal) => {
					const response = await fetch(url, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${access.snapshot.token}`,
							"X-Tedix-Portable-Manifest": access.manifestSha256,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({ section, rows }),
						redirect: "error",
						signal,
					});
					if (!response.ok) {
						throw new Error(
							`Portable import ${section} HTTP ${response.status}`,
						);
					}
					return (await response.json()) as unknown;
				},
			);
			if (!isRecord(receipt) || receipt.acceptedRows !== rows.length) {
				throw new Error(`Portable import ${section} receipt mismatch`);
			}
		},
		async verify({ tediId, manifest }) {
			const access = await readback.gitAccess(tediId);
			if (
				access.identity.name !== manifest.identity.name ||
				access.identity.avatar !== manifest.identity.avatar ||
				JSON.stringify(access.identity.installedSkills) !==
					JSON.stringify(manifest.identity.installedSkills) ||
				access.identity.installedPlugins.length !== 0 ||
				access.bindings.apps.length !== 0
			) {
				throw new Error("Portable destination identity or grants mismatch");
			}
			for (const { section } of SECTIONS) {
				let afterId: string | undefined;
				let observed = 0;
				for (let pageIndex = 0; pageIndex < 10_000; pageIndex++) {
					const page = await readback.readPage({
						access,
						tediId,
						section,
						afterId,
					});
					observed += page.rowCount;
					if (!page.nextAfterId) break;
					if (page.nextAfterId === afterId || pageIndex === 9_999) {
						throw new Error(
							`Portable destination ${section} cursor did not advance`,
						);
					}
					afterId = page.nextAfterId;
				}
				if (observed !== manifest.files[section].count) {
					throw new Error(`Portable destination ${section} count mismatch`);
				}
			}
		},
	};
}

/** Code Mode authorizes the transfer; bounded bulk pages use its signed URL. */
export function gatewayPortableTediSource(
	client: TedixHomeClient,
	{ requestTimeoutMs = PORTABLE_REQUEST_TIMEOUT_MS } = {},
): PortableTediSource {
	async function runGatewayCode(code: string): Promise<unknown> {
		for (let attempt = 0; attempt < 4; attempt++) {
			try {
				return await client.runCode(code);
			} catch (error) {
				const message = String(error);
				if (
					attempt === 3 ||
					!/Rate limit exceeded|Too many requests/i.test(message)
				) {
					throw error;
				}
				const retryAfter = /"retryAfter":(\d+)/.exec(message);
				const seconds = retryAfter ? Number(retryAfter[1]) : 60;
				await Bun.sleep(Math.min(120, Math.max(1, seconds)) * 1000);
			}
		}
		throw new Error("Portable snapshot gateway retry exhausted");
	}
	return {
		async gitAccess(tediId) {
			const value = portableGatewayValue(
				await runGatewayCode(
					`async () => await tedis.issue_portable_git_read_access({tediId:${JSON.stringify(tediId)}})`,
				),
			);
			if (!isRecord(value))
				throw new Error("Invalid portable Git access result");
			// Code Mode attaches its receipt to tool results; it is not bundle data.
			const payload = { ...value };
			delete payload.completionEvidence;
			return PortableTediGitReadAccessOutputSchema.parse(payload);
		},
		async readPage({ access, tediId, section, afterId }) {
			const base = new URL(access.snapshot.url);
			if (
				base.pathname !== `/portable/tedis/${tediId}/snapshot` ||
				base.username ||
				base.password ||
				base.search ||
				base.hash
			) {
				throw new Error("Portable snapshot URL does not match the tedi");
			}
			const url = new URL(`${base.pathname}/${section}`, base.origin);
			url.searchParams.set("limit", "500");
			if (afterId) url.searchParams.set("afterId", afterId);
			const page = PortableTediSnapshotPageOutputSchema.parse(
				await withRequestTimeout(
					`Portable snapshot ${section}`,
					requestTimeoutMs,
					async (signal) => {
						const response = await fetch(url, {
							headers: { Authorization: `Bearer ${access.snapshot.token}` },
							redirect: "error",
							signal,
						});
						if (!response.ok) {
							throw new Error(
								`Portable snapshot ${section} HTTP ${response.status}`,
							);
						}
						return response.json();
					},
				),
			);
			if (page.section !== section) {
				throw new Error(`Portable snapshot ${section} response mismatch`);
			}
			return {
				text: page.rows.map((row) => JSON.stringify(row)).join("\n"),
				nextAfterId: page.nextAfterId,
				rowCount: page.rows.length,
			};
		},
	};
}
const SECTIONS: ReadonlyArray<{ section: Section; path: string }> = [
	{ section: "memoryDomains", path: "snapshot/memory-domains.ndjson" },
	{ section: "memoryFacts", path: "snapshot/memory-facts.ndjson" },
	{ section: "memoryEdges", path: "snapshot/memory-edges.ndjson" },
	{ section: "skills", path: "snapshot/skills.ndjson" },
	{ section: "rationale", path: "snapshot/rationale.ndjson" },
];

const LOCAL_GIT_TIMEOUT_MS = 30_000;
const REMOTE_GIT_LOOKUP_TIMEOUT_MS = 60_000;
const REMOTE_GIT_TRANSFER_TIMEOUT_MS = 600_000;

export async function runGit(
	args: string[],
	options: {
		env?: Record<string, string | undefined>;
		token?: string;
		stdin?: Blob;
		timeoutMs?: number;
		allowEmptyRefs?: boolean;
	} = {},
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? LOCAL_GIT_TIMEOUT_MS;
	let commandIndex = 0;
	while (args[commandIndex] === "-C" || args[commandIndex] === "-c") {
		commandIndex += 2;
	}
	const command = args[commandIndex];
	const child = Bun.spawn(["git", ...args], {
		detached: true,
		env: options.env ?? process.env,
		stdin: options.stdin,
		stdout: "pipe",
		stderr: "pipe",
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(new Error(`Git ${command} timed out after ${timeoutMs}ms`));
				// Git transport helpers can keep the output pipes open.
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			}, timeoutMs);
		});
		const [stdout, stderr, exit] = await Promise.race([
			Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]),
			deadline,
		]);
		if (exit !== 0 && !(options.allowEmptyRefs && exit === 1)) {
			const safeError = options.token
				? stderr.replaceAll(options.token, "[redacted]")
				: stderr;
			throw new Error(`Git ${command} failed: ${safeError.slice(0, 1200)}`);
		}
		return stdout.trim();
	} finally {
		clearTimeout(timer);
	}
}

function gitBearerEnv(token: string): Record<string, string | undefined> {
	return {
		...process.env,
		// Command-local config keeps the token out of argv, URLs, and .git/config.
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "http.extraHeader",
		GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
		GIT_TERMINAL_PROMPT: "0",
	};
}

async function snapshotSection(
	source: PortableTediSource,
	access: GitAccess,
	tediId: string,
	section: Section,
	retainBytes: boolean,
): Promise<{ bytes?: Uint8Array; sha256: string; count: number }> {
	const pages: string[] = [];
	let count = 0;
	let afterId: string | undefined;
	const result = (text: string) => {
		if (retainBytes) {
			const bytes = new TextEncoder().encode(text ? `${text}\n` : "");
			return {
				bytes,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				count,
			};
		}
		const hash = createHash("sha256").update(text);
		if (text) hash.update("\n");
		return { sha256: hash.digest("hex"), count };
	};
	for (let pageNumber = 0; pageNumber < 10_000; pageNumber++) {
		const page = await source.readPage({ access, tediId, section, afterId });
		if (page.rowCount === 0) {
			if (page.nextAfterId || page.text) {
				throw new Error(`Invalid empty portable ${section} page`);
			}
			return result(pages.join("\n"));
		}
		if (!page.text || page.rowCount > 500) {
			throw new Error(`Invalid portable ${section} page`);
		}
		pages.push(page.text);
		count += page.rowCount;
		if (!page.nextAfterId) {
			return result(pages.join("\n"));
		}
		if (page.nextAfterId === afterId) {
			throw new Error(`Portable ${section} cursor did not advance`);
		}
		afterId = page.nextAfterId;
	}
	throw new Error(`Portable ${section} snapshot exceeded the page limit`);
}

async function snapshotAll(
	source: PortableTediSource,
	access: GitAccess,
	tediId: string,
	retainFiles: boolean,
) {
	const files: Record<string, Uint8Array> = {};
	const entries: Record<
		string,
		{ path: string; sha256: string; count: number }
	> = {};
	for (const { section, path } of SECTIONS) {
		const { bytes, sha256, count } = await snapshotSection(
			source,
			access,
			tediId,
			section,
			retainFiles,
		);
		if (bytes) files[path] = bytes;
		entries[section] = {
			path,
			sha256,
			count,
		};
	}
	return { files, entries };
}

/** A second complete read catches mutation during pagination; retry at the operator level. */
async function stableSnapshot(
	source: PortableTediSource,
	access: GitAccess,
	tediId: string,
) {
	const first = await snapshotAll(source, access, tediId, true);
	const second = await snapshotAll(source, access, tediId, false);
	for (const { section } of SECTIONS) {
		if (first.entries[section]?.sha256 !== second.entries[section]?.sha256) {
			throw new Error(`Portable ${section} changed during export; retry`);
		}
	}
	return first;
}

/** Scan all objects in one batched Git read, including historical commits and tags. */
async function rejectCredentialHistory(repoDir: string): Promise<void> {
	const child = Bun.spawn(
		["git", "-C", repoDir, "cat-file", "--batch", "--batch-all-objects"],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const errorText = new Response(child.stderr).text();
	const reader = child.stdout.getReader();
	let pending = new Uint8Array(0);
	const pull = async (): Promise<boolean> => {
		const { done, value } = await reader.read();
		if (done || !value) return false;
		const next = new Uint8Array(pending.length + value.length);
		next.set(pending);
		next.set(value, pending.length);
		pending = next;
		return true;
	};
	const truncated = async (detail: string) =>
		new Error(
			`Git cat-file ended inside ${detail}: ${(await errorText).slice(0, 300)}`,
		);
	const header = async (): Promise<string | null> => {
		for (;;) {
			const newline = pending.indexOf(0x0a);
			if (newline >= 0) {
				const line = new TextDecoder().decode(pending.subarray(0, newline));
				pending = pending.subarray(newline + 1);
				return line;
			}
			if (!(await pull())) {
				if (pending.length) throw await truncated("an object header");
				return null;
			}
		}
	};
	const payload = async (size: number, oid: string, type: string) => {
		const decoder = new TextDecoder();
		let tail = "";
		for (let remaining = size; remaining > 0;) {
			while (!pending.length && (await pull()));
			if (!pending.length) throw await truncated(`${type} ${oid}`);
			const chunk = pending.subarray(0, Math.min(remaining, pending.length));
			pending = pending.subarray(chunk.length);
			remaining -= chunk.length;
			const text = tail + decoder.decode(chunk, { stream: true });
			if (CREDENTIAL_PATTERN.test(text)) {
				throw new Error(
					`Artifacts Git contains credential-shaped content in ${type} ${oid}`,
				);
			}
			tail = text.slice(-256);
		}
		if (CREDENTIAL_PATTERN.test(tail + decoder.decode())) {
			throw new Error(
				`Artifacts Git contains credential-shaped content in ${type} ${oid}`,
			);
		}
		while (!pending.length && (await pull()));
		if (!pending.length) throw await truncated(`${type} ${oid}`);
		pending = pending.subarray(1);
	};
	try {
		for (;;) {
			const line = await header();
			if (line === null) break;
			const [oid, type, sizeText] = line.split(" ");
			const size = Number(sizeText);
			if (!oid || !type || !Number.isInteger(size) || size < 0) {
				throw new Error(
					`Git cat-file returned invalid metadata: ${line.slice(0, 200)}`,
				);
			}
			await payload(size, oid, type);
		}
		if ((await child.exited) !== 0) {
			throw new Error(
				`Git cat-file failed: ${(await errorText).slice(0, 300)}`,
			);
		}
	} finally {
		child.kill();
		reader.releaseLock();
	}
}

export async function exportPortableTedi(options: {
	tediId: string;
	outputPath: string;
	source: PortableTediSource;
}): Promise<{
	bundlePath: string;
	sourceHead: string | null;
	snapshotRows: number;
}> {
	const outputPath = resolve(options.outputPath);
	const access = await options.source.gitAccess(options.tediId);
	const scratch = await mkdtemp(join(tmpdir(), "tedix-portable-"));
	const repoDir = join(scratch, "repo");
	const verificationDir = join(scratch, "verification");
	const bundlePath = `${outputPath}.pending-${randomUUID()}`;
	try {
		let sourceHead: string | null = null;
		if (access.repoFound) {
			await runGit(["clone", "--no-single-branch", access.remote, repoDir], {
				token: access.token,
				env: gitBearerEnv(access.token),
				timeoutMs: REMOTE_GIT_TRANSFER_TIMEOUT_MS,
			});
			// A newly created Artifacts repo can have no commits yet.
			const refs = await runGit(["-C", repoDir, "show-ref"], {
				allowEmptyRefs: true,
			});
			if (refs) {
				sourceHead = await runGit([
					"-C",
					repoDir,
					"rev-parse",
					"refs/remotes/origin/main",
				]);
				await runGit(["-C", repoDir, "checkout", "--detach", sourceHead]);
			}
			await rejectCredentialHistory(repoDir);
		} else {
			await mkdir(repoDir);
			await runGit(["-C", repoDir, "init", "-b", "main"]);
		}
		const snapshot = await stableSnapshot(
			options.source,
			access,
			options.tediId,
		);
		const manifest: PortableTediManifest = PortableTediManifestSchema.parse({
			format: "tedix-tedi-git-bundle",
			version: 1,
			exportedAt: new Date().toISOString(),
			sourceTediId: options.tediId,
			identity: access.identity,
			bindings: access.bindings,
			artifacts: { defaultBranch: "main", head: sourceHead },
			files: snapshot.entries,
		});
		await verifyPortableTediSnapshotFiles(manifest, snapshot.files);
		const payloadDir = join(repoDir, PORTABLE_DIR);
		try {
			await lstat(payloadDir);
			throw new Error(
				"Artifacts Git already contains a portable export directory",
			);
		} catch (error) {
			if (!(
				error instanceof Error &&
				"code" in error &&
				error.code === "ENOENT"
			)) {
				throw error;
			}
		}
		// Git's SHA-1 can take a second per pass over a large snapshot. fast-import
		// hashes it once, straight into a pack the bundle reuses; `git add` and
		// `git commit` hash a working-tree file three times and bundling once more.
		const message = "Portable tedi snapshot\n";
		const stream: Array<string | Uint8Array> = [
			`commit refs/heads/portable-export\ncommitter Tedix Portable Export <${PORTABLE_EXPORT_EMAIL}> ${Math.floor(Date.now() / 1000)} +0000\ndata ${message.length}\n${message}${sourceHead ? `from ${sourceHead}\n` : ""}`,
		];
		for (const [path, bytes] of [
			...Object.entries(snapshot.files),
			[
				"manifest.json",
				new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
			] as const,
		]) {
			stream.push(
				`M 100644 inline ${PORTABLE_DIR}/${path}\ndata ${bytes.length}\n`,
				bytes,
				"\n",
			);
		}
		await runGit(
			[
				"-C",
				repoDir,
				"-c",
				"core.compression=1",
				"-c",
				"core.bigFileThreshold=1m",
				"-c",
				"fastimport.unpackLimit=0",
				"fast-import",
				"--quiet",
			],
			{ stdin: new Blob(stream) },
		);
		await runGit(["-C", repoDir, "update-ref", "HEAD", "portable-export"]);
		await mkdir(dirname(outputPath), { recursive: true });
		await runGit([
			"-C",
			repoDir,
			"-c",
			"pack.compression=1",
			"bundle",
			"create",
			bundlePath,
			"--all",
		]);
		await runGit(["init", "-b", "main", verificationDir]);
		// Unbundling verifies and indexes the pack without the local clone protocol.
		// The payload bytes were already validated before Git stored them.
		await runGit(["-C", verificationDir, "bundle", "unbundle", bundlePath]);
		await link(bundlePath, outputPath);
		return {
			bundlePath: outputPath,
			sourceHead,
			snapshotRows: Object.values(snapshot.entries).reduce(
				(sum, entry) => sum + entry.count,
				0,
			),
		};
	} finally {
		await rm(scratch, { recursive: true, force: true });
		await rm(bundlePath, { force: true });
	}
}

async function readRegularFile(path: string): Promise<Uint8Array> {
	const info = await lstat(path);
	if (!info.isFile()) throw new Error("Portable bundle payload is not a file");
	return readFile(path);
}

/** Verify everything locally before creating a paused destination tedi. */
export async function importPortableTedi(options: {
	bundlePath: string;
	destinationSlug: string;
	destination: PortableTediDestination;
}): Promise<{
	tediId: string;
	sourceHead: string | null;
	importedRows: number;
	gitRestored: boolean;
	status: "paused";
}> {
	const scratch = await mkdtemp(join(tmpdir(), "tedix-portable-import-"));
	const repoDir = join(scratch, "repo");
	let destinationId: string | null = null;
	try {
		await runGit([
			"clone",
			"--no-single-branch",
			resolve(options.bundlePath),
			repoDir,
		]);
		await runGit([
			"-C",
			repoDir,
			"bundle",
			"verify",
			resolve(options.bundlePath),
		]);
		await rejectCredentialHistory(repoDir);
		const payloadDir = join(repoDir, PORTABLE_DIR);
		if (
			!(await lstat(payloadDir)).isDirectory() ||
			!(await lstat(join(payloadDir, "snapshot"))).isDirectory()
		) {
			throw new Error(
				"Portable bundle payload directories must be regular directories",
			);
		}
		const manifest = JSON.parse(
			new TextDecoder().decode(
				await readRegularFile(join(payloadDir, "manifest.json")),
			),
		) as unknown;
		const parsedManifest = PortableTediManifestSchema.parse(manifest);
		const files: Record<string, Uint8Array> = {};
		for (const { path } of Object.values(parsedManifest.files)) {
			files[path] = await readRegularFile(join(payloadDir, path));
		}
		const parsed = await parsePortableTediImportSnapshot(manifest, files);
		const sourceHead = parsed.manifest.artifacts.head;
		if (sourceHead) {
			await runGit([
				"-C",
				repoDir,
				"merge-base",
				"--is-ancestor",
				sourceHead,
				"HEAD",
			]);
		}
		const ordered: Array<{
			section: Section | "skillLinks";
			rows: unknown[];
		}> = [
			{ section: "memoryDomains", rows: parsed.rows.memoryDomains },
			{ section: "memoryFacts", rows: parsed.rows.memoryFacts },
			{ section: "memoryEdges", rows: parsed.rows.memoryEdges },
			{ section: "skills", rows: parsed.rows.skills },
			{ section: "rationale", rows: parsed.rows.rationale },
			{ section: "skillLinks", rows: parsed.rows.skills },
		];
		const maxRequestBytes = 32 * 1024 * 1024;
		for (const { rows } of ordered) {
			for (const row of rows) {
				if (Buffer.byteLength(JSON.stringify(row)) > maxRequestBytes - 128) {
					throw new Error("Portable snapshot row exceeds the import limit");
				}
			}
		}
		const access = await options.destination.begin(
			parsed.manifest,
			options.destinationSlug,
		);
		destinationId = access.tediId;
		const expectedDigest = createHash("sha256")
			.update(JSON.stringify(parsed.manifest))
			.digest("hex");
		if (access.manifestSha256 !== expectedDigest) {
			throw new Error("Portable import manifest digest mismatch");
		}
		for (const { section, rows } of ordered) {
			for (let start = 0; start < rows.length;) {
				let end = Math.min(start + 100, rows.length);
				while (
					end > start + 1 &&
					Buffer.byteLength(
						JSON.stringify({ section, rows: rows.slice(start, end) }),
					) >
						16 * 1024 * 1024
				) {
					end = start + Math.ceil((end - start) / 2);
				}
				await options.destination.upload({
					access,
					section,
					rows: rows.slice(start, end),
				});
				start = end;
			}
		}
		if (sourceHead) {
			await runGit([
				"-C",
				repoDir,
				"remote",
				"add",
				"destination",
				access.git.remote,
			]);
			await runGit(
				["-C", repoDir, "push", "destination", `${sourceHead}:refs/heads/main`],
				{
					token: access.git.token,
					env: gitBearerEnv(access.git.token),
					timeoutMs: REMOTE_GIT_TRANSFER_TIMEOUT_MS,
				},
			);
			const observed = await runGit(
				["-C", repoDir, "ls-remote", "destination", "refs/heads/main"],
				{
					token: access.git.token,
					env: gitBearerEnv(access.git.token),
					timeoutMs: REMOTE_GIT_LOOKUP_TIMEOUT_MS,
				},
			);
			if (!observed.startsWith(`${sourceHead}\trefs/heads/main`)) {
				throw new Error("Portable destination Git head mismatch");
			}
		}
		await options.destination.verify({
			tediId: access.tediId,
			manifest: parsed.manifest,
		});
		return {
			tediId: access.tediId,
			sourceHead,
			importedRows: Object.values(parsed.manifest.files).reduce(
				(sum, entry) => sum + entry.count,
				0,
			),
			gitRestored: Boolean(sourceHead),
			status: "paused",
		};
	} catch (error) {
		if (destinationId) {
			throw new Error(
				`Portable import into paused tedi ${destinationId} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		throw error;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
