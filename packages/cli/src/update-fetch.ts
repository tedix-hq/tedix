import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CLI_VERSION } from "./shared";
import type { UpdateRuntime } from "./update";
import { compareVersions, parseSemVer } from "./update-versions";

const DEFAULT_BASE_URL = "https://downloads.tedix.dev";
const DEFAULT_CHECK_TTL_MS = 60 * 60 * 1_000;
const JSON_LIMIT_BYTES = 1024 * 1024;
export const ARTIFACT_LIMIT_BYTES = 512 * 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 30_000;

interface LatestRelease {
	schemaVersion: 1;
	version: string;
	sourceSha: string;
	manifestUrl: string;
}

export interface ReleaseAsset {
	name: string;
	sha256: string;
	size: number;
	url: string;
}

export interface ReleaseManifest {
	schemaVersion: 1;
	version: string;
	sourceSha: string;
	assets: ReleaseAsset[];
}

interface LatestCache {
	baseUrl: string;
	checkedAt: number;
	latest: LatestRelease;
	manifest: ReleaseManifest;
}

export function distributionBaseUrl(runtime: UpdateRuntime): string {
	return (
		runtime.baseUrl ??
		process.env.TEDIX_CLI_BASE_URL ??
		DEFAULT_BASE_URL
	).replace(/\/+$/, "");
}

function configDir(runtime: UpdateRuntime): string {
	return (
		runtime.configDir ??
		process.env.TEDIX_CONFIG_DIR ??
		join(homedir(), ".tedix")
	);
}

const FETCH_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAYS_MS = [500, 1500];

type FailureClass = "DNS" | "connect" | "timeout" | "HTTP" | "other";

/** A network-level failure with the class and URL a person needs to act on. */
export class TransientFetchError extends Error {
	constructor(
		message: string,
		readonly failureClass: FailureClass,
		readonly status?: number,
	) {
		super(message);
	}
	get retryable(): boolean {
		return (
			this.failureClass === "DNS" ||
			this.failureClass === "connect" ||
			this.failureClass === "timeout" ||
			(this.failureClass === "HTTP" && (this.status ?? 0) >= 500)
		);
	}
}

export function classifyFetchFailure(error: unknown): FailureClass {
	if (error instanceof TransientFetchError) return error.failureClass;
	const record = error as { name?: string; code?: string; message?: string };
	const text = `${record?.name ?? ""} ${record?.code ?? ""} ${record?.message ?? ""}`;
	if (
		/TimeoutError|AbortError|ETIMEDOUT|timed out|stalled|exceeded \d+ seconds/i.test(
			text,
		)
	)
		return "timeout";
	if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS|resolve/i.test(text)) return "DNS";
	if (
		/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|Unable to connect|ConnectionRefused|ConnectionClosed|socket|connect|fetch failed/i.test(
			text,
		)
	)
		return "connect";
	return "other";
}

function describeFailure(
	failureClass: FailureClass,
	status: number | undefined,
	error: unknown,
): string {
	const detail = error instanceof Error ? ` (${error.message})` : "";
	switch (failureClass) {
		case "DNS":
			return `DNS lookup failed${detail}`;
		case "connect":
			return `connection failed${detail}`;
		case "timeout":
			return `timed out${detail}`;
		case "HTTP":
			return `HTTP ${status}`;
		default:
			return error instanceof Error ? error.message : String(error);
	}
}

function nextStep(failureClass: FailureClass, status?: number): string {
	if (failureClass === "HTTP" && (status ?? 0) < 500)
		return "Next step: check the URL or TEDIX_CLI_BASE_URL, then run `tedix update` again.";
	return "Next step: check your network connection, then run `tedix update` again.";
}

/**
 * Run one network operation up to 3 times, backing off on DNS, connect,
 * timeout and 5xx failures. The final failure names the URL, the class and
 * a next step; other errors (4xx, bad JSON, bad hash) are not retried.
 */
export async function withFetchRetries<T>(
	url: string,
	runtime: UpdateRuntime,
	label: string,
	attempt: () => Promise<T>,
	cleanup?: () => void,
): Promise<T> {
	const delays = runtime.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
	for (let n = 1; ; n++) {
		try {
			return await attempt();
		} catch (error) {
			const failureClass = classifyFetchFailure(error);
			const status =
				error instanceof TransientFetchError ? error.status : undefined;
			const retryable =
				error instanceof TransientFetchError
					? error.retryable
					: failureClass !== "other";
			cleanup?.();
			if (retryable && n < FETCH_ATTEMPTS) {
				await Bun.sleep(delays[n - 1] ?? delays.at(-1) ?? 0);
				continue;
			}
			const attempts = retryable ? ` after ${n} attempts` : "";
			throw new Error(
				`${label} from ${url}${attempts}: ${describeFailure(failureClass, status, error)}. ${nextStep(failureClass, status)}`,
				{ cause: error },
			);
		}
	}
}

