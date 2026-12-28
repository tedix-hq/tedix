import { coreQueryDb } from "@tedix/db/core-store/scope";
import { readRuntimeReplicaFirst } from "./runtime-core-store";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { releaseOnExit } from "./rpc-lifetime";
import { verifyTediBodyGenerationToken } from "@tedix/auth/tedi-body-generation";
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
	using _stub = releaseOnExit(stub);
	return await stub.fetch(request);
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
): Promise<
	| "incomplete_proof"
	| "generation_mismatch"
	| "invalid_token"
	| "store_read_failed"
	| "store_write_failed"
	| null
> {
	const generationId = request.headers.get(BODY_GENERATION_ID_HEADER);
	const token = request.headers.get(BODY_GENERATION_TOKEN_HEADER);
	if (!generationId && !token) return null;
	if (!generationId || !token) return "incomplete_proof";

	const db = coreQueryDb(env);
	const row = await getTediRuntimeBodyGeneration(db, tedi.id).catch(
		() => undefined,
	);
	if (row === undefined) return "store_read_failed";

	if (!row || row.bodyGenerationId !== generationId)
		return "generation_mismatch";
	const accepted = await verifyTediBodyGenerationToken({
		expectedHash: row.bodyGenerationTokenHash,
		token,
		tokenExpiresAt: row.bodyGenerationTokenExpiresAt,
	});
	if (!accepted) return "invalid_token";

	try {
		await markTediRuntimeBodyGenerationReady(db, {
			tediId: tedi.id,
			generationId,
			externalId: tedi.isolateAgentId,
			at: new Date().toISOString(),
		});
		return null;
	} catch {
		return "store_write_failed";
	}
}

export async function resolveTedi(
	env: Cloudflare.Env,
	slug: string,
	/** An operator's schedule call also reaches a paused tedi. */
	reachPaused = false,
): Promise<ResolvedTedi | null> {
	const tedi = await readRuntimeReplicaFirst(env, (db) =>
		getTediRuntimeRouteBySlug(db, slug),
	);
	if (!tedi) return null;
	if (tedi.status === "paused" && !reachPaused) return null;
	return {
		id: tedi.id,
		slug: tedi.slug,
		orgId: tedi.organizationId ?? null,
		isolateAgentId: tedi.isolateAgentId ?? tedi.slug,
		organizationDescopeTenantId: tedi.organizationDescopeTenantId ?? null,
		descopeMcpResourceId: tedi.descopeMcpResourceId ?? null,
	};
}
