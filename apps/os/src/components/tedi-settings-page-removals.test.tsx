import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { call, toastError } = vi.hoisted(() => ({
	call: vi.fn<(path: string, input: unknown) => Promise<unknown>>(),
	toastError: vi.fn(),
}));

vi.mock("@/lib/api", () => {
	const client = (path: string[]): unknown =>
		new Proxy(() => undefined, {
			get: (_target, key) =>
				key === "then" || typeof key === "symbol"
					? undefined
					: client([...path, key]),
			apply: (_target, _this, args: unknown[]) => call(path.join("."), args[0]),
		});
	return {
		osApi: client([]),
		getAuthenticatedOsApi: () => client([]),
		createOsInspectionApi: () => client([]),
	};
});
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: toastError },
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: undefined }),
}));
vi.mock("@/lib/step-up-auth", () => ({
	useStepUpAuth: () => ({ requireStepUp: vi.fn(), StepUpDialog: () => null }),
}));
vi.mock("@/lib/tedi-permissions", () => ({
	useCanCreateTedis: () => true,
	useCanManageTedis: () => true,
	useCanDeleteTedis: () => true,
	useCanReadTediSecrets: () => true,
	useCanManageTediSecrets: () => true,
}));
vi.mock("./tedi-console-access", () => ({ TediConsoleAccess: () => null }));
vi.mock("./tedi-settings-connections", () => ({
	TediConnectionsSection: () => null,
}));
vi.mock("./tedi-settings-live-channels-form", () => ({
	LiveChannelsForm: () => null,
}));
vi.mock("./use-tedi-settings-channels", () => ({
	useTediSettingsChannels: () => ({
		saveChannels: { isPending: false },
		testChannelToken: { isPending: false },
	}),
}));
vi.mock("@/components/browser-console-sign-in", () => ({
	BrowserConsoleSignIn: () => null,
}));
vi.mock("@/components/tedi-tool-policy-form", () => ({
	ToolPolicySettingsForm: () => null,
}));

const { TediSettingsPage } = await import("./tedi-settings-page");
const { TediLifecycleSettings } = await import("./tedi-settings-runtime");
const { installedAppsQueryOptions } = await import("@/lib/query-options/apps");
const { tediDetailQueryOptions, tediDomainsQueryOptions } =
	await import("@/lib/query-options/tedis");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("waits for confirmation of the named domain and reports removal failure", async ({
	onTestFinished,
}) => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	call.mockImplementation(async (path) => {
		if (path === "tedis.removeCustomDomain") throw new Error("DNS locked");
		return { data: [], models: [], selections: [], preferences: {} };
	});
	const removeCalls = () =>
		call.mock.calls.filter(([path]) => path === "tedis.removeCustomDomain");
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	client.setQueryData(installedAppsQueryOptions().queryKey, {
		pages: [
			{
				data: [],
				pagination: { offset: 0, limit: 100, total: 0, hasMore: false },
			},
		],
		pageParams: [0],
	});
	client.setQueryData(tediDetailQueryOptions(tediId).queryKey, {
		id: tediId,
		scope: "organization",
	} as never);
	client.setQueryData(tediDomainsQueryOptions(tediId).queryKey, {
		data: [{ id: "domain-1", hostname: "help.example.com", status: "active" }],
	} as never);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	onTestFinished(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<TediSettingsPage tediId={tediId} />
			</QueryClientProvider>,
		),
	);

	await act(async () =>
		container
			.querySelector<HTMLButtonElement>(
				'[aria-label="Remove help.example.com"]',
			)!
			.click(),
	);
	const dialog = document.querySelector('[role="alertdialog"]')!;
	expect(dialog.textContent).toContain("help.example.com");
	expect(removeCalls()).toHaveLength(0);

	await act(async () =>
		Array.from(dialog.querySelectorAll("button"))
			.find((button) => button.textContent === "Remove domain")!
			.click(),
	);
	expect(removeCalls()).toEqual([
		["tedis.removeCustomDomain", { tediId, domainId: "domain-1" }],
	]);
	expect(toastError).toHaveBeenCalledWith("DNS locked");
});

it("offers cancellation and confirms both the original and newly reported retirement dependencies", async ({
	onTestFinished,
}) => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const projectId = "00000000-0000-4000-8000-000000000002";
	const projectKey = `project:${projectId}`;
	const projectLabel = 'Leads the project "Reddit opportunities"';
	const scheduleKey = "schedule:demo";
	const scheduleLabel = 'Runs the schedule "Reddit demo poll"';
	const refusal = (key: string, label: string) =>
		Object.assign(new Error(`Acknowledge ${key} to continue`), {
			data: { code: "ROW_IN_USE", dependents: [{ key, label }] },
		});
	toastError.mockClear();
	call
		.mockReset()
		.mockRejectedValueOnce(refusal(projectKey, projectLabel))
		.mockRejectedValueOnce(refusal(projectKey, projectLabel))
		.mockRejectedValueOnce(refusal(scheduleKey, scheduleLabel))
		.mockResolvedValueOnce({ success: true });

	const client = new QueryClient();
	const invalidateTedi = vi.fn(async () => {});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	onTestFinished(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<TediLifecycleSettings
					tediId={tediId}
					canManage
					invalidateTedi={invalidateTedi}
				/>
			</QueryClientProvider>,
		),
	);

	const dialog = () => document.querySelector('[role="alertdialog"]')!;
	const click = async (parent: Element, label: string) =>
		act(async () => {
			Array.from(parent.querySelectorAll("button"))
				.find((button) => button.textContent === label)!
				.click();
		});
	const openAndRequestRetirement = async () => {
		await click(container, "Retire tedi");
		await click(dialog(), "Retire tedi");
		await vi.waitFor(() => {
			const links = dialog().querySelectorAll(
				`a[href="/work/projects/${projectId}"]`,
			);
			expect(links).toHaveLength(1);
			expect(links[0]?.textContent).toBe(projectLabel);
		});
	};

	await openAndRequestRetirement();
	expect(dialog().textContent).not.toContain(projectKey);
	expect(toastError).not.toHaveBeenCalled();
	await click(dialog(), "Cancel");
	expect(call.mock.calls).toEqual([["tedis.delete", { tediId }]]);
	expect(invalidateTedi).not.toHaveBeenCalled();

	await openAndRequestRetirement();
	await click(dialog(), "Retire anyway");
	await vi.waitFor(() => expect(dialog().textContent).toContain(scheduleLabel));
	await click(dialog(), "Retire anyway");
	await vi.waitFor(() => expect(invalidateTedi).toHaveBeenCalledOnce());
	expect(call.mock.calls).toEqual([
		["tedis.delete", { tediId }],
		["tedis.delete", { tediId }],
		["tedis.delete", { tediId, acknowledgeDependents: [projectKey] }],
		[
			"tedis.delete",
			{ tediId, acknowledgeDependents: [projectKey, scheduleKey] },
		],
	]);
});