async function readBoundedResponse(
	response: Response,
	limit: number,
	label: string,
): Promise<Buffer> {
	if (!response.ok) {
		throw new TransientFetchError(
			`${label} request failed (${response.status})`,
			"HTTP",
			response.status,
		);
	}
	const contentLength = response.headers.get("content-length");
	const declared = contentLength === null ? undefined : Number(contentLength);
	if (declared !== undefined && Number.isFinite(declared) && declared > limit) {
		throw new Error(`${label} exceeds the ${limit}-byte download limit`);
	}
	if (!response.body) throw new Error(`${label} response had no body`);
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let received = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			received += value.byteLength;
			if (received > limit) {
				await reader.cancel();
				throw new Error(`${label} exceeds the ${limit}-byte download limit`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, received);
}

export async function fetchJson(
	url: string,
	runtime: UpdateRuntime,
	options?: { mutableAliasAt: number },
): Promise<unknown> {
	const requestUrl = options
		? `${url}${url.includes("?") ? "&" : "?"}t=${options.mutableAliasAt}`
		: url;
	const bytes = await withFetchRetries(
		url,
		runtime,
		"Release metadata could not be read",
		async () => {
			const response = await (runtime.fetch ?? fetch)(requestUrl, {
				headers: {
					Accept: "application/json",
					...(options ? { "Cache-Control": "no-cache" } : {}),
				},
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			return readBoundedResponse(
				response,
				JSON_LIMIT_BYTES,
				"Release metadata",
			);
		},
	);
	try {
		return JSON.parse(bytes.toString("utf8"));
	} catch {
		throw new Error(`Release metadata was not valid JSON: ${requestUrl}`);
	}
}

export function validateLatest(
	value: unknown,
	runtime: UpdateRuntime,
): LatestRelease {
	const latest = value as Partial<LatestRelease>;
	if (
		latest?.schemaVersion !== 1 ||
		typeof latest.version !== "string" ||
		typeof latest.sourceSha !== "string" ||
		!/^[0-9a-f]{40}$/.test(latest.sourceSha) ||
		typeof latest.manifestUrl !== "string"
	) {
		throw new Error("Latest release metadata is invalid");
	}
	parseSemVer(latest.version);
	const expected = `${distributionBaseUrl(runtime)}/releases/${latest.version}/manifest.json`;
	if (latest.manifestUrl !== expected) {
		throw new Error(
			"Latest release metadata contains an unexpected manifest URL",
		);
	}
	return latest as LatestRelease;
}

function validateManifest(
	value: unknown,
	version: string,
	runtime: UpdateRuntime,
): ReleaseManifest {
	const manifest = value as Partial<ReleaseManifest>;
	if (
		manifest?.schemaVersion !== 1 ||
		manifest.version !== version ||
		typeof manifest.sourceSha !== "string" ||
		!/^[0-9a-f]{40}$/.test(manifest.sourceSha) ||
		!Array.isArray(manifest.assets)
	) {
		throw new Error("Release manifest identity is invalid");
	}
	for (const asset of manifest.assets) {
		if (
			typeof asset?.name !== "string" ||
			typeof asset.url !== "string" ||
			!/^[0-9a-f]{64}$/.test(asset.sha256) ||
			!Number.isSafeInteger(asset.size) ||
			asset.size <= 0 ||
			asset.size > ARTIFACT_LIMIT_BYTES ||
			asset.url !==
				`${distributionBaseUrl(runtime)}/releases/${version}/${asset.name}`
		) {
			throw new Error("Release manifest contains an invalid artifact");
		}
	}
	return manifest as ReleaseManifest;
}

function cachePath(runtime: UpdateRuntime): string {
	return join(configDir(runtime), "update-check.json");
}

export async function readLatestReleaseVersion(
	runtime: UpdateRuntime = {},
): Promise<string> {
	return (await loadLatest(runtime, false)).latest.version;
}

export async function loadLatest(
	runtime: UpdateRuntime,
	useCache: boolean,
): Promise<{ latest: LatestRelease; manifest?: ReleaseManifest }> {
	const path = cachePath(runtime);
	const now = runtime.now?.() ?? Date.now();
	const ttl = Number(
		process.env.TEDIX_UPDATE_CHECK_TTL_MS ?? DEFAULT_CHECK_TTL_MS,
	);
	if (useCache && existsSync(path)) {
		try {
			const cached = JSON.parse(readFileSync(path, "utf8")) as LatestCache;
			if (cached.baseUrl === distributionBaseUrl(runtime)) {
				const latest = validateLatest(cached.latest, runtime);
				if (compareVersions(latest.version, CLI_VERSION) < 0) {
					rmSync(path, { force: true });
				} else {
					const age = now - cached.checkedAt;
					if (Number.isFinite(age) && age >= 0 && age < ttl) {
						const manifest = validateManifest(
							cached.manifest,
							latest.version,
							runtime,
						);
						if (manifest.sourceSha !== latest.sourceSha) {
							throw new Error("Cached release source SHA does not match");
						}
						return { latest, manifest };
					}
				}
			}
		} catch {
			// A malformed cache is only a hint; refresh canonical release metadata.
		}
	}
	const latest = validateLatest(
		await fetchJson(`${distributionBaseUrl(runtime)}/latest.json`, runtime, {
			mutableAliasAt: now,
		}),
		runtime,
	);
	if (!useCache) return { latest };
	const manifest = await loadManifest(latest.version, runtime);
	if (manifest.sourceSha !== latest.sourceSha) {
		throw new Error(
			"Latest release metadata and manifest source SHA do not match",
		);
	}
	if (compareVersions(latest.version, CLI_VERSION) >= 0) {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(
			path,
			`${JSON.stringify({ baseUrl: distributionBaseUrl(runtime), checkedAt: now, latest, manifest })}\n`,
			{ mode: 0o600 },
		);
	}
	return { latest, manifest };
}

export async function loadManifest(
	version: string,
	runtime: UpdateRuntime,
): Promise<ReleaseManifest> {
	parseSemVer(version);
	return validateManifest(
		await fetchJson(
			`${distributionBaseUrl(runtime)}/releases/${version}/manifest.json`,
			runtime,
		),
		version,
		runtime,
	);
}
