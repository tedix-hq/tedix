import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	fsyncSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { IS_STANDALONE_BUILD, managedByDesktopApp } from "./shared";
import type { UpdateRuntime, VersionProbe } from "./update";
import {
	ARTIFACT_LIMIT_BYTES,
	REQUEST_TIMEOUT_MS,
	TransientFetchError,
	classifyFetchFailure,
	distributionBaseUrl,
	fetchJson,
	loadManifest,
	validateLatest,
	withFetchRetries,
	type ReleaseAsset,
	type ReleaseManifest,
} from "./update-fetch";
import { compareVersions, parseSemVer } from "./update-versions";

const ARTIFACT_TIMEOUT_MS = 30 * 60_000;
// A freshly downloaded executable can take longer to start on a busy Mac.
const SMOKE_TIMEOUT_MS = 60_000;
const VERSION_OUTPUT_LIMIT_BYTES = 64 * 1024;

export function targetPath(runtime: UpdateRuntime): string {
	return runtime.installPath ?? process.execPath;
}

function isHomebrewManaged(target: string): boolean {
	let resolved = target;
	try {
		resolved = realpathSync(target);
	} catch {
		// The ordinary missing-path error below owns invalid installations.
	}
	const segments = resolved.split(/[\\/]+/);
	const cellar = segments.lastIndexOf("Cellar");
	return cellar >= 0 && segments[cellar + 1] === "tedix";
}

export function requireMutableStandalone(runtime: UpdateRuntime): void {
	if (!(runtime.standalone ?? IS_STANDALONE_BUILD)) {
		throw new Error(
			"This Tedix CLI is running from a source checkout. Self-update is disabled here; install or update the standalone binary with https://downloads.tedix.dev/install.sh.",
		);
	}
	if (
		!existsSync(targetPath(runtime)) ||
		!statSync(targetPath(runtime)).isFile()
	) {
		throw new Error(
			`Installed Tedix CLI binary was not found at ${targetPath(runtime)}`,
		);
	}
	if (isHomebrewManaged(targetPath(runtime))) {
		throw new Error(
			"Homebrew manages this Tedix CLI installation. Use `brew upgrade tedix-hq/tap/tedix` to update it or `brew reinstall tedix-hq/tap/tedix` to repair it; `tedix update` and `tedix rollback` are disabled for package-manager-owned binaries.",
		);
	}
}

function platformAsset(version: string): string {
	const os = process.platform === "darwin" ? "darwin" : process.platform;
	const arch = process.arch === "arm64" ? "arm64" : "x64";
	if (!(os === "darwin" || os === "linux")) {
		throw new Error(
			"Self-update currently supports standalone macOS and Linux installations",
		);
	}
	return `tedix-${version}-${os}-${arch}`;
}

/** An update downloads and smoke-tests one binary; nothing legitimate holds the lock longer. */
const UPDATE_LOCK_MAX_AGE_MS = 15 * 60 * 1000;

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Why the lock can be taken over, or undefined while a live updater may hold it. */
function staleLockReason(lockPath: string, now: number): string | undefined {
	let startedAt: number | undefined;
	try {
		const held = JSON.parse(readFileSync(lockPath, "utf8")) as {
			pid?: unknown;
			startedAt?: unknown;
		};
		if (
			typeof held.pid === "number" &&
			Number.isInteger(held.pid) &&
			held.pid > 0 &&
			!processAlive(held.pid)
		)
			return `process ${held.pid} no longer exists`;
		if (typeof held.startedAt === "string") {
			const parsed = Date.parse(held.startedAt);
			if (Number.isFinite(parsed)) startedAt = parsed;
		}
	} catch {
		// Unreadable content: judge by the file's age instead.
	}
	if (startedAt === undefined) {
		try {
			startedAt = statSync(lockPath).mtimeMs;
		} catch {
			return undefined;
		}
	}
	return now - startedAt > UPDATE_LOCK_MAX_AGE_MS
		? `held longer than ${UPDATE_LOCK_MAX_AGE_MS / 60000} minutes`
		: undefined;
}

