import { ORPCError } from "@orpc/server";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { OsDerivedResourceAccess } from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { OsWorkspaceResourceSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getPersonalResourceDelegation } from "@tedix/db/queries/personal-resource-delegations";
import { getTediOrganizationId } from "@tedix/db/queries/tedi-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { resolveGadgetExecutable } from "../../services/os-gadget-execution-preflight";
import { resolveWorkspaceResourceAvailability } from "../../services/os-workspace-resource-availability";
import { validatePersonalRunSources } from "../../services/personal-resource-delegation-run";
import { personalDelegationSource } from "../../services/personal-resource-delegation-source";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { queryDb } from "./workspace-request-context";

function parseStoredJson(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

export async function resolveGadgetRunPreflight(
	context: BaseContext,
	gadget: {
		organizationId: string;
		workspaceId: string;
		currentRevisionId: string | null;
		status: string;
	},
	input: {
		tediId: string;
		workItemId?: string;
		capabilities?: string[];
		resourceDelegationIds: string[];
	},
) {
	const orgId = gadget.organizationId;
	const db = queryDb(context);
	const tediOrganizationId = await getTediOrganizationId(
		context.db,
		input.tediId,
	);
	if (tediOrganizationId !== orgId) {
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	}
	if (input.workItemId) {
		const workItem = await getWorkItemById(context.db, input.workItemId, orgId);
		if (!workItem) {
			throw createError(ErrorCodes.NOT_FOUND, "Work Item not found");
		}
	}

	const reasons: string[] = [];
	if (gadget.status !== "active") {
		reasons.push("app is archived");
	}
	const revision = gadget.currentRevisionId
		? await getOsGadgetRevision(db, {
				organizationId: orgId,
				revisionId: gadget.currentRevisionId,
			})
		: undefined;
	const parsedManifest = revision
		? OsGadgetManifestSchema.safeParse(parseStoredJson(revision.manifest))
		: undefined;
	const manifest = parsedManifest?.data;
	if (!parsedManifest) {
		reasons.push("app has no revision to run");
	} else if (!parsedManifest.success) {
		reasons.push("app revision manifest is invalid");
	}
	const declared = manifest?.capabilities ?? [];
	const requested = input.capabilities ?? declared;
	for (const capability of new Set(requested)) {
		if (!declared.includes(capability)) {
			reasons.push(`undeclared capability: ${capability}`);
		}
	}
	const declaredResourceGrants = manifest?.resourceGrants ?? [];
	const executable = manifest
		? await resolveGadgetExecutable(context, orgId, manifest)
		: "App has no executable revision";
	const grantedResources: Array<
		OsDerivedResourceAccess & { slot: string; name: string }
	> = [];
	if (declaredResourceGrants.length > 0) {
		const resources = await listOsWorkspaceResources(db, {
			organizationId: orgId,
			workspaceId: gadget.workspaceId,
			status: "active",
			limit: 200,
		});
		const resourcesBySlot = new Map(
			resources
				.filter((resource) => resource.slot)
				.map((resource) => [resource.slot, resource]),
		);
		let personalDelegationRows:
			| Promise<Awaited<ReturnType<typeof getPersonalResourceDelegation>>[]>
			| undefined;
		for (const grant of declaredResourceGrants) {
			const resource = resourcesBySlot.get(grant.slot);
			if (!resource) {
				reasons.push(`resource slot ${grant.slot} has no active selection`);
				continue;
			}
			const scopes = OsWorkspaceResourceSchema.shape.requiredScopes.safeParse(
				parseStoredJson(resource.requiredScopes),
			);
			if (!scopes.success) {
				reasons.push(`resource slot ${grant.slot} has invalid scopes`);
				continue;
			}
			if (resource.connectionScope === "user") {
				try {
					if (typeof executable === "string")
						throw baseErrorConstructors.BAD_REQUEST({ message: executable });
					personalDelegationRows ??= Promise.all(
						input.resourceDelegationIds.map((id) =>
							getPersonalResourceDelegation(context.db, {
								organizationId: orgId,
								id,
							}),
						),
					);
					const rows = await personalDelegationRows;
					const matching = rows.filter(
						(row) =>
							row?.resourceId === resource.id &&
							row.workspaceId === resource.workspaceId &&
							row.tediId === input.tediId &&
							row.skillId === executable.skill.id,
					);
					if (
						matching.length !== 1 ||
						!matching[0] ||
						grant.operations.some(
							(operation) => !matching[0]!.operations.includes(operation),
						)
					)
						throw baseErrorConstructors.BAD_REQUEST({
							message:
								"Select exactly one valid personal resource consent covering this app grant",
						});
					const source = {
						...personalDelegationSource(matching[0]),
						operations: grant.operations,
					};
					await validatePersonalRunSources(context, {
						tediId: input.tediId,
						skillId: executable.skill.id,
						resourceAccessEnvelope: { version: 1, sources: [source] },
					});
					grantedResources.push({
						...source,
						slot: grant.slot,
						name: resource.name,
					});
				} catch (error) {
					if (error instanceof ORPCError) {
						reasons.push(`resource slot ${grant.slot}: ${error.message}`);
					} else {
						reasons.push(
							`resource slot ${grant.slot}: personal consent could not be checked`,
						);
						console.error("Failed to check app run personal consent", {
							exception: safeExceptionTopology(error),
						});
					}
				}
				continue;
			}
			const availability = await resolveWorkspaceResourceAvailability(context, {
				...resource,
				requiredScopes: scopes.data,
			});
			if (availability.status !== "available") {
				reasons.push(
					`resource slot ${grant.slot} is unavailable: ${availability.status}`,
				);
				continue;
			}
			grantedResources.push({
				workspaceResourceId: resource.id,
				workspaceId: resource.workspaceId,
				slot: grant.slot,
				providerId: resource.providerId,
				connectionScope: "tenant",
				requiredScopes: scopes.data,
				resourceType: resource.resourceType,
				providerResourceId: resource.providerResourceId,
				name: resource.name,
				operations: grant.operations,
			});
		}
	}
	return {
		revision,
		manifest,
		requested,
		executable,
		grantedResources,
		reasons,
	};
}
