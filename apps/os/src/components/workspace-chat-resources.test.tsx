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
		items: [{ id: "file", title: "Team notes", status: "active" }],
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
						onUploadFiles={vi.fn()}
					/>
				</QueryClientProvider>,
			);
		});
		await act(async () => {
			host
				.querySelector<HTMLButtonElement>('[aria-label="Add files"]')
				?.click();
		});
		const retry = await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Files could not be loaded.");
			const button = [...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Retry",
			);
			expect(button?.disabled).toBe(false);
			return button!;
		});
		await act(async () => retry.click());
		await vi.waitFor(() => expect(retry.disabled).toBe(true));
		expect(listFiles).toHaveBeenCalledTimes(2);
		await act(async () => {
			retryRead.resolve({
				items: [{ id: "file", title: "Team notes", status: "archived" }],
			});
		});
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("No files to select.");
			expect(document.body.textContent).not.toContain("Team notes");
			expect(retry.isConnected).toBe(false);
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("shows the limit when a sixth resource is chosen and lets it be added after removal", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const workspaceId = "attachment-limit";
	const key = draftAttachmentKey(workspaceId, null);
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity } },
	});
	client.setQueryData(queryKey, {
		items: [{ id: "sixth", title: "Sixth file", status: "active" }],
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

	const chooseSixthFile = async () => {
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>('[aria-label="Add files"]')!
				.click(),
		);
		const file = await vi.waitFor(() => {
			const button = [...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Sixth file",
			);
			expect(button).toBeDefined();
			return button!;
		});
		await act(async () => file.click());
	};

	try {
		writeDraftAttachments(
			key,
			Array.from({ length: 5 }, (_, index) => ({
				outputId: `file-${index}`,
				title: `File ${index}`,
			})),
		);
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ComposerAttachments />
				</QueryClientProvider>,
			);
		});
		await chooseSixthFile();
		expect(host.textContent).toContain("You can attach up to 5 files");
		expect(host.querySelector('[aria-label="Remove Sixth file"]')).toBeNull();

		await act(async () =>
			host
				.querySelector<HTMLButtonElement>('[aria-label="Remove File 0"]')!
				.click(),
		);
		await chooseSixthFile();
		expect(
			host.querySelector('[aria-label="Remove Sixth file"]'),
		).not.toBeNull();
		expect(host.textContent).not.toContain("You can attach up to 5 files");
	} finally {
		await act(async () => root.unmount());
		writeDraftAttachments(key, []);
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
