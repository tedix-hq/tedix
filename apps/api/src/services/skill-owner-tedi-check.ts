import type { DbClient } from "@tedix/db/client";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import type { SkillValidationIssue } from "@tedix/db/queries/cognitive/skill-validation";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { pickUnifiedGateway } from "@tedix/db/utils/unified-gateway";
import { skillManifestNamespaces, tediNamespaceCheck } from "./skill-tedi-move";

export async function skillGatewayIssue(
	db: DbClient,
	input: {
		organizationId: string;
		namespaces: readonly string[];
		tediId: string;
	},
): Promise<string | null> {
	if (!input.namespaces.includes("tedi")) return null;
	const [owner, orgApps] = await Promise.all([
		getTediByIdForOrganization(db, input.tediId, input.organizationId),
		getAppsByOrganization(db, input.organizationId),
	]);
	if (!owner)
		return "The agent assigned to this skill could not be found. Choose an agent from this organization in the skill’s settings.";
	const check = tediNamespaceCheck({
		namespaces: input.namespaces,
		gateway: pickUnifiedGateway(orgApps),
		target: owner,
	});
	return check.status === "fail" ? check.detail : null;
}

export async function ownerTediNamespaceIssues(
	db: DbClient,
	input: {
		organizationId: string;
		content: string;
		ownerTediId: string | null;
	},
): Promise<SkillValidationIssue[]> {
	if (!input.ownerTediId) return [];
	const message = await skillGatewayIssue(db, {
		organizationId: input.organizationId,
		tediId: input.ownerTediId,
		namespaces: skillManifestNamespaces(input.content),
	});
	return message
		? [
				{
					code: "SKILL_OWNER_TEDI_UNRESOLVED",
					message,
					path: "capabilities.mcp.tedi",
				},
			]
		: [];
}
