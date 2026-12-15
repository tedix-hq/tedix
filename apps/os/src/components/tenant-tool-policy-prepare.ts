import {
	PrepareTenantToolPolicyInputSchema,
	type MachinePolicyInventory,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import { osApi } from "@/lib/api";

/**
 * Asks the gateway to prepare a reviewable identity for a tool rule: an agent's
 * internal action, a machine verification, or a person's account check.
 */
export async function prepareTenantToolPolicy({
	rootAppId,
	mountedToolId,
	exampleArgs,
	nativeRule,
	selectedMachine,
	machineProofId,
	machineScope,
	profileId,
}: {
	rootAppId: string;
	mountedToolId: string;
	exampleArgs: string;
	nativeRule: boolean;
	selectedMachine: MachinePolicyInventory["items"][number] | undefined;
	machineProofId: string;
	machineScope: "session" | "principal";
	profileId: string;
}) {
	const input = PrepareTenantToolPolicyInputSchema.parse({
		rootAppId,
		mountedToolId,
		exampleArgs: JSON.parse(exampleArgs),
	});
	if (nativeRule) {
		if (!selectedMachine) throw new Error("Choose an active machine session.");
		return osApi.mcpGovernance.prepareNativeRpcPolicy({
			...input,
			principalId: selectedMachine.principalId,
			sessionId: selectedMachine.sessionId,
			clientRecordId: selectedMachine.clientRecordId,
		});
	}
	if (machineProofId)
		return osApi.mcpGovernance.prepareMachineTenantToolPolicy({
			profileId,
			resultReceiptId: machineProofId,
			subjectScope: machineScope,
			exampleArgs: input.exampleArgs,
		});
	if (!profileId) throw new Error("Choose a reviewed account profile.");
	const proof = await osApi.mcpGovernance.probeProviderIdentityProfile({
		profileId,
		exampleArgs: input.exampleArgs,
	});
	const prepared = await osApi.mcpGovernance.prepareHybridTenantToolPolicy({
		profileId,
		resultReceiptId: proof.resultReceiptId,
		exampleArgs: input.exampleArgs,
	});
	return { ...prepared, credentialSummary: proof.credentialSummary };
}

export type PreparedTenantToolPolicy = Awaited<
	ReturnType<typeof prepareTenantToolPolicy>
>;
