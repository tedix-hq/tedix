import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { Organization } from "@tedix/api-contract/schemas/organization";
import {
	defaultTediWidgetConfig,
	resolveTediWidgetConfig,
} from "@/lib/tedi-widget-config";
const api = vi.hoisted(() => ({
	get: vi.fn(),
	update: vi.fn(),
	list: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { organizations: api, tedis: { list: api.list } },
	createOsInspectionApi: vi.fn(),
}));
import { ExperienceEditor } from "./widget-experience-editor";
import { mergeExperienceDraft } from "./widget-experience-draft";
(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const cleanups: Array<() => void> = [];
afterEach(() => {
	cleanups.splice(0).forEach((fn) => fn());
	vi.restoreAllMocks();
	vi.resetAllMocks();
});
const base = defaultTediWidgetConfig({ name: "Acme" });
const organization = {
	id: "org",
	name: "Acme",
	metadata: { tediWidget: base },
} as Organization;
async function mount(
	config = base,
	roster: Array<{ id: string; name: string; status: string }> = [],
) {
	api.list.mockImplementation(
		async ({ limit, offset }: { limit: number; offset: number }) => ({
			data: roster.slice(offset, offset + limit),
			pagination: {
				limit,
				offset,
				total: roster.length,
				hasMore: offset + limit < roster.length,
			},
		}),
	);
	const client = new QueryClient({
		defaultOptions: { mutations: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const render = async (next = config) =>
		act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ExperienceEditor organization={organization} config={next} />
				</QueryClientProvider>,
			);
		});
	await render();
	cleanups.push(() => {
		act(() => root.unmount());
		host.remove();
		client.clear();
	});
	const button = (label: string) =>
		Array.from(host.querySelectorAll("button")).find(
			(el) => el.textContent === label,
		)!;
	const change = async (label: string, value: string) => {
		const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(
			`[aria-label="${label}"]`,
		)!;
		await act(async () => {
			const proto =
				input.tagName === "TEXTAREA"
					? HTMLTextAreaElement.prototype
					: HTMLInputElement.prototype;
			Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};
	return { host, render, button, change };
}
async function waitForRender(predicate: () => boolean) {
	for (let attempt = 0; attempt < 50 && !predicate(); attempt++) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 2));
		});
	}
	expect(predicate()).toBe(true);
}

it("can select an active tedi beyond the first roster page", async () => {
	const roster = Array.from({ length: 102 }, (_, index) => ({
		id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
		name: `Tedi ${index + 1}`,
		status: index === 101 ? "idle" : "active",
	}));
	const { host, button } = await mount(base, roster);
	await waitForRender(() => host.textContent?.includes("Tedi 101") === true);
	expect(host.textContent).not.toContain("Tedi 102");
	const label = Array.from(host.querySelectorAll("label")).find(
		(element) => element.textContent === "Tedi 101",
	)!;
	await act(async () => label.querySelector("input")!.click());
	expect(
		label.querySelector('[role="checkbox"]')?.getAttribute("aria-checked"),
	).toBe("true");
	expect(button("Publish changes").disabled).toBe(false);
});

