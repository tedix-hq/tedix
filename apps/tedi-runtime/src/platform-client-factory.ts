import {
	MACHINES_USE_SCOPE,
	MACHINES_WRITE_SCOPE,
} from "@tedix/api-contract/schemas/machine-constants";
import { TEDI_MEMORY_SCOPE } from "@tedix/api-contract/schemas/tedi-memory";
import { WEB_SEARCH_EXECUTE_SCOPE } from "@tedix/api-contract/schemas/web-search";
import { WORK_RUN_STEER_SCOPE } from "@tedix/api-contract/schemas/work-attempt-steps";
import { TEDI_RUNTIME_API_SCOPES } from "@tedix/auth/tedi-identity";
import { HttpPlatformClient } from "./brain/platform-client";
import { isMissingDescopeAccessKeySecretError } from "./platform-client-access-key";

export {
	findMissingRuntimeApiScopes,
	isMissingDescopeAccessKeySecretError,
	isMissingTediSecretError,
	loadTediSecrets,
	MissingTediSecretError,
	tediRuntimeServiceBindingHeaders,
} from "./platform-client-access-key";

/**
 * Finite API capabilities delegated by the runtime's trusted service binding.
 *
 * Direct Tedi JWTs retain the narrower `TEDI_RUNTIME_API_SCOPES` claim. The
 * service binding additionally needs to read the calling Tedi's own rationale
 * chain while compiling its brain digest. Keep this separate so the internal
 * transport capability does not silently widen every Descope access key.
 */
export const TEDI_RUNTIME_SERVICE_BINDING_SCOPES = [
	...TEDI_RUNTIME_API_SCOPES,
	"mcp:memory.read",
	// The native `web_search` tool calls `webSearch.search` for the calling
	// tedi; the API still applies the organization switch and the tedi policy.
	WEB_SEARCH_EXECUTE_SCOPE,
	// The agent-run tools (`agent-run-tools.ts`). `start_agent_run` accepts the
	// task it has just created: the API asks a tedi for `work:accept`.
	"work:accept",
	// `read_agent_run`, `send_agent_run_message` and `stop_agent_run` read and
	// steer a run. The API still limits a follow-up or a stop to the Work Item's
	// owner or steward tedi. `mcp:work.read` and `mcp:work.write` stay withheld.
	WORK_RUN_STEER_SCOPE,
	// The machine tools (`machine-tools.ts`) list machines, queue a read-only
	// tool call for one and read its result. The API accepts this scope only
	// for those three procedures.
	MACHINES_USE_SCOPE,
	// The machine write tools: a workspace, file writes and edits, commands.
	// The API asks a tedi for this scope on top of `machines:use`, and only a
	// machine whose owner switched the write tools on accepts them.
	MACHINES_WRITE_SCOPE,
	// The memory tools (`tedi-memory-tools.ts`): read and edit the calling
	// tedi's own core memory and notes. The API refuses any other tedi's.
	// `mcp:memory.write` stays withheld.
	TEDI_MEMORY_SCOPE,
] as const;

type PlatformClientFactory = (
	env: Cloudflare.Env,
	tediId: string,
	orgId: string,
) => Promise<HttpPlatformClient>;

type WarnFn = (message?: unknown, ...optionalParams: unknown[]) => void;

const missingPlatformClientSecretWarns = new Set<string>();

export async function makePlatformClient(
	env: Cloudflare.Env,
	tediId: string,
	orgId: string,
): Promise<HttpPlatformClient> {
	if (!env.API_URL) {
		throw new Error("API_URL missing from Worker env");
	}
	if (!env.API_SERVICE) {
		throw new Error("API_SERVICE missing from Worker env");
	}

	// Service-binding transport: route brain/skills/rationale RPC over
	// the in-account `API_SERVICE` binding instead of the public edge. This keeps
	// internal post-turn traffic (~5-8 /rpc/* calls per turn) off the public
	// `API_RATE_LIMITER` (100 req/60s per `tedi:{id}`), which otherwise throttles
	// memory/skills/rationale writes under concurrency.
	//
	// Trust + attribution: apps/api `isServiceBinding()` trusts the marker the
	// client stamps only on its InternalEntrypoint, which only in-account
	// Workers can reach through the binding. tedi identity is preserved because the client
	// carries `tediId`/`orgId` in every RPC payload AND `X-Tedix-Tedi-Id` /
	// `X-Tedix-Org-Id` headers — write handlers attribute from `input.tediId`,
	// org-scoped by `X-Tedix-Org-Id`. This mirrors how the kernel/MCP already call
	// apps/api over service-binding.
	return new HttpPlatformClient({
		apiBaseUrl: env.API_URL,
		apiAuthMode: "service-binding",
		fetch: env.API_SERVICE.fetch.bind(env.API_SERVICE),
		tediId,
		organizationId: orgId || undefined,
		serviceBindingScopes: TEDI_RUNTIME_SERVICE_BINDING_SCOPES,
	});
}

export async function resolveBrainBridgePlatformClient({
	env,
	tediId,
	orgId,
	currentClient = null,
	makeClient = makePlatformClient,
	warn = console.warn,
	missingSecretWarns = missingPlatformClientSecretWarns,
}: {
	env: Cloudflare.Env;
	tediId: string;
	orgId: string;
	currentClient?: HttpPlatformClient | null;
	makeClient?: PlatformClientFactory;
	warn?: WarnFn;
	missingSecretWarns?: Set<string>;
}): Promise<HttpPlatformClient | null> {
	if (currentClient) return currentClient;
	try {
		return await makeClient(env, tediId, orgId);
	} catch (err) {
		if (isMissingDescopeAccessKeySecretError(err)) {
			const warnKey = `${tediId}:${err.secretName}`;
			if (!missingSecretWarns.has(warnKey)) {
				missingSecretWarns.add(warnKey);
				warn(
					`[isolate-brain-bridge] platform client unavailable for tediId=${tediId}: DESCOPE_ACCESS_KEY secret is not configured; skipping brain bridge work until provisioned`,
				);
			}
			return null;
		}
		warn("[isolate-brain-bridge] platform client init failed:", err);
		return null;
	}
}
