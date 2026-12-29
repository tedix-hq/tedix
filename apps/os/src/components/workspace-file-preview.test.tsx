import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { KumoLinkProvider } from "@/components/kumo/link-provider";

const file = vi.hoisted(() => ({
	filename: "Fictional demo",
	mimeType: "text/html",
	size: 123,
	url: "/api/workspace-files/fictional/media?sig=1",
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		osWorkspaces: { resources: { getFile: { queryOptions: () => ({}) } } },
	},
}));
vi.mock("@tanstack/react-query", () => ({
	useQuery: () => ({
		isPending: false,
		isError: false,
		isFetching: false,
		data: file,
		refetch: vi.fn(),
	}),
}));
import { WorkspaceFilePreview } from "./workspace-file-preview";

it("offers an uploaded HTML file as a download instead of rendering it", () => {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<KumoLinkProvider>
			<WorkspaceFilePreview
				workspaceId="fictional-workspace"
				resourceId="fictional-resource"
			/>
		</KumoLinkProvider>,
	);
	expect(container.querySelector("iframe")).toBeNull();
	expect(
		container
			.querySelector('a[download="Fictional demo"]')
			?.getAttribute("href"),
	).toBe("/api/workspace-files/fictional/media?sig=1&download=1");
});

it("reads only the start of a large text file even when the range splits a character", async () => {
	const original = { ...file };
	Object.assign(file, {
		filename: "large.txt",
		mimeType: "text/plain",
		size: 900000,
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const read = vi.fn(
		async () => new Response(new Uint8Array([65, 0xe2, 0x82]), { status: 206 }),
	);
	vi.stubGlobal("fetch", read);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<KumoLinkProvider>
					<WorkspaceFilePreview workspaceId="test" resourceId="large" />
				</KumoLinkProvider>,
			),
		);
		expect(read).toHaveBeenCalledWith(
			file.url,
			expect.objectContaining({ headers: { Range: "bytes=0-524287" } }),
		);
		expect(host.querySelector("[data-text-preview]")?.textContent).toBe("A");
		expect(host.textContent).toContain("512 KiB");
		expect(host.querySelector('a[download="large.txt"]')).not.toBeNull();
	} finally {
		act(() => root.unmount());
		Object.assign(file, original);
		vi.unstubAllGlobals();
	}
});
