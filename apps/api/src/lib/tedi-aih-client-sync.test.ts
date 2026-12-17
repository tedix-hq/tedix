import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ loadByUserId: vi.fn() }));

vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({
		management: { user: { loadByUserId: mocks.loadByUserId } },
	}),
}));

import { attestTediDescopeSubject } from "./tedi-aih-client-sync";

beforeEach(() => {
	vi.clearAllMocks();
});

it("fails closed when the live Descope subject does not match the tedi", async () => {
	mocks.loadByUserId.mockResolvedValue({
		ok: true,
		data: {
			userId: "U-reviewer",
			loginIds: ["someone-else"],
			customAttributes: { tediId: "different", entityType: "human" },
		},
	});

	const result = await attestTediDescopeSubject(
		{
			DESCOPE_PROJECT_ID: "P-test",
			DESCOPE_MANAGEMENT_KEY: "K-test",
		},
		{
			id: "5eed0039-0000-4000-8000-000000000039",
			name: "Code Reviewer",
			slug: "code-reviewer",
			descopeUserId: "U-reviewer",
		},
	);

	expect(result).toMatchObject({
		verified: false,
		loginIdPresent: false,
		entityTypeMatches: false,
		tediIdMatches: false,
	});
});
