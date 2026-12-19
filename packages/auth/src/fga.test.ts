import { describe, expect, it, vi } from "vite-plus/test";
import {
	AppAssignmentCheckUnavailableError,
	getAppObservers,
	getAppOperators,
	getAssignedAppRoles,
	getAssignedAppRolesOrThrow,
	getOperableApps,
} from "./fga";
import { deleteAppRelation } from "./fga-app-access";

type Resp = { ok: boolean; data?: unknown; error?: unknown };

function checkClientReturning(resp: Resp) {
	return {
		management: {
			fga: { check: async () => resp },
		},
	} as never;
}

describe("app assignment checks", () => {
	it("cannot use observer authority as operator authority", async () => {
		const client = checkClientReturning({
			ok: true,
			data: [
				{
					allowed: true,
					tuple: { resource: "app-a", target: "user-a", relation: "observer" },
				},
			],
		});
		await expect(getOperableApps(client, "user-a", ["app-a"])).resolves.toEqual(
			[],
		);
		await expect(getAppOperators(client, "app-a", ["user-a"])).resolves.toEqual(
			[],
		);
		await expect(
			getAssignedAppRoles(client, "user-a", ["app-a"]),
		).resolves.toEqual({ "app-a": "observer" });
		await expect(getAppObservers(client, "app-a", ["user-a"])).resolves.toEqual(
			["user-a"],
		);
	});

	it("denies a failed provider check and logs an operator signal without identities", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const client = checkClientReturning({
				ok: false,
				error: {
					errorCode: "E429",
					errorDescription: "private provider detail",
				},
			});
			await expect(
				getOperableApps(client, "private-user", ["private-app"]),
			).resolves.toEqual([]);
			await expect(
				getAssignedAppRoles(client, "private-user", ["private-app"]),
			).resolves.toEqual({});
			await expect(
				getAppOperators(client, "private-app", ["private-user"]),
			).resolves.toEqual([]);
			await expect(
				getAppObservers(client, "private-app", ["private-user"]),
			).resolves.toEqual([]);
			expect(log).toHaveBeenCalledTimes(4);
			for (const [index, operation] of [
				"getOperableApps",
				"getAssignedAppRoles",
				"getAppOperators",
				"getAppObservers",
			].entries()) {
				expect(log.mock.calls[index]).toEqual([
					"[FGA] App assignment check unavailable",
					{ operation, reason: "provider_failure", providerCode: "E429" },
				]);
			}
			expect(JSON.stringify(log.mock.calls)).not.toMatch(
				/private-user|private-app|private provider detail/,
			);
		} finally {
			log.mockRestore();
		}
	});

	it("reports an unavailable check as retryable for callers that must not read it as no grants", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const throwing = {
				management: {
					fga: {
						check: async () => {
							throw new SyntaxError("Unexpected token '<'");
						},
					},
				},
			} as never;
			await expect(
				getAssignedAppRolesOrThrow(throwing, "user-a", ["app-a"]),
			).rejects.toBeInstanceOf(AppAssignmentCheckUnavailableError);
			await expect(
				getAssignedAppRolesOrThrow(
					checkClientReturning({ ok: false }),
					"user-a",
					["app-a"],
				),
			).rejects.toBeInstanceOf(AppAssignmentCheckUnavailableError);
		} finally {
			log.mockRestore();
		}
	});
});

describe("deleteAppRelation", () => {
	it("deletes only the exact relation requested", async () => {
		let received: unknown;
		const client = {
			management: {
				fga: {
					deleteRelations: async (relations: unknown) => {
						received = relations;
						return { ok: true };
					},
				},
			},
		} as never;

		await deleteAppRelation(client, "user-1", "app-1", "operator");
		expect(received).toEqual([
			{
				resource: "app-1",
				resourceType: "app",
				relation: "operator",
				target: "user-1",
				targetType: "user",
			},
		]);
	});
});
