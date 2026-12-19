import { ORPCError } from "@orpc/server";
import { RepositoryObserverConfigSchema } from "@tedix/api-contract/schemas/repository-observer";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import * as observations from "@tedix/db/queries/repository-observations";
import type { BaseContext } from "../rpc/orpc";

export async function observerId(key: string) {
	const bytes = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
	);
	bytes[6] = (bytes[6]! & 15) | 80;
	bytes[8] = (bytes[8]! & 63) | 128;
	const s = [...bytes.slice(0, 16)]
		.map((x) => x.toString(16).padStart(2, "0"))
		.join("");
	return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

export async function observerConfig(
	context: BaseContext,
	orgId: string,
	projectId: string,
) {
	const project = await getProjectByIdForOrganization(
		context.db,
		orgId,
		projectId,
	);
	const parsed = RepositoryObserverConfigSchema.safeParse(
		project?.metadata?.repositoryObserver,
	);
	if (!project || project.status !== "active" || !parsed.success)
		throw new ORPCError("NOT_FOUND", {
			message: "Active repository observer not configured",
		});
	return { project, config: parsed.data };
}

export async function ownedObservation(
	context: BaseContext,
	orgId: string,
	id: string,
) {
	const row = await observations.getRepositoryObservation(
		context.db,
		orgId,
		id,
	);
	if (!row) throw new ORPCError("NOT_FOUND");
	const { config } = await observerConfig(context, orgId, row.projectId!);
	if (context.tediId !== config.ownerTediId)
		throw new ORPCError("FORBIDDEN", {
			message: "Only the configured observer tedi may report or repair",
		});
	return { row, config };
}
