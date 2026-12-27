import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	TenantToolPolicySubjectPicker,
	useTenantToolPolicySubjects,
} from "./tenant-tool-policy-subject-picker";

const queries = vi.hoisted(() => ({
	listProviderIdentityProfiles: vi.fn(),
	listMachineProviderProbes: vi.fn(),
	listMachinePolicyInventory: vi.fn(),
}));

vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		mcpGovernance: Object.fromEntries(
			Object.entries(queries).map(([name, queryFn]) => [
				name,
				{ queryOptions: () => ({ queryKey: [name], queryFn }) },
			]),
		),
	},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("retries failed subject queries without submitting the rule form", async () => {
	const accountChecks = queries.listProviderIdentityProfiles;
	const machineVerifications = queries.listMachineProviderProbes;
	for (const query of [accountChecks, machineVerifications]) {
		query
			.mockRejectedValueOnce(new Error("Temporarily unavailable"))
			.mockResolvedValueOnce({ items: [] });
	}
	queries.listMachinePolicyInventory.mockResolvedValue({ items: [] });

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const onSubmit = vi.fn((event) => event.preventDefault());
	const noop = () => {};

	function Picker() {
		const subjectQueries = useTenantToolPolicySubjects();
		return (
			<form onSubmit={onSubmit}>
				<TenantToolPolicySubjectPicker
					subjectQueries={subjectQueries}
					apps={[]}
					nativeRule={false}
					setNativeRule={noop}
					nativeSelection=""
					setNativeSelection={noop}
					profileId=""
					setProfileId={noop}
					machineProofId=""
					setMachineProofId={noop}
					machineScope="session"
					setMachineScope={noop}
					setMachineConfirmationId={noop}
					setRootAppId={noop}
					setMountedToolId={noop}
					onChange={noop}
				/>
			</form>
		);
	}

	const retryButtons = () =>
		[...container.querySelectorAll("button")].filter(
			(button) => button.textContent === "Try again",
		);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<Picker />
				</QueryClientProvider>,
			);
		});
		await act(async () => {
			await vi.waitFor(() => {
				expect(accountChecks).toHaveBeenCalledTimes(1);
				expect(machineVerifications).toHaveBeenCalledTimes(1);
			});
		});
		await vi.waitFor(() => expect(retryButtons()).toHaveLength(2));
		const picker = container.querySelector('[aria-label="Account check"]');
		expect(picker).toBeTruthy();
		await act(async () => {
			for (const button of retryButtons()) button.click();
		});
		await vi.waitFor(() => {
			expect(container.querySelector("[data-slot='load-error']")).toBeNull();
		});
		expect(accountChecks).toHaveBeenCalledTimes(2);
		expect(machineVerifications).toHaveBeenCalledTimes(2);
		expect(onSubmit).not.toHaveBeenCalled();
		expect(container.querySelector('[aria-label="Account check"]')).toBe(
			picker,
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