function acquireInstallLock(target: string, now = Date.now()): () => void {
	const lockPath = `${target}.update.lock`;
	let descriptor: number | undefined;
	for (let attempt = 0; descriptor === undefined; attempt++) {
		try {
			descriptor = openSync(lockPath, "wx", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const reason = attempt === 0 ? staleLockReason(lockPath, now) : undefined;
			if (!reason)
				throw new Error(
					`Another Tedix CLI update is already active (${lockPath})`,
				);
			console.error(`update: taking over stale update lock (${reason})`);
			rmSync(lockPath, { force: true });
		}
	}
	try {
		writeSync(
			descriptor,
			`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
		);
		fsyncSync(descriptor);
	} catch (error) {
		closeSync(descriptor);
		rmSync(lockPath, { force: true });
		throw error;
	}
	return () => {
		closeSync(descriptor);
		try {
			unlinkSync(lockPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	};
}

async function downloadAsset(
	asset: ReleaseAsset,
	temporary: string,
	runtime: UpdateRuntime,
	progress: boolean,
): Promise<void> {
	const controller = new AbortController();
	const idleMs = runtime.downloadIdleTimeoutMs ?? REQUEST_TIMEOUT_MS;
	const totalMs = runtime.downloadTimeoutMs ?? ARTIFACT_TIMEOUT_MS;
	const totalTimer = setTimeout(
		() =>
			controller.abort(
				new Error(`Artifact download exceeded ${totalMs / 1000} seconds`),
			),
		totalMs,
	);
	totalTimer.unref();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const resetTimeout = () => {
		clearTimeout(timer);
		timer = setTimeout(
			() =>
				controller.abort(
					new Error(`Artifact download stalled for ${idleMs / 1000} seconds`),
				),
			idleMs,
		);
		timer.unref();
	};
	resetTimeout();
	try {
		const response = await (runtime.fetch ?? fetch)(asset.url, {
			signal: controller.signal,
		});
		if (!response.ok)
			throw new TransientFetchError(
				`Artifact download failed (${response.status})`,
				"HTTP",
				response.status,
			);
		const contentLength = response.headers.get("content-length");
		const declared = contentLength === null ? undefined : Number(contentLength);
		if (
			declared !== undefined &&
			Number.isFinite(declared) &&
			declared !== asset.size
		) {
			throw new Error(
				`Artifact size mismatch for ${asset.name}: expected ${asset.size}, got ${declared}`,
			);
		}
		if (!response.body) throw new Error("Artifact download had no body");
		const descriptor = openSync(temporary, "wx", 0o755);
		const hash = createHash("sha256");
		const reader = response.body.getReader();
		let received = 0;
		let nextPercent = 10;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value.byteLength > 0) resetTimeout();
				received += value.byteLength;
				if (received > asset.size || received > ARTIFACT_LIMIT_BYTES) {
					await reader.cancel();
					throw new Error(
						`Artifact download exceeded its declared size (${asset.size})`,
					);
				}
				const percent = Math.floor((received * 100) / asset.size);
				if (progress && percent >= nextPercent) {
					console.error(`Downloading Tedix: ${percent}%`);
					nextPercent = (Math.floor(percent / 10) + 1) * 10;
				}
				hash.update(value);
				let written = 0;
				while (written < value.byteLength) {
					const count = writeSync(
						descriptor,
						value,
						written,
						value.byteLength - written,
					);
					if (count <= 0)
						throw new Error("Artifact download could not be written");
					written += count;
				}
			}
			fsyncSync(descriptor);
		} finally {
			reader.releaseLock();
			closeSync(descriptor);
		}
		if (received !== asset.size || hash.digest("hex") !== asset.sha256) {
			throw new Error(
				"Downloaded artifact failed SHA-256 or size verification",
			);
		}
		chmodSync(temporary, 0o755);
	} catch (error) {
		const reason = controller.signal.aborted ? controller.signal.reason : error;
		const failureClass = classifyFetchFailure(reason);
		throw new TransientFetchError(
			`Could not download ${asset.name}: ${reason instanceof Error ? reason.message : String(reason)}`,
			failureClass === "other" && error instanceof TransientFetchError
				? error.failureClass
				: failureClass,
			error instanceof TransientFetchError ? error.status : undefined,
		);
	} finally {
		clearTimeout(timer);
		clearTimeout(totalTimer);
		controller.abort();
	}
}

function spawnVersionProbe(path: string): VersionProbe {
	const child = Bun.spawn([path, "--version"], {
		stdin: "ignore",
		stderr: "pipe",
		stdout: "pipe",
	});
	return {
		exited: child.exited,
		kill: () => child.kill("SIGKILL"),
		stderr: child.stderr,
		stdout: child.stdout,
	};
}

/**
 * Run `<binary> --version` with the time and output bounded by this code, not
 * by the process: a probe that is still running at the deadline or that has
 * emitted more than the output limit is killed. Keep a short diagnostic on failure.
 */
async function smokeVersion(
	path: string,
	runtime: UpdateRuntime,
	expected?: string,
): Promise<string> {
	const probe = (runtime.spawnVersionProbe ?? spawnVersionProbe)(path);
	let failure: string | undefined;
	const terminate = (reason: string) => {
		if (failure) return;
		failure = reason;
		probe.kill();
	};
	const timeout = runtime.versionTimeoutMs ?? SMOKE_TIMEOUT_MS;
	const timer = setTimeout(
		() => terminate(`timed out after ${timeout} ms`),
		timeout,
	);
	let received = 0;
	const collect = async (
		stream: ReadableStream<Uint8Array>,
	): Promise<string> => {
		const reader = stream.getReader();
		const chunks: Uint8Array[] = [];
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				const remaining = VERSION_OUTPUT_LIMIT_BYTES - received;
				if (remaining > 0) chunks.push(value.subarray(0, remaining));
				received += value.byteLength;
				if (received > VERSION_OUTPUT_LIMIT_BYTES)
					terminate(`output exceeded ${VERSION_OUTPUT_LIMIT_BYTES} bytes`);
			}
		} finally {
			reader.releaseLock();
		}
		return Buffer.concat(chunks).toString("utf8");
	};
	let exitCode: number | null;
	let stdout: string;
	let stderr: string;
	try {
		[exitCode, stdout, stderr] = await Promise.all([
			probe.exited,
			collect(probe.stdout),
			collect(probe.stderr),
		]);
	} finally {
		clearTimeout(timer);
	}
	const version = stdout.trim();
	// Release builds print their source commit as build metadata, e.g. 0.37.26+76cb730bc.
	const release = version.replace(/\+.*$/, "");
	if (!failure && exitCode !== 0) failure = `exit code ${exitCode}`;
	if (!failure && expected !== undefined && release !== expected)
		failure = "version mismatch";
	if (!failure) {
		try {
			parseSemVer(version);
			return version;
		} catch {
			failure = "invalid version";
		}
	}
	const subject = expected ? "Downloaded artifact" : "Local binary";
	const preview = (text: string) => JSON.stringify(text.trim().slice(0, 128));
	throw new Error(
		`${subject} failed the version smoke test (${failure}${expected ? `, expected ${expected}` : ""}, stdout=${preview(stdout)}, stderr=${preview(stderr)})`,
	);
}

function durableCopy(source: string, destination: string): void {
	copyFileSync(source, destination);
	chmodSync(destination, 0o755);
	const descriptor = openSync(destination, "r");
	try {
		fsyncSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
}

function fsyncDirectory(path: string): void {
	const descriptor = openSync(path, "r");
	try {
		fsyncSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
}

/**
 * Preserve the active binary and replace it with one rename. The command path
 * is never renamed away first, so a crash cannot create an absent-binary gap.
 */
function activateAtomically(target: string, candidate: string): void {
	const previous = `${target}.previous`;
	const previousTemporary = `${previous}.prepare-${process.pid}`;
	rmSync(previousTemporary, { force: true });
	durableCopy(target, previousTemporary);
	renameSync(previousTemporary, previous);
	fsyncDirectory(dirname(target));
	renameSync(candidate, target);
	fsyncDirectory(dirname(target));
}

export function releaseAsset(manifest: ReleaseManifest): ReleaseAsset {
	const name = platformAsset(manifest.version);
	const asset = manifest.assets.find((candidate) => candidate.name === name);
	if (!asset)
		throw new Error(`Release manifest has no verified ${name} artifact`);
	return asset;
}

export async function installVersion(
	manifest: ReleaseManifest,
	runtime: UpdateRuntime,
	progress: boolean,
): Promise<Record<string, unknown>> {
	requireMutableStandalone(runtime);
	const target = targetPath(runtime);
	const release = acquireInstallLock(target, runtime.now?.());
	const temporary = `${target}.download-${process.pid}-${Date.now()}`;
	try {
		const asset = releaseAsset(manifest);
		if (progress)
			console.error(
				`Downloading Tedix (${(asset.size / 1024 / 1024).toFixed(1)} MiB)…`,
			);
		await withFetchRetries(
			asset.url,
			runtime,
			"Release artifact could not be downloaded",
			() => downloadAsset(asset, temporary, runtime, progress),
			() => rmSync(temporary, { force: true }),
		);
		if (progress) console.error("Verifying downloaded executable…");
		await smokeVersion(temporary, runtime, manifest.version);
		activateAtomically(target, temporary);
		return {
			changed: true,
			path: target,
			previous: true,
			sourceSha: manifest.sourceSha,
			version: manifest.version,
		};
	} finally {
		rmSync(temporary, { force: true });
		release();
	}
}

export type BackgroundUpdateResult =
	| { outcome: "skipped"; reason: string }
	| { outcome: "current"; version: string }
	| { outcome: "installed"; previous: string; version: string };

/**
 * The supervisor's unattended update compares the stable release with the
 * binary at the install path. The file may already be newer than the running
 * process while it waits to reload. Source checkouts, Homebrew binaries and
 * copies managed by the Tedix app do not use this updater.
 */
export async function installNewerRelease(
	runtime: UpdateRuntime = {},
): Promise<BackgroundUpdateResult> {
	if (!(runtime.standalone ?? IS_STANDALONE_BUILD))
		return { outcome: "skipped", reason: "source checkout" };
	const target = targetPath(runtime);
	if (!existsSync(target) || !statSync(target).isFile())
		return { outcome: "skipped", reason: `no binary at ${target}` };
	if (isHomebrewManaged(target))
		return { outcome: "skipped", reason: "Homebrew manages this install" };
	if (managedByDesktopApp(target))
		return { outcome: "skipped", reason: "the Tedix app manages this install" };
	const latest = validateLatest(
		await fetchJson(`${distributionBaseUrl(runtime)}/latest.json`, runtime, {
			mutableAliasAt: runtime.now?.() ?? Date.now(),
		}),
		runtime,
	);
	const installed = (await smokeVersion(target, runtime)).replace(/\+.*$/, "");
	if (compareVersions(latest.version, installed) <= 0)
		return { outcome: "current", version: installed };
	const manifest = await loadManifest(latest.version, runtime);
	if (manifest.sourceSha !== latest.sourceSha)
		throw new Error(
			"Latest release metadata and manifest source SHA do not match",
		);
	await installVersion(manifest, runtime, false);
	return { outcome: "installed", previous: installed, version: latest.version };
}

export async function runRollbackCommand(
	options: { json: boolean },
	runtime: UpdateRuntime = {},
): Promise<number> {
	requireMutableStandalone(runtime);
	const target = targetPath(runtime);
	const previous = `${target}.previous`;
	const release = acquireInstallLock(target, runtime.now?.());
	const candidate = `${target}.rollback-${process.pid}-${Date.now()}`;
	try {
		if (!existsSync(previous)) {
			throw new Error("No previous Tedix CLI binary is available");
		}
		if (!options.json) console.error("Checking previous executable…");
		const version = await smokeVersion(previous, runtime);
		durableCopy(previous, candidate);
		activateAtomically(target, candidate);
		const service = await runtime.reloadService?.(target);
		const result = {
			changed: true,
			path: target,
			version,
			...(service ? { service } : {}),
		};
		console.log(
			options.json
				? JSON.stringify(result)
				: `Rolled back Tedix CLI to ${version}${service ? `\n${service}` : ""}`,
		);
		return 0;
	} finally {
		rmSync(candidate, { force: true });
		release();
	}
}
