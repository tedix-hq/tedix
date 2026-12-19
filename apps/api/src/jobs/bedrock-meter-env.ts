import {
	createAwsBedrockUsageReader,
	type BedrockUsageReader,
} from "../lib/aws-bedrock-usage";
import {
	bedrockMeterCredentials,
	type BedrockMeterCredentialsEnv,
} from "../lib/bedrock-meter-config";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";

export interface BedrockUsageMeterEnv
	extends FleetAuthorityEnv, BedrockMeterCredentialsEnv {
	AI_GATEWAY_LLM_ID?: string;
	/** Tedix's own Bedrock account; its rates price other accounts' calls. */
	AWS_BEDROCK_ACCOUNT_ID?: string;
}

export function bedrockUsageReaderFromEnv(
	env: BedrockMeterCredentialsEnv,
): BedrockUsageReader | null {
	const credentials = bedrockMeterCredentials(env);
	return credentials ? createAwsBedrockUsageReader(credentials) : null;
}
