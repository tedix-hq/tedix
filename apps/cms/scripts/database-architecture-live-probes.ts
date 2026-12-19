import type { DatabaseAdapter } from "./database-architecture-source-checks";

type LiveMetrics = {
	dbCount: number | null;
	rpcCount: number | null;
};

type LiveProbeSample = {
	finalUrl: string;
	metrics: LiveMetrics;
	ok: boolean;
	sample: number;
	status: number | null;
};

type DatabaseRuntimeProbeResult = {
	activeBundleDatabaseAdapter: DatabaseAdapter | null;
	activeBundleDatabaseAdapterEvidence: string[];
	activeBundleMainModule: string | null;
	activeBundleModuleCount: number | null;
	activeBundleVersion: number | null;
	endpoint: string;
	error?: string;
	ok: boolean;
	status: number | null;
};

type LiveProbeResult = {
	databaseRuntime?: DatabaseRuntimeProbeResult;
	finalUrl: string;
	metrics: LiveMetrics;
	ok: boolean;
	samples: LiveProbeSample[];
	status: number | null;
	tenant: string;
	url: string;
};

type LiveProbeOptions = {
	samples: number;
	timeoutMs: number;
	runtimeAuth?: { token: string | undefined; tokenEnv: string };
};

const LIVE_TENANT_PROBES = [
	{ tenant: "tedix", url: "https://tedix.cms.tedix.dev/" },
] as const;

type TenantProbe = (typeof LIVE_TENANT_PROBES)[number];

function splitServerTiming(header: string | null): string[] {
	if (!header) return [];
	const parts: string[] = [];
	let current = "";
	let quoted = false;
	for (let i = 0; i < header.length; i++) {
		const char = header[i];
		if (char === '"') quoted = !quoted;
		if (char === "," && !quoted) {
			parts.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

function parseServerTiming(header: string | null): Record<string, number> {
	const metrics: Record<string, number> = {};
	for (const entry of splitServerTiming(header)) {
		const [rawName, ...params] = entry.split(";").map((part) => part.trim());
		if (!rawName) continue;
		const dur = params
			.map((param) => param.match(/^dur=(.+)$/)?.[1])
			.find((value): value is string => value !== undefined);
		if (!dur) continue;
		const value = Number(dur.replace(/^"|"$/g, ""));
		if (Number.isFinite(value)) metrics[rawName] = value;
	}
	return metrics;
}

async function fetchWithTimeout(
	url: string,
	timeoutMs: number,
	init: RequestInit = {},
): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const headers = new Headers(init.headers);
	headers.set("User-Agent", "tedix-cms-database-architecture-validator/1.0");
	try {
		return await fetch(url, {
			...init,
			headers,
			redirect: "follow",
			signal: controller.signal,
		});
	} finally {
		clearTimeout(timer);
	}
}

async function probeLiveTenantSample(
	probe: TenantProbe,
	sample: number,
	timeoutMs: number,
): Promise<LiveProbeSample> {
	try {
		const response = await fetchWithTimeout(probe.url, timeoutMs);
		const timings = parseServerTiming(response.headers.get("server-timing"));
		const metrics: LiveMetrics = {
			dbCount: timings["db.count"] ?? null,
			rpcCount: timings["rpc.count"] ?? null,
		};
		return {
			finalUrl: response.url,
			metrics,
			ok: response.ok && metrics.dbCount !== null,
			sample,
			status: response.status,
		};
	} catch {
		return {
			finalUrl: probe.url,
			metrics: { dbCount: null, rpcCount: null },
			ok: false,
			sample,
			status: null,
		};
	}
}

function databaseRuntimeResultFromPayload(
	endpoint: string,
	status: number,
	payload: unknown,
): DatabaseRuntimeProbeResult {
	const root =
		payload && typeof payload === "object"
			? (payload as Record<string, unknown>)
			: {};
	const activeBundle =
		root.activeBundle && typeof root.activeBundle === "object"
			? (root.activeBundle as Record<string, unknown>)
			: {};
	const activeBundleDatabaseAdapter =
		activeBundle.databaseAdapter === "d1" ||
		activeBundle.databaseAdapter === "durableObjects" ||
		activeBundle.databaseAdapter === "unknown"
			? activeBundle.databaseAdapter
			: null;
	return {
		activeBundleDatabaseAdapter,
		activeBundleDatabaseAdapterEvidence: Array.isArray(
			activeBundle.databaseAdapterEvidence,
		)
			? activeBundle.databaseAdapterEvidence.filter(
					(item): item is string => typeof item === "string",
				)
			: [],
		activeBundleMainModule:
			typeof activeBundle.mainModule === "string"
				? activeBundle.mainModule
				: null,
		activeBundleModuleCount:
			typeof activeBundle.moduleCount === "number"
				? activeBundle.moduleCount
				: null,
		activeBundleVersion:
			typeof activeBundle.version === "number" ? activeBundle.version : null,
		endpoint,
		ok: root.ok === true && activeBundleDatabaseAdapter === "durableObjects",
		status,
	};
}

function failedDatabaseRuntime(
	endpoint: string,
	error: string,
): DatabaseRuntimeProbeResult {
	return {
		activeBundleDatabaseAdapter: null,
		activeBundleDatabaseAdapterEvidence: [],
		activeBundleMainModule: null,
		activeBundleModuleCount: null,
		activeBundleVersion: null,
		endpoint,
		error,
		ok: false,
		status: null,
	};
}

async function probeDatabaseRuntime(
	probe: TenantProbe,
	{ runtimeAuth, timeoutMs }: LiveProbeOptions,
): Promise<DatabaseRuntimeProbeResult | undefined> {
	if (!runtimeAuth) return undefined;

	const endpoint = new URL(
		"/_tedix/internal/database-runtime",
		probe.url,
	).toString();
	if (!runtimeAuth.token) {
		return failedDatabaseRuntime(endpoint, `missing ${runtimeAuth.tokenEnv}`);
	}

	try {
		const response = await fetchWithTimeout(endpoint, timeoutMs, {
			headers: { "X-Tedix-CMS-Internal-Auth": runtimeAuth.token },
		});
		const payload = (await response.json().catch(() => null)) as unknown;
		const result = databaseRuntimeResultFromPayload(
			endpoint,
			response.status,
			payload,
		);
		return response.ok
			? result
			: { ...result, error: `status ${response.status}`, ok: false };
	} catch (error) {
		return failedDatabaseRuntime(
			endpoint,
			error instanceof Error ? error.message : String(error),
		);
	}
}

async function probeLiveTenant(
	probe: TenantProbe,
	options: LiveProbeOptions,
): Promise<LiveProbeResult> {
	const databaseRuntime = await probeDatabaseRuntime(probe, options);
	const samples: LiveProbeSample[] = [];
	for (let i = 1; i <= options.samples; i++) {
		samples.push(await probeLiveTenantSample(probe, i, options.timeoutMs));
	}
	const last = samples.at(-1)!;
	return {
		databaseRuntime,
		finalUrl: last.finalUrl,
		metrics: last.metrics,
		ok: samples.every((sample) => sample.ok),
		samples,
		status: last.status,
		tenant: probe.tenant,
		url: probe.url,
	};
}

export function probeLiveTenants(options: LiveProbeOptions) {
	return Promise.all(
		LIVE_TENANT_PROBES.map((probe) => probeLiveTenant(probe, options)),
	);
}
