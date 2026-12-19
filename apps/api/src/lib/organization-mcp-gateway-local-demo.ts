export function isCredentialFreeLocalDemo(env: CloudflareEnv): boolean {
	return (
		env.ENVIRONMENT === "development" &&
		env.DESCOPE_PROJECT_ID === "local-development-disabled" &&
		(
			env as CloudflareEnv & {
				TEDIX_LOCAL_DEMO_ENABLED?: string;
			}
		).TEDIX_LOCAL_DEMO_ENABLED === "true"
	);
}