it("preserves drafts across refresh and failed publish, then reports saved state", async () => {
	const { host, render, change, button } = await mount();
	await act(async () => button("Advanced appearance").click());
	const contentInputs = [
		"Assistant name",
		"Brand color",
		"Brand color picker",
		"Assistant logo URL",
		"Dark brand color picker",
		"Distance from side (px)",
		"Welcome heading",
		"Welcome message",
		"Suggested questions",
	].map((label) =>
		host.querySelector<HTMLInputElement | HTMLTextAreaElement>(
			`[aria-label="${label}"]`,
		),
	);
	for (const input of contentInputs) expect(input?.disabled).toBe(false);
	await change("Assistant name", "Helper");
	await render({ ...base, analyticsEnabled: true });
	expect(
		(host.querySelector('[aria-label="Assistant name"]') as HTMLInputElement)
			.value,
	).toBe("Helper");
	api.get.mockResolvedValue({
		...organization,
		metadata: { tediWidget: { ...base, analyticsEnabled: true } },
	});
	let reject!: (error: Error) => void;
	api.update.mockImplementationOnce(
		() =>
			new Promise((_resolve, fail) => {
				reject = fail;
			}),
	);
	await act(async () => button("Publish changes").click());
	await waitForRender(() => host.querySelector("fieldset")?.disabled === true);
	for (const input of contentInputs) expect(input?.disabled).toBe(true);
	await act(async () => {
		reject(new Error("Malformed Orpc Error Response"));
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	await waitForRender(
		() =>
			host
				.querySelector('[role="alert"]')
				?.textContent?.includes("Your draft is saved here. Try again.") ===
			true,
	);
	for (const input of contentInputs) expect(input?.disabled).toBe(false);
	expect(host.textContent).not.toContain("Malformed Orpc Error Response");
	expect(
		(host.querySelector('[aria-label="Assistant name"]') as HTMLInputElement)
			.value,
	).toBe("Helper");
	api.update.mockImplementation(async (input) => ({
		...organization,
		metadata: input.metadata,
	}));
	await act(async () => {
		button("Publish changes").click();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(api.update.mock.calls.at(-1)?.[0].metadata.tediWidget).toMatchObject({
		title: "Helper",
		analyticsEnabled: true,
	});
	await waitForRender(() => host.textContent?.includes("Published") === true);
	expect(host.textContent).toContain("Published");
	expect(button("Publish changes").disabled).toBe(true);
});

it("ignores invalid quota edits and lets a cleared field go back to the default", async () => {
	const { host, change, button } = await mount();
	const label = "Turns per visitor per hour";
	const input = host.querySelector<HTMLInputElement>(
		`[aria-label="${label}"]`,
	)!;
	for (const invalid of ["0", "-3", "1.5"]) {
		await change(label, invalid);
		expect(input.value).toBe("");
	}
	expect(button("Publish changes").disabled).toBe(true);

	await change(label, "12");
	await change(label, "1.5");
	expect(input.value).toBe("12");
	expect(button("Publish changes").disabled).toBe(false);

	await change(label, "");
	expect(button("Publish changes").disabled).toBe(true);
});

it("publishes cleared offsets and stacking order without numeric overrides", async () => {
	const config = {
		...base,
		horizontalOffset: 30,
		bottomOffset: 40,
		zIndex: 60,
	};
	const current = { ...organization, metadata: { tediWidget: config } };
	api.get.mockResolvedValue(current);
	api.update.mockImplementation(async (input) => ({
		...current,
		metadata: input.metadata,
	}));
	const { host, render, change, button } = await mount(config);
	const consoleError = vi.spyOn(console, "error");
	await act(async () => button("Advanced appearance").click());

	const fields = [
		["Distance from side (px)", "30", "horizontalOffset"],
		["Distance from bottom (px)", "40", "bottomOffset"],
		["Stacking order", "60", "zIndex"],
	] as const;
	const field = (label: string) =>
		host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
	for (const [label, value] of fields) {
		expect(field(label).value).toBe(value);
		await change(label, "");
		expect(field(label).value).toBe("");
		expect(button("Publish changes").disabled).toBe(false);
	}

	await act(async () => button("Publish changes").click());
	await waitForRender(() => host.textContent?.includes("Published") === true);
	const savedConfig = api.update.mock.calls.at(-1)?.[0].metadata.tediWidget;
	expect(savedConfig).toBeDefined();
	await render(
		resolveTediWidgetConfig({
			...current,
			metadata: { tediWidget: savedConfig },
		}),
	);
	for (const [label, , key] of fields) {
		expect(savedConfig).not.toHaveProperty(key);
		expect(field(label).value).toBe("");
	}
	expect(consoleError.mock.calls.flat().join(" ")).not.toContain("NaN");
});

it("preserves unrelated fresh fields and rejects observed same-field conflicts", () => {
	expect(
		mergeExperienceDraft(
			base,
			{ ...base, title: "New" },
			{ ...base, analyticsEnabled: true },
		),
	).toMatchObject({ title: "New", analyticsEnabled: true });
	expect(() =>
		mergeExperienceDraft(
			base,
			{ ...base, title: "New" },
			{ ...base, title: "Another editor" },
		),
	).toThrow("changed while you were editing");
});

it("merges a new localized welcome without overwriting concurrently published locales", () => {
	const next = mergeExperienceDraft(
		base,
		{ ...base, translations: { en: { welcomeHeading: "Welcome" } } },
		{ ...base, translations: { es: { welcomeHeading: "Hola" } } },
	);
	expect(next.translations).toMatchObject({
		en: { welcomeHeading: "Welcome" },
		es: { welcomeHeading: "Hola" },
	});
});
