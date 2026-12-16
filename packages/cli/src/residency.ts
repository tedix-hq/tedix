import {
	DataResidencyPolicySchema,
	ResidencyProviderSchema,
} from "@tedix/api-contract/schemas/data-residency";
import { errorText } from "./format-trace-inspect";
import {
	type GatewayProjectionClient,
	readGatewayProjection,
} from "./gateway-projection";
import { parseServerResponse } from "./server-response";

export function residencyUsage(): string {
	return [
		"tedix residency — read model data residency settings",
		"",
		"  tedix residency show [--json]",
		"        Show the selected organization's setting.",
		"  tedix residency providers [--json]",
		"        List the provider catalog. Requires platform admin access.",
	].join("\n");
}

export async function runResidencyCommand(ctx: {
	client: GatewayProjectionClient;
	json: boolean;
	positionals: string[];
}): Promise<number> {
	const [verb] = ctx.positionals;
	if (
		ctx.positionals.length !== 1 ||
		(verb !== "show" && verb !== "providers")
	) {
		console.error(residencyUsage());
		return 2;
	}

	try {
		if (verb === "show") {
			const policy = parseServerResponse(
				DataResidencyPolicySchema,
				await readGatewayProjection(
					ctx.client,
					"organizations.get_data_residency",
					{},
				),
				"The residency show response",
			);
			console.log(
				ctx.json
					? JSON.stringify(policy, null, 2)
					: `Model data residency: ${policy.mode === "eu" ? "EU only" : "Unrestricted"}`,
			);
		} else {
			const providers = parseServerResponse(
				ResidencyProviderSchema.array(),
				await readGatewayProjection(
					ctx.client,
					"platform.list_residency_provider_catalog",
					{},
				),
				"The residency providers response",
			);
			console.log(
				ctx.json
					? JSON.stringify(providers, null, 2)
					: providers
							.map(
								(entry) =>
									`${entry.memberKey} (revision ${entry.revision})  ${entry.execution.provider}  ${entry.jurisdiction}  ${entry.enabled ? "enabled" : "disabled"}`,
							)
							.join("\n") || "No residency providers in the catalog.",
			);
		}
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 1;
	}
}
