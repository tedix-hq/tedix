import type { TedixDeployment } from "@tedix/api-contract/schemas/work-fleet";
import type { BaseContext } from "../rpc/orpc";

const DEPLOYED_SHA = /^[a-f0-9]{40}$/;

/**
 * Read the commit each production surface serves right now from its own
 * version endpoint: the API's build stamp, the OS `/version.json`, the MCP
 * `/health`, and the tedi edge `/health`, which also answers for the tedi
 * runtime it is bound to. A surface that does not answer reports `sha: null`.
 */
export async function readTedixDeployment(
	env: BaseContext["env"],
): Promise<TedixDeployment> {
	const read = async (
		url: string | undefined,
		keys: readonly string[],
		fetcher: Pick<Fetcher, "fetch"> = { fetch: (u, i) => fetch(u, i) },
	): Promise<(string | null)[]> => {
		if (!url) return keys.map(() => null);
		try {
			// Workers rejects `redirect: "error"`; "manual" leaves a redirect
			// as a non-ok response, so it still reads as no answer.
			const response = await fetcher.fetch(url, {
				headers: { Accept: "application/json" },
				redirect: "manual",
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok) return keys.map(() => null);
			const body = (await response.json()) as Record<string, unknown>;
			return keys.map((key) => {
				const sha = String(body[key] ?? "");
				return DEPLOYED_SHA.test(sha) ? sha : null;
			});
		} catch {
			return keys.map(() => null);
		}
	};
	const endpoint = (base: string | undefined, path: string) =>
		base ? new URL(path, base).href : undefined;
	const api = endpoint(env.API_URL, "/health");
	const os = endpoint(env.OS_URL, "/version.json");
	const mcp = endpoint(env.MCP_URL, "/health");
	const tedi = "https://tedi.internal/health";
	const apiSha = String(env.GIT_SHA ?? "");
	const [[osSha], [mcpSha], [tediSha, runtimeSha]] = await Promise.all([
		read(os, ["sha"]),
		read(mcp, ["deployedSha"], env.MCP_SERVICE),
		env.TEDI_SERVICE
			? read(tedi, ["deployedSha", "runtimeDeployedSha"], env.TEDI_SERVICE)
			: Promise.resolve([null, null]),
	]);
	return {
		readAt: new Date().toISOString(),
		surfaces: [
			{
				surface: "api",
				url: api ?? null,
				sha: DEPLOYED_SHA.test(apiSha) ? apiSha : null,
			},
			{ surface: "os", url: os ?? null, sha: osSha ?? null },
			{ surface: "mcp", url: mcp ?? null, sha: mcpSha ?? null },
			{ surface: "tedi", url: null, sha: tediSha ?? null },
			{ surface: "tedi-runtime", url: null, sha: runtimeSha ?? null },
		],
	};
}
