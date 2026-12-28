const hangRuns = new Map();

/** Separate local Worker standing in for an unavailable apps/api service. */
export default {
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/fixture-health") {
			return Response.json({ fixture: "api-service" });
		}
		if (url.pathname === "/fixture-hang-state") {
			return Response.json(
				hangRuns.get(url.searchParams.get("runId") ?? "") ?? {
					started: false,
					aborted: false,
				},
			);
		}
		const body = await request
			.clone()
			.json()
			.catch(() => null);
		if (url.pathname === "/v1/slow-hang") {
			const state = { started: true, aborted: false };
			hangRuns.set(body?.runId ?? "default", state);
			await new Promise((resolve) => {
				const keepAlive = setTimeout(resolve, 15_000);
				const onAbort = () => {
					clearTimeout(keepAlive);
					state.aborted = true;
					resolve();
				};
				if (request.signal.aborted) {
					onAbort();
					return;
				}
				request.signal.addEventListener("abort", onAbort, { once: true });
			});
			return Response.json({ ok: true });
		}
		if (
			url.pathname === "/rpc/apps/getBySlugWithTools" &&
			body?.json?.slug === "cancel-fixture"
		) {
			return Response.json({
				json: {
					app: {
						id: "app_cancel_fixture",
						name: "Cancel Fixture",
						slug: "cancel-fixture",
						organizationId: "org_cancel_fixture",
						visibility: "public",
						metadata: {
							mcpConfig: {
								authMode: "public",
								enforcePolicies: false,
							},
						},
					},
					tools: [
						{
							id: "tool_slow_upstream",
							appId: "app_cancel_fixture",
							toolId: "read_slow_upstream",
							toolTypeId: "text",
							title: "Read Slow Upstream",
							description: "Blocks until cancelled",
							authRequired: false,
							writeCapability: "read",
							inputSchema: {
								type: "object",
								properties: {
									runId: { type: "string" },
								},
								required: ["runId"],
							},
							config: {
								transport: "rest",
								endpoint: "slow-hang",
							},
						},
					],
				},
			});
		}
		const orgHeader =
			request.headers.get("x-tedix-organization-id") ??
			request.headers.get("x-organization-id");
		if (
			orgHeader === "org_cancel_fixture" ||
			body?.json?.organizationId === "org_cancel_fixture" ||
			body?.json?.appId === "app_cancel_fixture"
		) {
			if (url.pathname === "/rpc/osTenant/personalAgentSession") {
				return Response.json({ json: { status: "not_configured" } });
			}
			if (url.pathname === "/rpc/mcpGovernance/resolveToolExecutionPolicy") {
				return Response.json({ json: { gateway: null } });
			}
			if (url.pathname.startsWith("/rpc/skills/")) {
				return Response.json({ json: { skills: [], entries: [], total: 0 } });
			}
			return Response.json({ json: { success: true } });
		}
		return Response.json(
			{ code: "SERVICE_UNAVAILABLE", message: "Fixture API unavailable" },
			{ status: 503 },
		);
	},
};
