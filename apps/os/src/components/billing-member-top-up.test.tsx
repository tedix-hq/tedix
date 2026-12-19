import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { TopUpMember } from "./billing-member-top-up";

const { topUpMember } = vi.hoisted(() => ({ topUpMember: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: { billing: { topUpMember } } }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("reuses the grant key after a lost response, scoped to the amount and dialog", async () => {
	topUpMember.mockRejectedValue(new Error("Response lost"));
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const row = {
		id: "member",
		name: "Alex",
		usedCredits: 0,
		monthlyCapCredits: null,
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<TopUpMember row={row} />
				</QueryClientProvider>,
			),
		);
		const open = () =>
			act(async () => container.querySelector("button")!.click());
		const enter = async (value: string) => {
			const input = document.querySelector("input")!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		};
		const submit = async () => {
			const button = document.querySelector<HTMLButtonElement>(
				'button[type="submit"]',
			)!;
			const before = topUpMember.mock.calls.length;
			await act(async () => button.click());
			await act(async () => {
				await vi.waitFor(() =>
					expect(topUpMember).toHaveBeenCalledTimes(before + 1),
				);
			});
			await vi.waitFor(() => expect(button.disabled).toBe(false));
			return topUpMember.mock.lastCall![0];
		};
		await open();
		await enter("5");
		const first = await submit();
		expect(first).toEqual({
			userId: "member",
			credits: 5,
			idempotencyKey: expect.any(String),
		});
		expect(await submit()).toEqual(first);
		await enter("6");
		expect((await submit()).idempotencyKey).not.toBe(first.idempotencyKey);
		const cancel = [...document.querySelectorAll("button")].find(
			(button) => button.textContent === "Cancel",
		)!;
		await act(async () => cancel.click());
		await open();
		await enter("5");
		expect((await submit()).idempotencyKey).not.toBe(first.idempotencyKey);
	} finally {
		act(() => root.unmount());
		container.remove();
	}
});
