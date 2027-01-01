import {
	notifyManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { InteractionRequestForm } from "./work-interaction-request-form";

const { listMembers, listTedis, create } = vi.hoisted(() => ({
	listMembers: vi.fn(),
	listTedis: vi.fn(),
	create: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		userSettings: { getContext: async () => ({ organization: { id: "org" } }) },
		workItems: {
			list: async () => ({ data: [] }),
			listCases: async () => ({ data: [] }),
			getById: async () => ({
				workItem: { version: 3 },
				commentCount: 2,
				comments: [],
			}),
		},
		workInteractions: { create },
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

// The server refuses a question about money that cites nothing.
it("cites the task as it stands when a person asks about a refund", async () => {
	listTedis.mockReset().mockResolvedValue({ data: [] });
	listMembers.mockReset().mockResolvedValue({
		data: [{ id: "m", userId: "manager", name: "Jordan", status: "active" }],
	});
	create.mockReset().mockResolvedValue({});
	const taskId = "00000000-0000-4000-8000-000000000001";
	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	notifyManager.setNotifyFunction((callback) => act(callback));
	const fill = (name: string, value: string) =>
		act(async () => {
			const field = host.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
			Object.getOwnPropertyDescriptor(
				Object.getPrototypeOf(field),
				"value",
			)!.set!.call(field, value);
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<InteractionRequestForm open taskId={taskId} onCreated={vi.fn()} />
				</QueryClientProvider>,
			);
		});
		await act(async () =>
			host
				.querySelector<HTMLElement>('[aria-label="Choose a person"]')!
				.click(),
		);
		const person = await vi.waitFor(() => {
			const option = [
				...document.querySelectorAll<HTMLElement>('[role="option"]'),
			].find((element) => element.textContent === "Jordan");
			expect(option).toBeDefined();
			return option!;
		});
		await act(async () => person.click());
		await fill("subject", "Refund 38 euros?");
		await fill("reason", "You decide on refunds");
		await fill("prompt", "Can we refund the full 38 euros?");
		await act(async () => host.querySelector("form")!.requestSubmit());
		await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
		expect(create.mock.calls[0]![0]).toMatchObject({
			workItemId: taskId,
			requestedFrom: { type: "user", id: "manager" },
			metadata: {
				decisionSources: [
					{ kind: "work", id: taskId, version: 3, commentCount: 2 },
				],
			},
		});
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
		notifyManager.setNotifyFunction((callback) => callback());
	}
});
