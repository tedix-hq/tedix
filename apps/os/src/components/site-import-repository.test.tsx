import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SiteImportRepository } from "./site-import-repository";

const importRepository = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ osApi: { docs: { importRepository } } }));

it("retries a valid URL and clears a failed import when either field changes", async () => {
	importRepository.mockRejectedValue(new Error("Could not import repository"));
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const submit = () =>
		host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
	const retry = () =>
		Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent === "Retry",
		);
	const edit = (label: string, value: string) =>
		act(async () => {
			const input = host.querySelector(`input[aria-label="${label}"]`)!;
			Object.getOwnPropertyDescriptor(
				window.HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	const expectFailure = () =>
		vi.waitFor(() => expect(host.textContent).toContain("Import failed"));

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SiteImportRepository siteId="example" />
				</QueryClientProvider>,
			);
		});
		const repositoryUrl = "https://github.com/owner/repo";
		await edit("Repository URL", repositoryUrl);
		await act(async () => submit().click());
		await expectFailure();

		await act(async () => retry()!.click());
		await expectFailure();
		expect(importRepository).toHaveBeenCalledTimes(2);
		expect(importRepository).toHaveBeenLastCalledWith({
			siteId: "example",
			repositoryUrl,
			branch: "main",
		});

		await edit("Repository URL", "ftp://github.com/owner/repo");
		expect(host.textContent).not.toContain("Import failed");
		expect(retry()).toBeUndefined();
		expect(submit().disabled).toBe(true);
		await act(async () => {
			host
				.querySelector("form")!
				.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
		});
		expect(importRepository).toHaveBeenCalledTimes(2);

		await edit("Repository URL", repositoryUrl);
		await act(async () => submit().click());
		await expectFailure();
		await edit("Branch", "release");
		expect(host.textContent).not.toContain("Import failed");
		expect(retry()).toBeUndefined();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
