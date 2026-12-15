import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ToolPolicySettingsForm } from "./tedi-tool-policy-form";
import { ToolPolicySchema } from "@tedix/api-contract/schemas/tedi-config";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function renderForm(element: ReactNode) {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	cleanups.push(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () => root.render(element));
	return container;
}

function inputFor(container: HTMLElement, label: string) {
	const element = Array.from(container.querySelectorAll("label")).find((el) =>
		el.textContent?.startsWith(label),
	);
	return document.getElementById(element!.htmlFor) as HTMLInputElement;
}

async function submit(container: HTMLElement) {
	await act(async () => {
		container
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
}

it("saves a changed tool mode and keeps untouched settings as stored", async () => {
	const policy = ToolPolicySchema.parse({
		runtimeTools: ["web_search"],
		browserEgress: {
			allowedHostnames: ["example.com"],
			presets: ["tedix-console-sign-in"],
		},
		browserSession: { mode: "persistent", keepAliveMs: 120_000 },
	});
	const onSave = vi.fn();
	const container = await renderForm(
		<ToolPolicySettingsForm
			policy={policy}
			disabled={false}
			canManageEgress={false}
			onSave={onSave}
		/>,
	);
	const trigger = inputFor(container, "Shell commands");
	await act(async () => {
		trigger.dispatchEvent(
			new MouseEvent("mousedown", { bubbles: true, button: 0 }),
		);
		trigger.click();
	});
	const option = Array.from(
		document.querySelectorAll<HTMLElement>('[role="option"]'),
	).find((element) => element.textContent === "Always asks a person first")!;
	await act(async () => option.click());
	await submit(container);
	const saved = onSave.mock.calls[0]![0];
	expect(saved).toEqual({ ...policy, bash: "always-approve" });
	expect(ToolPolicySchema.parse(saved)).toEqual(saved);
});
