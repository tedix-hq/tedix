import { coreQueryDb } from "@tedix/db/core-store/scope";
import { readRuntimeReplicaFirst } from "./runtime-core-store";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { verifyTediBodyGenerationToken } from "@tedix/auth/tedi-identity";
import {
	getTediRuntimeBodyGeneration,
	getTediRuntimeRouteBySlug,
	markTediRuntimeBodyGenerationReady,
} from "@tedix/db/queries/tedi-runtime-bootstrap";
import {
	type AgentHealthProbe,
	buildAgentHealthRequest,
	parseAgentHealthBody,
} from "./agent-status";

const BODY_GENERATION_ID_HEADER = "X-Tedix-Body-Generation-Id";
const BODY_GENERATION_TOKEN_HEADER = "X-Tedix-Body-Generation-Token";

function disposeRpcValue(value: unknown): void {
	try {
		// A string-keyed "dispose" lookup on a DO binding can create a remote call.
		(value as Partial<Disposable> | null | undefined)?.[Symbol.dispose]?.();
	} catch (error) {
		console.warn("[isolate.rpc] failed to dispose RPC value", {
			exception: exceptionTopology(error),
		});
	}
}

// ---------------------------------------------------------------------------
// D1 tedi resolution
// ---------------------------------------------------------------------------

export interface ResolvedTedi {
	id: string;
	slug: string;
	orgId: string | null;
	isolateAgentId: string;
	organizationDescopeTenantId: string | null;
	descopeMcpResourceId: string | null;
}

export async function fetchIsolateDo(
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
	request: Request,
): Promise<Response> {
	const stub = durableObjectStubByName(
		env.TEDI_AGENT,
		env,
		tedi.isolateAgentId,
	);
	try {
		return await stub.fetch(request);
	} finally {
		disposeRpcValue(stub);
	}
}

export async function probeAgentHealth(
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
	request: Request,
): Promise<AgentHealthProbe> {
	const started = Date.now();
	try {
		const response = await fetchIsolateDo(
			env,
			tedi,
			buildAgentHealthRequest(request, tedi),
		);
		return {
			body: parseAgentHealthBody(await response.text()),
			ms: Date.now() - started,
			ok: response.ok,
			status: response.status,
		};
	} catch (error) {
		return {
			body: null,
			error: error instanceof Error ? error.message : String(error),
			ms: Date.now() - started,
			ok: false,
			status: 503,
		};
	}
}

export async function markIsolateGenerationReady(
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
	request: Request,
): Promise<"missing" | "accepted" | "rejected"> {
	const generationId = request.headers.get(BODY_GENERATION_ID_HEADER);
	const token = request.headers.get(BODY_GENERATION_TOKEN_HEADER);
	if (!generationId && !token) return "missing";
	if (!generationId || !token) return "rejected";

	const row = await getTediRuntimeBodyGeneration(coreQueryDb(env), tedi.id);

	if (!row || row.bodyGenerationId !== generationId) return "rejected";
	const accepted = await verifyTediBodyGenerationToken({
		expectedHash: row.bodyGenerationTokenHash,
		token,
		tokenExpiresAt: row.bodyGenerationTokenExpiresAt,
	});
	if (!accepted) return "rejected";

	const now = new Date().toISOString();
	await markTediRuntimeBodyGenerationReady(coreQueryDb(env), {
		tediId: tedi.id,
		generationId,
		externalId: tedi.isolateAgentId,
		at: now,
	});
	return "accepted";
}

export async function resolveTedi(
	env: Cloudflare.Env,
	slug: string,
): Promise<ResolvedTedi | null> {
	const tedi = await readRuntimeReplicaFirst(env, (db) =>
		getTediRuntimeRouteBySlug(db, slug),
	);
	if (!tedi) return null;
	if (tedi.status === "paused") return null;
	return {
		id: tedi.id,
		slug: tedi.slug,
		orgId: tedi.organizationId ?? null,
		isolateAgentId: tedi.isolateAgentId ?? tedi.slug,
		organizationDescopeTenantId: tedi.organizationDescopeTenantId ?? null,
		descopeMcpResourceId: tedi.descopeMcpResourceId ?? null,
	};
}
