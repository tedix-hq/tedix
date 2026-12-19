import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	D1MigrationEvidenceInputSchema,
	D1MigrationEvidenceOutputSchema,
} from "../schemas/d1-migration-evidence";
import {
	PlatformCallCostParityInputSchema,
	PlatformCallCostParityOutputSchema,
} from "../schemas/platform-call-cost-parity";
import {
	OrganizationLogRetentionInputSchema,
	OrganizationLogRetentionOutputSchema,
} from "../schemas/organization-log-retention";
import {
	ProviderModelRateReceiptSchema,
	ReadProviderModelRateReceiptInputSchema,
} from "../schemas/provider-model-pricing";

export const connectionEvidenceProcedures = {
	readD1MigrationEvidence: oc
		.route({
			method: "POST",
			path: "/d1-migration-evidence",

			summary:
				"Read the migration ledgers and pinned EU archive for an admitted Check",
			mcp: { scope: "connections.execute" },
		})
		.input(D1MigrationEvidenceInputSchema)
		.output(D1MigrationEvidenceOutputSchema),

	readPlatformCallCostParity: oc
		.route({
			method: "POST",
			path: "/platform-call-cost-parity",

			summary:
				"Read platform call-cost retention and billing parity for an admitted Check",
			mcp: { fixedScope: "connections.read", scope: "connections.read" },
		})
		.input(PlatformCallCostParityInputSchema)
		.output(PlatformCallCostParityOutputSchema),

	readOrganizationLogRetention: oc
		.route({
			method: "POST",
			path: "/organization-log-retention",

			summary:
				"Read retention verification for the active organization's log store",
			description:
				"Summarizes one UTC record day in the live store and archived-range index. Optionally verifies all bundles and the EU manifest for one completed UTC checkpoint sealing day against the retained checkpoints. An archive day can differ from the record day. No record or checkpoint bodies are returned.",
			mcp: { fixedScope: "connections.read", scope: "connections.read" },
		})
		.input(OrganizationLogRetentionInputSchema)
		.output(OrganizationLogRetentionOutputSchema),

	readProviderModelRateReceipt: oc
		.route({
			method: "POST",
			path: "/provider-model-rate-receipt",

			summary: "Read one published provider rate for an admitted Check",
			description:
				"Returns an allowlisted immutable version, including its token tier and evidence digest. Historical and superseded versions remain readable by exact ID.",
			mcp: { fixedScope: "connections.read", scope: "connections.read" },
		})
		.input(ReadProviderModelRateReceiptInputSchema)
		.output(ProviderModelRateReceiptSchema),
};
