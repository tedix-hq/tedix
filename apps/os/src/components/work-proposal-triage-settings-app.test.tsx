import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { WorkProposalTriageSettingsApp } from "./work-proposal-triage-settings-app";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/api", () => ({
	osApi: { organizations: { get: vi.fn(), update: vi.fn() } },
}));

async function mount() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<WorkProposalTriageSettingsApp organizationId="org" />
			</QueryClientProvider>,
		);
	});
	return { host, root };
}

it("names the allowed range under an out-of-range input and links it", async () => {
	vi.mocked(osApi.organizations.get).mockResolvedValue({
		id: "org",
		metadata: {},
	} as Awaited<ReturnType<typeof osApi.organizations.get>>);
	const { host, root } = await mount();
	const input = await vi.waitFor(() => {
		const found = [...host.querySelectorAll("input")].find((el) =>
			el.closest("label")?.textContent?.includes("How sure Tedix must be"),
		);
		expect(found).toBeTruthy();
		return found!;
	});
	expect(input.getAttribute("aria-invalid")).not.toBe("true");
	const setter = Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		"value",
	)!.set!;
	await act(async () => {
		setter.call(input, "0.3");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(input.getAttribute("aria-invalid")).toBe("true");
	const message = host.querySelector(
		`#${input.getAttribute("aria-describedby")}`,
	);
	expect(message?.textContent).toBe("Enter a number from 0.5 to 1.");
	await act(async () => root.unmount());
	host.remove();
});

it("shows a labelled skeleton, not loading text, while settings load", async () => {
	vi.mocked(osApi.organizations.get).mockReturnValue(
		new Promise(() => {}) as ReturnType<typeof osApi.organizations.get>,
	);
	const { host, root } = await mount();
	const status = host.querySelector('[role="status"]');
	expect(status?.getAttribute("aria-label")).toBe(
		"Loading settings for suggested tasks",
	);
	expect(status?.textContent).toContain("How sure Tedix must be");
	expect(host.querySelector("input")).toBeNull();
	expect(host.textContent).not.toContain(
		"Loading settings for suggested tasks…",
	);
	await act(async () => root.unmount());
	host.remove();
});

it("offers Retry when settings fail to load", async () => {
	vi.mocked(osApi.organizations.get).mockRejectedValueOnce(new Error("boom"));
	vi.mocked(osApi.organizations.get).mockResolvedValue({
		id: "org",
		metadata: {},
	} as Awaited<ReturnType<typeof osApi.organizations.get>>);
	const { host, root } = await mount();
	const retry = await vi.waitFor(() => {
		const found = [...host.querySelectorAll("button")].find((b) =>
			/try again/i.test(b.textContent ?? ""),
		);
		expect(found).toBeTruthy();
		return found!;
	});
	await act(async () => retry.click());
	await vi.waitFor(() =>
		expect(host.textContent).toContain("How sure Tedix must be"),
	);
	expect(osApi.organizations.get).toHaveBeenCalledTimes(2);
	await act(async () => root.unmount());
	host.remove();
});
