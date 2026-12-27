import { createRouterClient } from "@orpc/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { userContext } from "../test-context";
import { waitlistContractRouter } from "./waitlist";

const descopeFailure = {
	ok: false,
	error: { errorMessage: "Descope is unavailable" },
};

const descope = vi.hoisted(() => ({
	search: vi.fn(),
	load: vi.fn(),
	updateCustomAttribute: vi.fn(),
}));

vi.mock("@tedix/auth/client", async (original) => ({
	...(await original<typeof import("@tedix/auth/client")>()),
	getManagementClient: () => ({ management: { user: descope } }),
}));

beforeEach(() => {
	vi.resetAllMocks();
	descope.search.mockResolvedValue(descopeFailure);
	descope.load.mockImplementation(async (loginId: string) => ({
		ok: true,
		data: { userId: "user-1", loginIds: [loginId] },
	}));
	descope.updateCustomAttribute.mockResolvedValue(descopeFailure);
});

function waitlistClient(managementKey?: string) {
	const context = userContext({
		organizationId: null,
		roles: ["platform-admin"],
	});
	return createRouterClient(waitlistContractRouter, {
		context: {
			...context,
			env: {
				...context.env,
				TEDIX_FLEET_AUTHORITY_MODE: "co-located",
				CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
				DB: {} as D1Database,
				DESCOPE_MANAGEMENT_KEY: managementKey,
			},
		},
	});
}

it("returns BAD_GATEWAY when Descope waitlist search fails", async () => {
	await expect(waitlistClient("test-key").list({})).rejects.toMatchObject({
		code: "BAD_GATEWAY",
		message: descopeFailure.error.errorMessage,
	});
});

it("returns BAD_GATEWAY when Descope rejects a waitlist status update", async () => {
	const loginId = "user@example.test";
	descope.load.mockResolvedValue({
		ok: true,
		data: {
			userId: "user-1",
			loginIds: [loginId],
			customAttributes: { waitlistStatus: "pending" },
		},
	});
	const client = waitlistClient("test-key");
	await expect(
		client.updateWaitlistStatus({ loginId, status: "approved" }),
	).rejects.toMatchObject({
		code: "BAD_GATEWAY",
		message: descopeFailure.error.errorMessage,
	});
	await expect(client.getWaitlistStatus({ loginId })).resolves.toMatchObject({
		waitlistStatus: "pending",
	});
});

it("returns INTERNAL_SERVER_ERROR when the Descope key is missing", async () => {
	await expect(waitlistClient().list({})).rejects.toMatchObject({
		code: "INTERNAL_SERVER_ERROR",
		message: expect.stringContaining("DESCOPE_MANAGEMENT_KEY not configured"),
	});
});

it("filters stored pending applications before paging and keeps the full count", async () => {
	const users = [
		{
			userId: "returning-incomplete",
			customAttributes: { waitlistStatus: "" },
		},
		{ userId: "invited-tedi", status: "invited" },
		{ userId: "latest", customAttributes: { waitlistStatus: "pending" } },
		{ userId: "approved", customAttributes: { waitlistStatus: "approved" } },
		{ userId: "earlier", customAttributes: { waitlistStatus: "pending" } },
	];
	descope.search.mockImplementation(
		async ({ limit, page, customAttributes }) => {
			const matches = users.filter(
				(user) =>
					user.customAttributes?.waitlistStatus ===
					customAttributes.waitlistStatus,
			);
			return {
				ok: true,
				data: {
					users: matches.slice(page * limit, (page + 1) * limit),
					total: matches.length,
				},
			};
		},
	);

	const client = waitlistClient("test-key");
	for (const [page, userId] of ["latest", "earlier"].entries()) {
		await expect(
			client.list({ status: "pending", limit: 1, page }),
		).resolves.toMatchObject({
			page,
			total: 2,
			users: [{ userId, waitlistStatus: "pending" }],
		});
	}
	await expect(
		client.list({ status: "pending", limit: 1, page: 2 }),
	).resolves.toMatchObject({ users: [], total: 2 });
});

it("accepts an empty pending queue when Descope omits the empty row array", async () => {
	descope.search.mockResolvedValue({ ok: true, data: { total: 0 } });
	await expect(
		waitlistClient("test-key").list({ status: "pending" }),
	).resolves.toMatchObject({
		users: [],
		total: 0,
	});
});

it.each([
	{
		users: [
			{ userId: "pending", customAttributes: { waitlistStatus: "pending" } },
		],
	},
	{ users: [{ userId: "blank" }], total: 1 },
	{ users: [], total: 2 },
])(
	"rejects a pending page without trustworthy status and pagination data",
	async (data) => {
		descope.search.mockResolvedValue({ ok: true, data });
		await expect(
			waitlistClient("test-key").list({ status: "pending" }),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
	},
);

it.each([
	{ status: "enabled", phone: "", waitlistStatus: "" },
	{ status: "invited", waitlistStatus: undefined },
	{ status: "enabled", waitlistStatus: "approved" },
	{ status: "enabled", waitlistStatus: "rejected" },
])(
	"does not promote a blank or decided account to pending (%j)",
	async ({ waitlistStatus, ...profile }) => {
		const loginId = "user@example.test";
		descope.load.mockResolvedValue({
			ok: true,
			data: {
				userId: "user-1",
				loginIds: [loginId],
				...profile,
				customAttributes: { waitlistStatus },
			},
		});
		const client = waitlistClient("test-key");
		await expect(client.getWaitlistStatus({ loginId })).resolves.toMatchObject({
			waitlistStatus: waitlistStatus || "unset",
		});
		await expect(
			client.updateWaitlistStatus({ loginId, status: "pending" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(descope.updateCustomAttribute).not.toHaveBeenCalled();
	},
);

it.each(["approved", "rejected"])(
	"a pending retry cannot erase a concurrent %s decision",
	async (decision) => {
		const loginId = "user@example.test";
		const user = {
			userId: "user-1",
			loginIds: [loginId],
			customAttributes: { waitlistStatus: "pending" },
		};
		descope.load
			.mockImplementationOnce(async () => {
				const snapshot = structuredClone(user);
				user.customAttributes.waitlistStatus = decision;
				return { ok: true, data: snapshot };
			})
			.mockResolvedValue({ ok: true, data: user });

		const client = waitlistClient("test-key");
		await expect(
			client.updateWaitlistStatus({ loginId, status: "pending" }),
		).resolves.toMatchObject({
			previousStatus: "pending",
		});
		await expect(
			client.updateWaitlistStatus({ loginId, status: "pending" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(descope.updateCustomAttribute).not.toHaveBeenCalled();
		expect(user.customAttributes.waitlistStatus).toBe(decision);
	},
);
