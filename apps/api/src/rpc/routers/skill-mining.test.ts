import { createRouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { skillsMineCandidates, skillsProposeWorkshop } from "./skill-mining";

function workshop(tediId?: string) {
	const tedis = [
		{
			id: "foreign-tedi",
			organizationId: "org-2",
			status: "active",
			retiredAt: null,
		},
		{
			id: "local-tedi",
			organizationId: "org-1",
			status: "active",
			retiredAt: null,
		},
		{
			id: "retired-tedi",
			organizationId: "org-1",
			status: "active",
			retiredAt: "2026-01-01T00:00:00Z",
		},
	];
	return createRouterClient(
		{
			proposeWorkshop: skillsProposeWorkshop,
			mineCandidates: skillsMineCandidates,
		},
		{
			context: {
				...(!tediId && {
					authType: "apikey",
					apiKey: { id: "key-1", name: "test", scopes: ["tedis:write"] },
				}),
				organizationId: "org-1",
				db: {
					query: {
						tedis: {
							findFirst: async ({ where }: { where: Record<string, string> }) =>
								tedis.find((tedi) =>
									Object.entries(where).every(
										([key, value]) => tedi[key as keyof typeof tedi] === value,
									),
								),
						},
					},
				},
				env: { ENVIRONMENT: "test" },
				headers: new Headers(
					tediId
						? {
								"X-Service-Binding": "true",
								"X-Tedix-Tedi-Id": tediId,
								"X-Tedix-Tedi-Scopes": "tedis:write",
							}
						: undefined,
				),
				rateLimiter: { limit: async () => ({ success: true }) },
			} as unknown as BaseContext,
		},
	);
}

const proposal = { title: "Review an invoice", content: "# Review an invoice" };

describe("Skill Workshop tedi scope", () => {
	it.each(["foreign-tedi", "retired-tedi"])(
		"returns NOT_FOUND for %s in both entry points",
		async (tediId) => {
			const client = workshop();
			await expect(
				client.proposeWorkshop({ ...proposal, tediId }),
			).rejects.toMatchObject({ code: "NOT_FOUND", message: "Tedi not found" });
			await expect(client.mineCandidates({ tediId })).rejects.toMatchObject({
				code: "NOT_FOUND",
				message: "Tedi not found",
			});
		},
	);

	it("rejects targeting another active tedi in the same organization", async () => {
		const client = workshop("caller-tedi");
		const tediId = "local-tedi";
		const error = {
			code: "FORBIDDEN",
			message: "A tedi can only use Skill Workshop for itself",
		};
		await expect(
			client.proposeWorkshop({ ...proposal, tediId }),
		).rejects.toMatchObject(error);
		await expect(
			client.mineCandidates({ tediId, dryRun: true }),
		).rejects.toMatchObject(error);
	});
});
