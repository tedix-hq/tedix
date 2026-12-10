import { AwsV4Signer } from "aws4fetch";

/** How long a runner Attempt's Bedrock credentials last (AWS allows 15 minutes to 36 hours). */
export const ATTEMPT_AWS_SESSION_SECONDS = 4 * 60 * 60;

/**
 * Temporary AWS credentials for one Attempt, made from the organization's
 * Bedrock key with STS GetSessionToken. They carry the key's own permissions
 * and expire on their own; the key itself stays in Tedix.
 */
export async function awsSessionCredentials(
	key: { accessKeyId: string; secretAccessKey: string },
	region: string,
	fetchImpl: typeof fetch = fetch,
	durationSeconds = ATTEMPT_AWS_SESSION_SECONDS,
) {
	const body = `Action=GetSessionToken&Version=2011-06-15&DurationSeconds=${durationSeconds}`;
	const signed = await new AwsV4Signer({
		url: `https://sts.${region}.amazonaws.com/`,
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body,
		...key,
		region,
		service: "sts",
	}).sign();
	const response = await fetchImpl(signed.url, {
		method: "POST",
		headers: signed.headers,
		body,
		signal: AbortSignal.timeout(15_000),
	});
	const text = await response.text();
	const field = (name: string) =>
		new RegExp(`<${name}>([^<]+)</${name}>`).exec(text)?.[1];
	const accessKeyId = field("AccessKeyId");
	const secretAccessKey = field("SecretAccessKey");
	const sessionToken = field("SessionToken");
	const expiration = field("Expiration");
	if (
		!response.ok ||
		!accessKeyId ||
		!secretAccessKey ||
		!sessionToken ||
		!expiration ||
		!Number.isFinite(Date.parse(expiration))
	)
		throw new Error(
			`AWS did not issue session credentials: ${response.status} ${field("Message") ?? response.statusText}`,
		);
	return {
		accessKeyId,
		secretAccessKey,
		sessionToken,
		expiresAt: new Date(Date.parse(expiration)).toISOString(),
	};
}
