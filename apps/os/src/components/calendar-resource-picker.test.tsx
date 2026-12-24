import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	supportedAccounts: vi.fn(),
	listCalendars: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		calendarCoordinator: {
			supportedAccounts: mocks.supportedAccounts,
			listCalendars: mocks.listCalendars,
		},
	},
}));
import { osQuery } from "@/lib/os-query-options";
import { CalendarResourcePicker } from "./calendar-resource-picker";
const account = {
	adapter: "google" as const,
	providerId: "calendar-provider",
	connectionScope: "user" as const,
	connectionInstanceId: "11111111-1111-4111-8111-111111111111",
	instanceLabel: "Agency account",
	accountSubject: "person@example.test",
};
const calendar = {
	id: "opaque-calendar",
	name: "Agency meetings",
	timeZone: "Europe/Berlin",
	canRead: true,
	canWrite: true,
	ownerEmail: "person@example.test",
	conditionalWrites: true,
};
const accountsOptions = () =>
	osQuery.calendarCoordinator.supportedAccounts.queryOptions({
		input: { scope: "user" },
	});
async function flush() {
	await new Promise((resolve) => setTimeout(resolve, 30));
}
async function mounted(
	run: (ui: {
		node: HTMLDivElement;
		client: QueryClient;
		select: () => Promise<void>;
	}) => Promise<void>,
) {
	mocks.supportedAccounts.mockReset();
	mocks.listCalendars.mockReset();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(accountsOptions().queryKey, [account]);
	const node = document.createElement("div");
	document.body.appendChild(node);
	const root = createRoot(node);
	const select = async () => {
		await act(async () =>
			node
				.querySelector<HTMLButtonElement>(
					'[aria-label="Connected calendar account"]',
				)!
				.click(),
		);
		const option = document.querySelector<HTMLElement>('[role="option"]')!;
		await act(async () => {
			option.click();
			await flush();
		});
		await act(flush);
	};
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<CalendarResourcePicker onSelect={() => {}} />
				</QueryClientProvider>,
			);
			await flush();
		});
		await run({ node, client, select });
	} finally {
		await act(async () => root.unmount());
		client.clear();
		node.remove();
	}
}
function button(node: HTMLElement, label: string) {
	return Array.from(node.querySelectorAll<HTMLButtonElement>("button")).find(
		(b) => b.textContent === label,
	)!;
}

it("rejects a response whose account identity differs from the selected account", async () => {
	await mounted(async ({ node, select }) => {
		mocks.listCalendars.mockResolvedValueOnce({
			account: { ...account, connectionScope: "tenant" },
			calendars: [calendar],
		});
		await select();
		expect(mocks.listCalendars).toHaveBeenCalledOnce();
		expect(button(node, "Choose calendar")).toBeUndefined();
	});
});

it("keeps the account select mounted but locked while cached accounts refetch", async () => {
	await mounted(async ({ node, client }) => {
		mocks.supportedAccounts.mockReturnValueOnce(new Promise(() => {}));
		await act(async () => {
			void client.invalidateQueries({ queryKey: accountsOptions().queryKey });
			await flush();
		});
		expect(
			node.querySelector<HTMLButtonElement>(
				'[aria-label="Connected calendar account"]',
			)!.disabled,
		).toBe(true);
	});
});
