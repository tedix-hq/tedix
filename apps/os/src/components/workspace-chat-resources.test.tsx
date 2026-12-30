import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	ComposerAttachmentBar,
	ComposerAttachmentPicker,
} from "./composer-attachment-bar";
import {
	draftAttachmentKey,
	useComposerAttachments,
	writeDraftAttachments,
} from "./composer-attachments";
import { WorkspaceChatResources } from "./workspace-chat-resources";

const listFiles = vi.hoisted(() => vi.fn());
const queryKey = ["test-chat-files"];

vi.mock("@/lib/query-options/workspaces", () => ({
	canvasOutputsQueryOptions: () => ({
		queryKey,
		queryFn: listFiles,
	}),
}));

it("retries a failed file refresh and shows the empty state for archived files", async () => {
	const retryRead = Promise.withResolvers<{
		items: { id: string; title: string; status: string }[];
	}>();
	listFiles
		.mockRejectedValueOnce(new Error("File list failed"))
		.mockReturnValueOnce(retryRead.promise);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(queryKey, {
		items: [
			{ id: "file", title: "Team notes", kind: "document", status: "active" },
		],
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceChatResources
						workspaceId="workspace"
						selectedIds={[]}
						onBrowseResources={vi.fn()}
						onSelect={vi.fn()}
						onRemove={vi.fn()}
						notice={null}
						onUploadFiles={vi.fn()}
					/>
				</QueryClientProvider>,
			);
		});
		await act(async () => {
			host
				.querySelector<HTMLButtonElement>('[aria-label="Add to your message"]')
				?.click();
		});
		const retry = await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Files could not be loaded.");
			const button = [...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Try again",
			);
			expect(button?.disabled).toBe(false);
			return button!;
		});
		await act(async () => retry.click());
		await vi.waitFor(() => expect(retry.disabled).toBe(true));
		await act(async () => {
			retryRead.resolve({
				items: [{ id: "file", title: "Team notes", status: "archived" }],
			});
		});
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("No files to select.");
			expect(document.body.textContent).not.toContain("Team notes");
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("names the resource over the limit and lets it be added after removal", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const workspaceId = "attachment-limit";
	const key = draftAttachmentKey(workspaceId, null);
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity } },
	});
	client.setQueryData(queryKey, {
		items: [
			{ id: "extra", title: "Extra file", kind: "document", status: "active" },
		],
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);

	function ComposerAttachments() {
		const textarea = useRef<HTMLTextAreaElement>(null);
		const attachments = useComposerAttachments(workspaceId, null, null);
		return (
			<>
				<textarea ref={textarea} />
				<ComposerAttachmentBar
					workspaceId={workspaceId}
					attachments={attachments}
				/>
				<ComposerAttachmentPicker
					workspaceId={workspaceId}
					onBrowseResources={() => {}}
					textarea={textarea}
					attachments={attachments}
					disabledReason={null}
				/>
			</>
		);
	}

	const buttonNamed = (name: string) =>
		[...document.querySelectorAll("button")].find(
			(button) => button.textContent === name,
		)!;
	const chooseExtraFile = async (multiple = false) => {
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>('[aria-label="Add to your message"]')!
				.click(),
		);
		await vi.waitFor(() => expect(buttonNamed("Extra file")).toBeDefined());
		if (multiple) await act(async () => buttonNamed("Select multiple").click());
		await act(async () => buttonNamed("Extra file").click());
	};

	try {
		writeDraftAttachments(
			key,
			Array.from({ length: 100 }, (_, index) => ({
				outputId: `file-${index}`,
				title: `File ${index}`,
				chatOnly: true,
			})),
		);
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ComposerAttachments />
				</QueryClientProvider>,
			);
		});
		await chooseExtraFile(true);
		expect(buttonNamed("Extra file").getAttribute("aria-checked")).toBe(
			"false",
		);
		expect(
			buttonNamed("Done").closest('[role="dialog"]')?.textContent,
		).toContain("Not added: Extra file.");
		await act(async () => buttonNamed("Done").click());
		expect(host.textContent).toContain(
			"You can attach up to 100 files. Not added: Extra file.",
		);
		await act(async () =>
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent?.trim() === "100 files")!
				.click(),
		);
		expect(host.querySelector('[aria-label="Remove Extra file"]')).toBeNull();

		await act(async () =>
			host
				.querySelector<HTMLButtonElement>('[aria-label="Remove File 0"]')!
				.click(),
		);
		await chooseExtraFile();
		expect(
			host.querySelector('[aria-label="Remove Extra file"]'),
		).not.toBeNull();
		expect(host.textContent).not.toContain("Not added:");
	} finally {
		await act(async () => root.unmount());
		writeDraftAttachments(key, []);
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
