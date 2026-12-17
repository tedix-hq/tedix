import {
	BEDROCK_USAGE_METER_POLICY_SLUG,
	BedrockUsageMeterPolicySchema,
} from "@tedix/api-contract/schemas/bedrock-usage-meter";
import type { DbClient } from "@tedix/db/client";
import { getActiveSystemPolicyDefinition } from "@tedix/db/queries/control-plane/system-policy";

export interface BedrockMeterCredentialsEnv {
	/** Read-only key for CloudWatch metrics, Cost Explorer and AWS Billing credits. */
	AWS_BEDROCK_METER_ACCESS_KEY_ID?: string;
	AWS_BEDROCK_METER_SECRET_ACCESS_KEY?: string;
}

export function bedrockMeterCredentials(env: BedrockMeterCredentialsEnv) {
	const accessKeyId = env.AWS_BEDROCK_METER_ACCESS_KEY_ID?.trim();
	const secretAccessKey = env.AWS_BEDROCK_METER_SECRET_ACCESS_KEY?.trim();
	return accessKeyId && secretAccessKey
		? { accessKeyId, secretAccessKey }
		: null;
}

export async function loadBedrockUsageMeterPolicy(db: DbClient) {
	const definition = await getActiveSystemPolicyDefinition(
		db,
		BEDROCK_USAGE_METER_POLICY_SLUG,
	);
	const policy = (definition as Record<string, unknown> | null)
		?.bedrockUsageMeter;
	return policy === undefined
		? null
		: BedrockUsageMeterPolicySchema.parse(policy);
}
