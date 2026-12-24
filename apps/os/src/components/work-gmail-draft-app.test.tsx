import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { canonicalDigest } from "../../../api/src/lib/blueprint-digest";
import WorkGmailDraftApp from "./work-gmail-draft-app";

const fixture = vi.hoisted(() => ({
	role: "admin",
	get: vi.fn(),
	update: vi.fn(),
	inventory: vi.fn(),
	workId: "23fdcc76-e273-4d68-8251-1221336403a1",
	accountId: "9722c270-50f7-43e8-af19-6957ed11f3cc",
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { organization: { id: "org" }, authority: { role: fixture.role } },
	}),
}));
vi.mock("@/components/kumo/link-provider", () => ({
	OsRouterLink: ({ to, children }: { to: string; children: string }) => (
		<a href={to}>{children}</a>
	),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		organizations: { get: fixture.get, update: fixture.update },
		tedis: {
			list: async () => ({
				data: [{ id: "tedi-1", name: "Test tedi" }],
				pagination: { hasMore: false },
			}),
		},
		connections: { getConnectionsOverview: fixture.inventory },
	},
	osWorkListReadApi: {
		workItems: {
			list: async () => ({
				data: [
					{
						id: fixture.workId,
						title: "Mail test",
						executorType: "tedi",
						executorId: "tedi-1",
					},
				],
				pagination: { hasMore: false },
			}),
		},
	},
}));

it("saves the API digest for the exact text and clears the owner setting", async () => {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const cache = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const organization = { id: "org", metadata: {} };
	fixture.get.mockResolvedValue(organization);
	fixture.update.mockImplementation(async ({ metadata }) =>
		Object.assign(organization, { metadata }),
	);
	const inventory = {
		organizationId: "org",
		rows: [],
		verificationComplete: true,
		hasMore: false,
	};
	fixture.inventory.mockResolvedValue(inventory);
	const render = () =>
		act(async () =>
			root.render(
				<QueryClientProvider client={cache}>
					<WorkGmailDraftApp organizationId="org" />
				</QueryClientProvider>,
			),
		);
	const settle = () =>
		act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
	const click = (element: HTMLElement) => act(async () => element.click());
	const button = (label: string) =>
		Array.from(host.querySelectorAll("button")).find(
			(el) => el.textContent === label,
		)!;
	const select = async (index: number, label: string) => {
		await click(
			host.querySelectorAll<HTMLElement>('[role="combobox"]')[index]!,
		);
		await click(
			Array.from(
				document.querySelectorAll<HTMLElement>('[role="option"]'),
			).find((el) => el.textContent === label)!,
		);
	};
	try {
		await render();
		expect(fixture.get).not.toHaveBeenCalled();
		expect(host.textContent).toContain("Only the organization owner");
		fixture.role = "owner";
		await render();
		await settle();
		expect(host.textContent).toContain(
			"There is no named organization Gmail account",
		);
		expect(host.querySelector("a")?.getAttribute("href")).toBe(
			"/admin/connections",
		);
		const row = {
			scope: "tenant",
			provider: { appId: "gmail-fixture" },
			connectionInstanceId: fixture.accountId,
			instanceLabel: "Test mailbox",
			connection: {
				status: "connected",
				scopes: ["https://www.googleapis.com/auth/gmail.compose"],
			},
		};
		fixture.inventory.mockResolvedValue({
			...inventory,
			rows: [row, { ...row, scope: "user", instanceLabel: "Personal mailbox" }],
		});
		await act(async () => {
			await cache.invalidateQueries();
		});
		await settle();
		await select(0, "Mail test");
		await select(2, "Test mailbox");
		const subject = " Café ✉ ";
		const body = 'Line "one"\nLine two\n';
		for (const [tag, text] of [
			['input[data-slot="input"]', subject],
			["textarea", body],
		] as const) {
			const el = host.querySelector(tag)!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					Object.getPrototypeOf(el),
					"value",
				)!.set!.call(el, text);
				el.dispatchEvent(new Event("input", { bubbles: true }));
			});
		}
		expect(button("Save test").disabled, host.textContent ?? "").toBe(false);
		await click(button("Save test"));
		await settle();
		const contentDigest = await canonicalDigest({ subject, body });
		expect(fixture.update.mock.calls[0]?.[0]).toEqual({
			organizationId: "org",
			metadata: {
				workGmailDraft: {
					workItemId: fixture.workId,
					tediId: "tedi-1",
					providerAppId: "gmail-fixture",
					connectionInstanceId: fixture.accountId,
					contentDigest,
				},
			},
		});
		expect(host.textContent).toContain(contentDigest);
		await click(button("Clear test"));
		await settle();
		expect(fixture.update.mock.calls[1]?.[0]).toEqual({
			organizationId: "org",
			metadata: { workGmailDraft: null },
		});
		expect(host.textContent).toContain("No test is set.");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		cache.clear();
	}
});
