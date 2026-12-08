import { type AdapterContext, euFetch, resolveEuRoute } from "./catalog";

export interface EuEmailMessage {
	from: string | { email: string; name?: string };
	to: string | string[] | { email: string; name?: string }[];
	subject: string;
	text?: string;
	html?: string;
	cc?: unknown;
	bcc?: unknown;
	replyTo?: unknown;
	headers?: Record<string, string>;
}

/**
 * Stand-in for the Email binding: posts the message as JSON to an EU-hosted
 * mail API (`POST /v1/send`, Bearer key). Without an EU email entry `send` throws.
 */
export function createEuEmailBinding(context: AdapterContext) {
	return {
		async send(message: EuEmailMessage): Promise<{ messageId: string }> {
			const route = resolveEuRoute(
				context.catalog,
				"email",
				context.secrets,
				(context.now ?? Date.now)(),
			);
			const response = await euFetch(context, route, "/v1/send", {
				method: "POST",
				headers: {
					authorization: `Bearer ${route.apiKey}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(message),
			});
			if (!response.ok)
				throw new Error(`EU email provider returned HTTP ${response.status}`);
			const data = (await response.json()) as {
				id?: string;
				messageId?: string;
			};
			return { messageId: data.messageId ?? data.id ?? "" };
		},
	};
}
