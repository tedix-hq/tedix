/** Exchange the Worker's own identity for a short-lived Azure token. No key. */
import { z } from "zod";

export interface AzureIdentity {
	tenantId: string;
	clientId: string;
	oidc: { getToken(): Promise<string> };
}

export async function azureTokenRequest(
	identity: AzureIdentity,
	scope: string,
): Promise<[url: string, init: RequestInit]> {
	return [
		`https://login.microsoftonline.com/${identity.tenantId}/oauth2/v2.0/token`,
		{
			method: "POST",
			body: new URLSearchParams({
				grant_type: "client_credentials",
				scope,
				client_id: identity.clientId,
				client_assertion_type:
					"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
				client_assertion: z
					.string()
					.min(1)
					.parse(await identity.oidc.getToken()),
			}),
		},
	];
}

export const azureToken = z.object({
	access_token: z.string().min(1),
	expires_in: z.number().positive().optional(),
});
