import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	ListInboundClientInventoryInputSchema,
	ListInboundClientInventoryResultSchema,
	ListMcpAuthorizationsInputSchema,
	ListMcpAuthorizationsResultSchema,
	ListMcpSignInsInputSchema,
	ListMcpSignInsResultSchema,
	ListOrganizationMcpSignInsInputSchema,
	ListOrganizationMcpSignInsResultSchema,
	RevokeMcpSignInInputSchema,
	RevokeOrganizationMcpSignInInputSchema,
	DisableMcpAuthorizationInputSchema,
	HumanMcpConsentRevisionSchema,
	HumanMcpConsentOptionsSchema,
	RevokeHumanMcpConsentInputSchema,
	RevokeMcpInstallationInputSchema,
	RevokeMcpInstallationResultSchema,
	StageHumanMcpConsentInputSchema,
	VerifyHumanMcpGrantInputSchema,
	VerifyHumanMcpGrantResultSchema,
} from "../schemas/mcp-grant";

export const organizationMcpGrantProcedures = {
	listMcpAuthorizations: oc
		.route({ method: "GET" })
		.route({
			mcp: { requireToolBinding: true, scopeTool: "list_mcp_authorizations" },
			summary: "List your Connect authorizations",
		})
		.input(ListMcpAuthorizationsInputSchema)
		.output(ListMcpAuthorizationsResultSchema),
	listInboundClientInventory: oc
		.route({ method: "GET" })
		.route({
			summary: "List the OAuth clients connected to an organization",
			description:
				"Admin or owner read of the outside apps people connected to this organization's MCP servers and the inbound client policy decisions recorded for them, judged against the stored policy.",
			mcp: { audience: "platform" },
		})
		.input(ListInboundClientInventoryInputSchema)
		.output(ListInboundClientInventoryResultSchema),
	disableMcpAuthorization: oc
		.route({ method: "POST" })
		.route({
			summary: "Disable your human MCP access for one resource and client",
			mcp: { audience: "platform" },
		})
		.input(DisableMcpAuthorizationInputSchema)
		.output(HumanMcpConsentRevisionSchema),
	listMcpSignIns: oc
		.route({ method: "GET" })
		.route({
			summary: "List your Tedix sign-ins",
			description:
				"Every live Connect grant revision you hold, labeled with agent, device, organizations, creation and last use.",
			mcp: { scope: "mcp:apps.read" },
		})
		.input(ListMcpSignInsInputSchema)
		.output(ListMcpSignInsResultSchema),
	revokeMcpSignIn: oc
		.route({ method: "POST" })
		.route({
			summary: "Revoke one of your Tedix sign-ins",
			description:
				"Ends exactly one grant revision; your other sign-ins for the same agent client keep working.",
			mcp: { scope: "mcp:apps.write" },
		})
		.input(RevokeMcpSignInInputSchema)
		.output(HumanMcpConsentRevisionSchema),
	listOrganizationMcpSignIns: oc
		.route({ method: "GET" })
		.route({
			summary: "List member Tedix sign-ins for an organization",
			description:
				"Admin or owner read of every live sign-in whose organizations include this one, grouped by member.",
			mcp: { audience: "platform" },
		})
		.input(ListOrganizationMcpSignInsInputSchema)
		.output(ListOrganizationMcpSignInsResultSchema),
	revokeOrganizationMcpSignIn: oc
		.route({ method: "POST" })
		.route({
			summary: "Revoke one member Tedix sign-in for an organization",
			description:
				"Admin or owner ends exactly one grant revision held by a member of this organization.",
			mcp: { audience: "platform" },
		})
		.input(RevokeOrganizationMcpSignInInputSchema)
		.output(HumanMcpConsentRevisionSchema),
	stageMultiOrgMcpConsent: oc
		.route({ method: "POST" })
		.route({
			summary: "Stage a human MCP consent selection",
			description:
				"Authenticated browser decision; verifies the OAuth client and selected organizations, then stores an expiring candidate without replacing current access.",
			mcp: { audience: "platform" },
		})
		.input(StageHumanMcpConsentInputSchema)
		.output(HumanMcpConsentRevisionSchema),
	getMcpConsentOptions: oc
		.route({ method: "GET" })
		.route({
			summary: "Read permission choices for your OAuth consent",
			mcp: { audience: "platform" },
		})
		.input(RevokeHumanMcpConsentInputSchema)
		.output(HumanMcpConsentOptionsSchema),
	revokeMultiOrgMcpConsent: oc
		.route({ method: "POST" })
		.route({
			summary: "Revoke a human MCP consent selection",
			mcp: { audience: "platform" },
		})
		.input(RevokeHumanMcpConsentInputSchema)
		.output(HumanMcpConsentRevisionSchema),
	/** Internal, service-bound recheck before every human MCP call. */
	verifyMultiOrgMcpGrant: oc
		.errors(baseErrors)
		.route({ method: "POST" })
		.route({
			summary: "Verify a current human MCP OAuth grant",
			description:
				"Check live Descope consent, signed selection and membership; atomically activate a matching pending candidate only after verification. Internal service binding only.",
			mcp: { audience: "platform" },
		})
		.input(VerifyHumanMcpGrantInputSchema)
		.output(VerifyHumanMcpGrantResultSchema),

	revokeMcpInstallation: oc
		.route({
			description: "Revoke an organization’s MCP installation.",
			method: "POST",
			mcp: { audience: "platform" },
		})
		.input(RevokeMcpInstallationInputSchema)
		.output(RevokeMcpInstallationResultSchema),
};
