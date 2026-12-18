import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { OperationPicker, type PickerStatus } from "./work-operations-shared";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
	document.body.innerHTML = "";
});

async function openPicker(status: PickerStatus, onRetry = vi.fn()) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<OperationPicker
				label="Choose a project"
				options={[]}
				status={status}
				onRetry={onRetry}
				value=""
				onSelect={() => {}}
			/>,
		);
	});
	const trigger = document.querySelector<HTMLElement>(
		'[aria-label="Choose a project"]',
	);
	await act(async () => {
		trigger?.click();
	});
	return onRetry;
}

it("shows skeleton rows and announces loading instead of showing an empty list", async () => {
	await openPicker("loading");
	expect(
		document.querySelectorAll('[aria-hidden="true"] [data-slot="skeleton"]'),
	).toHaveLength(3);
	expect(document.querySelector('[role="status"]')?.textContent).toBe(
		"Loading options…",
	);
	expect(document.body.textContent).not.toContain("No matches");
});

it("offers a retry when the read failed", async () => {
	const onRetry = await openPicker("error");
	expect(document.body.textContent).not.toContain("No matches");
	const retry = [...document.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("Could not load — retry"),
	);
	expect(retry).toBeDefined();
	await act(async () => {
		retry?.click();
	});
	expect(onRetry).toHaveBeenCalledTimes(1);
});
