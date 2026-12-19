/**
 * Generate initial billing.publish_provider_model_rate payloads from reviewed AWS
 * rate evidence. Does not write to the ledger. Start time must be in the future.
 *
 * bun run apps/api/scripts/billing/bedrock-rates.ts \
 *   --account-id <AWS account owning the BYOK key> --effective-from <ISO UTC>
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { bedrockDeploymentScope } from "@tedix/api-contract/schemas/bedrock-normalization";
import { PublishProviderModelRateInputSchema } from "@tedix/api-contract/schemas/provider-model-pricing";
import evidence from "./bedrock-rates.evidence.json";

export function buildBedrockRatePublications(
	account: string,
	effectiveFrom: string,
) {
	if (!/^\d{12}$/.test(account))
		throw new Error("Expected a 12-digit AWS account ID");
	const digest = createHash("sha256")
		.update(
			readFileSync(new URL("./bedrock-rates.evidence.json", import.meta.url)),
		)
		.digest("hex");
	return evidence.models.flatMap((model) => {
		const card = `https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-${model.modelId.replace(".", "-")}.html`;
		const profiles = [
			{ prefix: "global.", price: "global", label: "Global cross-region" },
			{ prefix: "us.", price: "geo", label: "US geographic cross-region" },
			...(model.mantleInRegion
				? [{ prefix: "", price: "geo", label: "In-region Mantle" } as const]
				: []),
		] as const;
		return profiles.flatMap(({ prefix, price, label }) => {
			const modelId = `${prefix}${model.modelId}`;
			const long = model.longContext;
			const band = (
				inputTokenMin: number,
				inputTokenMax: number | null,
				rates: number[],
			) =>
				PublishProviderModelRateInputSchema.parse({
					provider: "aws-bedrock",
					modelId,
					deploymentScope: bedrockDeploymentScope(
						account,
						evidence.region,
						modelId,
					),
					inputTokenMin,
					inputTokenMax,
					effectiveFrom,
					inputMicrousdPerMillion: Math.round(rates[0]! * 1_000_000),
					outputMicrousdPerMillion: Math.round(rates[1]! * 1_000_000),
					cacheReadMicrousdPerMillion: Math.round(rates[2]! * 1_000_000),
					cacheWriteMicrousdPerMillion: Math.round(rates[3]! * 1_000_000),
					currency: "USD",
					evidenceUri: evidence.pricingUrl,
					evidenceDigest: digest,
					verifiedAt: evidence.retrievedAt,
					changeReason: `AWS Bedrock ${label} Standard pricing with five-minute cache writes. Model IDs, region availability and any long-context threshold: ${card}`,
					supersedesRateVersionId: null,
				});
			return [
				band(0, long?.inputTokenMin ?? null, model[price]),
				...(long ? [band(long.inputTokenMin, null, long[price])] : []),
			];
		});
	});
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			"account-id": { type: "string" },
			"effective-from": { type: "string" },
		},
		strict: true,
	});
	if (!values["account-id"] || !values["effective-from"])
		throw new Error("--account-id and --effective-from are required");
	console.log(
		JSON.stringify(
			buildBedrockRatePublications(
				values["account-id"],
				values["effective-from"],
			),
			null,
			"\t",
		),
	);
}
