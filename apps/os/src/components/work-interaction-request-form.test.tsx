import {
	notifyManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { InteractionRequestForm } from "./work-interaction-request-form";

const { listMembers, listTedis } = vi.hoisted(() => ({
	listMembers: vi.fn(),
	listTedis: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		userSettings: { getContext: async () => ({ organization: { id: "org" } }) },
		workItems: {
			list: async () => ({ data: [] }),
			listCases: async () => ({ data: [] }),
		},
		projects: { getPortfolio: async () => ({ data: [] }) },
		members: { listMembers },
		tedis: { list: listTedis },
		externalAgentIdentity: { listPrincipals: async () => [] },
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it.each(["person", "tedi"])("loads and retries the %s picker", async (kind) => {
	const initialRead = Promise.withResolvers<never>();
	const read = kind === "person" ? listMembers : listTedis;
	const otherRead = kind === "person" ? listTedis : listMembers;
	otherRead.mockReset().mockRejectedValue(new Error("Unrelated read failed"));
	read
		.mockReset()
		.mockReturnValueOnce(initialRead.promise)
		.mockResolvedValue({
			data: [
				{
					id: "recipient",
					userId: "recipient",
					descopeUserId: "recipient-login",
					name: "Jordan",
					status: "active",
				},
			],
		});
	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	notifyManager.setNotifyFunction((callback) => act(callback));
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<InteractionRequestForm open onCreated={vi.fn()} />
				</QueryClientProvider>,
			);
		});
		if (kind === "tedi") {
			const label = [...host.querySelectorAll("label")].find(
				(element) => element.textContent === "Who should answer?",
			)!;
			await act(async () => document.getElementById(label.htmlFor)!.click());
			await act(async () =>
				[...document.querySelectorAll<HTMLElement>('[role="option"]')]
					.find((option) => option.textContent === "Tedi")!
					.click(),
			);
		}
		await act(async () =>
			host
				.querySelector<HTMLElement>(`[aria-label="Choose a ${kind}"]`)!
				.click(),
		);
		expect(document.querySelector('[role="status"]')?.textContent).toBe(
			"Loading options…",
		);
		await act(async () => {
			initialRead.reject(new Error("Principal read failed"));
		});
		const retry = await vi.waitFor(() => {
			const button = [...document.querySelectorAll("button")].find(
				(element) => element.textContent === "Could not load — retry",
			);
			expect(button).toBeDefined();
			return button!;
		});
		await act(async () => retry.click());
		await vi.waitFor(() => {
			const options = document.querySelectorAll('[role="option"]');
			expect([...options].map((option) => option.textContent)).toContain(
				"Jordan",
			);
		});
		expect(read).toHaveBeenCalledTimes(2);
		expect(otherRead).toHaveBeenCalledTimes(1);
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
		notifyManager.setNotifyFunction((callback) => callback());
	}
});
