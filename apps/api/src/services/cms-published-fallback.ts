import { cmsSiteHeaders } from "@tedix/worker-kit/request-auth";
/** Invalidate before pausing a site; a D1 failure must never revive it.
 * The CMS builder relays this to the runtime, which owns the fallback store. */
export async function controlCmsPublishedFallback(
	env: Pick<CloudflareEnv, "CMS" | "PLATFORM_SERVICE_TOKEN">,
	slug: string,
	action: "ticket" | "block" | "unblock",
	token: "lifecycle" | "deprovision",
	generation?: string,
): Promise<string | null> {
	const response = await env.CMS.fetch(
		new Request(
			`https://cms.internal/api/internal/deployments/${encodeURIComponent(slug)}/published-fallback`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}`,
					...cmsSiteHeaders(slug),
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ action, token, generation }),
			},
		),
	);
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(
			`CMS published-fallback ${action} returned ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
		);
	}
	const result = (await response.json()) as { generation: string | null };
	return result.generation;
}
