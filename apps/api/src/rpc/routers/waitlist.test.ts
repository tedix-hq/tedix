import { createHmac } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { handleDescopeSignupStatus } from "../../webhooks/descope-signup-status";
import { userContext } from "../test-context";
import { waitlistContractRouter } from "./waitlist";

const descopeFailure = {
	ok: false,
	error: { errorMessage: "Descope is unavailable" },
};

const descope = vi.hoisted(() => ({
	search: vi.fn(),
	load: vi.fn(),
	loadByUserId: vi.fn(),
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
			verifiedPhone: true,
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

type TestUser = {
	userId: string;
	createdTime?: number;
	verifiedEmail?: boolean;
	verifiedPhone?: boolean;
	status?: string;
	userTenants?: { tenantId: string }[];
	customAttributes?: Record<string, string>;
};

const submitted = { signupSubmission: "submitted" };

/** Descope user search and load over a mutable directory. */
function directory(users: TestUser[]) {
	descope.search.mockImplementation(
		async ({ limit, page, customAttributes = {}, userIds }) => {
			const matches = users
				.filter(
					(user) =>
						(!userIds || userIds.includes(user.userId)) &&
						Object.entries(customAttributes).every(
							([key, value]) => user.customAttributes?.[key] === value,
						),
				)
				.sort((a, b) => (b.createdTime ?? 0) - (a.createdTime ?? 0));
			return {
				ok: true,
				data: structuredClone({
					users: matches.slice(page * limit, (page + 1) * limit),
					total: matches.length,
				}),
			};
		},
	);
	descope.loadByUserId.mockImplementation(async (userId: string) => {
		const user = users.find((candidate) => candidate.userId === userId);
		return user
			? { ok: true, data: structuredClone(user) }
			: { ok: false, error: { errorCode: "E112102" } };
	});
}

const signupApp = new Hono<{ Bindings: CloudflareEnv }>().post(
	"/webhooks/descope/signup-status",
	handleDescopeSignupStatus,
);

async function confirm(userId: string, signingSecret = "signup-secret") {
	const body = JSON.stringify({ userId });
	const response = await signupApp.request(
		"/webhooks/descope/signup-status",
		{
			method: "POST",
			body,
			headers: {
				"x-descope-webhook-s256": createHmac("sha256", signingSecret)
					.update(body)
					.digest("base64"),
			},
		},
		{
			ENVIRONMENT: "test",
			DESCOPE_WEBHOOK_SECRET: "signup-secret",
			DESCOPE_MANAGEMENT_KEY: "test-key",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
		} as CloudflareEnv,
	);
	return {
		code: response.status,
		body: await response.json().catch(() => null),
	};
}

it("pages every undecided application and confirms exactly those", async () => {
	const applicants: TestUser[] = Array.from({ length: 130 }, (_, index) => ({
		userId: `applicant-${index}`,
		createdTime: 1000 + index * 2,
		verifiedPhone: true,
		customAttributes: { ...submitted, waitlistStatus: "" },
	}));
	// Decided people sit between applicants, across the provider's page boundary.
	const decided: TestUser[] = Array.from({ length: 40 }, (_, index) => ({
		userId: `decided-${index}`,
		createdTime: 1001 + index * 6,
		verifiedPhone: true,
		customAttributes: {
			...submitted,
			waitlistStatus: index % 2 ? "approved" : "rejected",
		},
	}));
	const storedPending: TestUser = {
		userId: "stored-pending",
		createdTime: 1,
		customAttributes: { waitlistStatus: "pending" },
	};
	const notApplicants: TestUser[] = [
		{ userId: "blank", customAttributes: { waitlistStatus: "" } },
		{ userId: "email-only", verifiedEmail: true },
		{ userId: "no-phone", verifiedEmail: true, customAttributes: submitted },
		{ userId: "invited", status: "invited", userTenants: [{ tenantId: "t" }] },
		{
			userId: "tedi-submitted",
			verifiedPhone: true,
			customAttributes: { ...submitted, entityType: "tedi" },
		},
		{
			userId: "tedi-pending",
			customAttributes: { waitlistStatus: "pending", entityType: "tedi" },
		},
	];
	directory([...applicants, ...decided, storedPending, ...notApplicants]);

	const client = waitlistClient("test-key");
	const listed: string[] = [];
	for (let page = 0; page < 4; page++) {
		const result = await client.list({ status: "pending", limit: 50, page });
		expect(result.total).toBe(131);
		expect(result.users.every((row) => row.waitlistStatus === "pending")).toBe(
			true,
		);
		listed.push(...result.users.map((row) => row.userId));
	}
	expect(listed).toEqual([
		...applicants.map((user) => user.userId).reverse(),
		"stored-pending",
	]);

	for (const [userId, status] of [
		["applicant-0", "in_queue"],
		["stored-pending", "in_queue"],
		["decided-0", "rejected"],
		["decided-1", "approved"],
		...notApplicants.map((user) => [user.userId, "not_visible"]),
		["unknown", "not_visible"],
	] as const) {
		expect([userId, await confirm(userId as string)]).toEqual([
			userId,
			{ code: 200, body: { status } },
		]);
	}
	expect(descope.updateCustomAttribute).not.toHaveBeenCalled();
});

it.each(["approved", "rejected"])(
	"confirms a decision (%s) that lands after the queue was read",
	async (decision) => {
		const user = {
			userId: "applicant",
			verifiedPhone: true,
			customAttributes: { ...submitted, waitlistStatus: "" },
		};
		directory([user]);
		const load = descope.loadByUserId.getMockImplementation();
		descope.loadByUserId.mockImplementation(async (userId: string) => {
			user.customAttributes.waitlistStatus = decision;
			return load?.(userId);
		});
		expect(await confirm("applicant")).toEqual({
			code: 200,
			body: { status: decision },
		});
		await expect(
			waitlistClient("test-key").list({ status: "pending" }),
		).resolves.toMatchObject({ users: [], total: 0 });
	},
);

it("refuses a wrongly signed confirmation before reading any user", async () => {
	directory([]);
	expect((await confirm("applicant", "other-secret")).code).toBe(401);
	expect(descope.search).not.toHaveBeenCalled();
	expect(descope.loadByUserId).not.toHaveBeenCalled();
});

it("does not answer the signup flow when Descope fails", async () => {
	expect((await confirm("applicant")).code).toBe(503);
	directory([]);
	descope.loadByUserId.mockResolvedValue(descopeFailure);
	expect((await confirm("applicant")).code).toBe(503);
});

it("refuses a queue whose pages moved while they were read", async () => {
	const users: TestUser[] = Array.from({ length: 150 }, (_, index) => ({
		userId: `applicant-${index}`,
		createdTime: index,
		verifiedPhone: true,
		customAttributes: submitted,
	}));
	directory(users);
	const search = descope.search.getMockImplementation();
	descope.search.mockImplementation(async (request) => {
		if (request.page === 1)
			users.push({
				userId: "newest",
				createdTime: 999,
				verifiedPhone: true,
				customAttributes: submitted,
			});
		return search?.(request);
	});
	await expect(
		waitlistClient("test-key").list({ status: "pending" }),
	).rejects.toMatchObject({ code: "BAD_GATEWAY" });
});

it.each([
	{ who: "an applicant without a phone", profile: {}, allowed: false },
	{
		who: "a stored pending applicant without a phone",
		profile: { customAttributes: { waitlistStatus: "pending" } },
		allowed: false,
	},
	{
		who: "an applicant with a verified phone",
		profile: { verifiedPhone: true, customAttributes: submitted },
		allowed: true,
	},
	{
		who: "an invited member without a phone",
		profile: { status: "invited", userTenants: [{ tenantId: "t" }] },
		allowed: true,
	},
])("approving $who is allowed: $allowed", async ({ profile, allowed }) => {
	const loginId = "user@example.test";
	descope.load.mockResolvedValue({
		ok: true,
		data: { userId: "user-1", loginIds: [loginId], ...profile },
	});
	descope.updateCustomAttribute.mockResolvedValue({ ok: true });
	const client = waitlistClient("test-key");
	const approval = client.updateWaitlistStatus({ loginId, status: "approved" });
	if (allowed) {
		await expect(approval).resolves.toMatchObject({
			user: { waitlistStatus: "approved" },
		});
		return;
	}
	await expect(approval).rejects.toMatchObject({ code: "CONFLICT" });
	expect(descope.updateCustomAttribute).not.toHaveBeenCalled();
	await expect(
		client.updateWaitlistStatus({ loginId, status: "rejected" }),
	).resolves.toMatchObject({ user: { waitlistStatus: "rejected" } });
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
