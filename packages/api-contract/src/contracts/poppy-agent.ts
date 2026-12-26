import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	DisconnectPersonalAgentInputSchema,
	DisconnectPersonalAgentResultSchema,
	ListConnectedPersonalAgentsResultSchema,
	PoppyAgentGetInputSchema,
	PoppyAgentIdentityViewSchema,
	PoppyAgentSetEnabledInputSchema,
	PoppyConsentDecisionSchema,
	PoppyConsentPreviewInputSchema,
	PoppyConsentPreviewSchema,
	PoppyConsentResultSchema,
} from "../schemas/poppy-agent";

export const poppyAgentContract = oc
	.route({ tags: ["poppy-agent"], prefix: "/poppy-agent" })
	.errors(baseErrors)
	.router({
		previewConsent: oc
			.route({
				// Poppy consent belongs to the human organization member in Tedix OS.
				mcp: { hidden: true },
			})
			.input(PoppyConsentPreviewInputSchema)
			.output(PoppyConsentPreviewSchema),
		decideConsent: oc
			.route({
				// Poppy consent belongs to the human organization member in Tedix OS.
				mcp: { hidden: true },
			})
			.input(PoppyConsentDecisionSchema)
			.output(PoppyConsentResultSchema),
		listConnected: oc
			.route({
				// Only the person who approved an agent reviews or ends its access.
				mcp: { hidden: true },
			})
			.output(ListConnectedPersonalAgentsResultSchema),
		disconnect: oc
			.route({
				// Only the person who approved an agent reviews or ends its access.
				mcp: { hidden: true },
			})
			.input(DisconnectPersonalAgentInputSchema)
			.output(DisconnectPersonalAgentResultSchema),
		get: oc
			.route({
				method: "POST",
				path: "/get",
				summary: "Read a tedi's Poppy personal-agent identity",
				description:
					"Returns the public identity URLs and enabled state for one tedi. Key material is never returned.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(PoppyAgentGetInputSchema)
			.output(PoppyAgentIdentityViewSchema),
		setEnabled: oc
			.route({
				method: "POST",
				path: "/set-enabled",
				summary: "Turn a tedi's Poppy personal-agent identity on or off",
				description:
					"Enabling generates an ES256 signing key, stores it encrypted in the tedi's secrets, and publishes client metadata plus JWKS at the tedi's stable identity URL. Disabling deletes the key and takes the documents offline.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(PoppyAgentSetEnabledInputSchema)
			.output(PoppyAgentIdentityViewSchema),
	});

export type PoppyAgentContract = typeof poppyAgentContract;
