import {
	verifyAppCallGrant,
	type verifyWorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import type {
	OsOutputRow,
	OsOutputRevisionRow,
} from "@tedix/db/tenant-store/outputs-schema";

/** The narrow workspace-object read the host's binding carries; nothing else of the object is reachable. */
export interface WorkspaceOutputRead {
	readCurrentOutput(
		scope: { organizationId: string; workspaceId: string },
		outputId: string,
	): Promise<
		{ output: OsOutputRow; revision: OsOutputRevisionRow } | undefined
	>;
}

export interface WorkspaceAppOutputReadEnv extends CoreStoreEnv {
	DB: D1Database;
	SECRETS_MASTER_KEY: string;
	/** Bound by the ops overlay when the canonical read entrypoint is live; absent keeps the API path. */
	WORKSPACE_OUTPUT_READ?: WorkspaceOutputRead;
}

type AppSession = Awaited<ReturnType<typeof verifyWorkspaceAppSession>> & {
	callGrant?: string;
};

function parseAccessEnvelope(value: string | null) {
	if (value === null) return null;
	try {
		const parsed = OsDerivedAccessEnvelopeSchema.safeParse(JSON.parse(value));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * Serve a member app's `outputs.read` beside the host when the call's signed
 * grant vouches for the workspace access the API checked moments ago: the
 * grant is verified again, the slot's resource and the output's state are
 * re-read from core, and the canonical hydrated revision comes straight from
 * the owning workspace object — skipping the API capability hop. Any shape
 * the API would refuse or check differently — a guest or draft session, an
 * absent or mismatched grant, a missing slot, an archived file, or an access
 * envelope still naming sources — returns undefined so the caller runs the
 * unchanged API path, which produces the same result or refusal.
 */
export async function readWorkspaceAppOutput(
	env: WorkspaceAppOutputReadEnv,
	session: AppSession,
	slot: string,
): Promise<
	| {
			output: OsOutputRow;
			revision: OsOutputRevisionRow & { content: unknown };
	  }
	| undefined
> {
	const binding = env.WORKSPACE_OUTPUT_READ;
	if (
		!binding ||
		!session.callGrant ||
		session.proposalId ||
		!session.actorUserId ||
		// Share sessions re-check their link's liveness on every API call.
		session.principal.kind === "share_session"
	)
		return undefined;
	const checked = await verifyAppCallGrant(
		env.SECRETS_MASTER_KEY,
		session.callGrant,
		session.sessionId,
	);
	if (
		!checked ||
		(!session.previewId && checked.revisionId !== session.revisionId)
	)
		return undefined;
	if (
		!appRuntimePermission({
			role: checked.role,
			grants: session.grants,
			operation: "outputs.read",
			slot,
		}).allowed
	)
		return undefined;
	const scope = {
		organizationId: session.organizationId,
		workspaceId: session.workspaceId,
	};
	const db = coreQueryDb(env);
	const resources = await listOsWorkspaceResources(db, {
		...scope,
		status: "active",
		limit: 200,
	});
	const resource = resources.find((row) => row.slot === slot);
	if (
		!resource ||
		resource.providerId !== "tedix" ||
		resource.resourceType !== "output"
	)
		return undefined;
	const current = await binding.readCurrentOutput(
		scope,
		resource.providerResourceId,
	);
	if (!current) return undefined;
	const { output, revision } = current;
	if (
		output.workspaceId !== scope.workspaceId ||
		output.status !== "active" ||
		!output.currentRevisionId ||
		revision.outputId !== output.id
	)
		return undefined;
	// The API records the read before its source checks; keep that order.
	await markRowsRead(db, scope.organizationId, "output", [output.id]);
	const envelope = parseAccessEnvelope(revision.accessEnvelope);
	// An envelope still naming sources needs the API's live resource and
	// consent checks; only a source-free read completes here.
	if (!envelope || envelope.sources.length !== 0) return undefined;
	try {
		return {
			output,
			revision: { ...revision, content: JSON.parse(revision.content) },
		};
	} catch {
		return undefined;
	}
}
