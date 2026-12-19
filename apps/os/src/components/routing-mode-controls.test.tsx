import type { GetRoutingModeResult } from "@tedix/api-contract/schemas/routing-mode";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { ModeSection } from "./routing-mode-controls";

it("shows a changed saved floor unless the input holds an unsaved edit", async () => {
	const data = (economySuccessFloor: number) =>
		({
			organization: { mode: "economy", economySuccessFloor },
			canEdit: true,
		}) as GetRoutingModeResult;
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const render = (floor: number) =>
		act(async () =>
			root.render(
				<ModeSection data={data(floor)} busy={false} onChange={() => {}} />,
			),
		);
	const input = () =>
		container.querySelector<HTMLInputElement>('input[type="number"]');

	try {
		await render(0.8);
		expect(input()?.value).toBe("80");
		await render(0.9);
		expect(input()?.value).toBe("90");

		await act(async () => {
			const field = input();
			if (!field) return;
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(field, "75");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await render(0.85);
		expect(input()?.value).toBe("75");
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});
