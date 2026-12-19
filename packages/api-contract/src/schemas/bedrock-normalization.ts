export function bedrockDeploymentScope(
	account: string,
	region: string,
	model: string,
): string {
	return JSON.stringify(["aws-bedrock", account, region, model]);
}

export function bedrockExecutionRegion(identity: {
	providerOrigin: string | null;
}): string {
	return (
		/^https:\/\/bedrock-(?:mantle|runtime)\.([a-z0-9-]+)\./.exec(
			identity.providerOrigin ?? "",
		)?.[1] ?? ""
	);
}

export function normalizeBedrockModel(model: string): string {
	return model.replace(/^aws-bedrock\//, "");
}
