import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type {
	OsGadget,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import { AppRuntimePreview } from "./app-runtime-panel";
import { AppRuntimeSandbox } from "./app-runtime-sandbox";
import {
	AppRuntimeDraftProvider,
	useAppRuntimeDrafts,
} from "./app-runtime-draft-store";
import type { AppRuntimeDraft } from "@/lib/app-runtime-host-types";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import {
	canvasOutputsQueryOptions,
	workspaceResourcesQueryOptions,
	outputDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	appRuntimeCodeQueryOptions,
	workspaceOpenQueryOptions,
} from "@/lib/query-options/workspace-apps";

const lifecycle = vi.hoisted(() => ({
	onCall: null as null | ((method: unknown, args: unknown) => Promise<unknown>),
}));
vi.mock("./app-runtime-frame", () => ({
	AppRuntimeFrame: ({
		onCall,
	}: {
		onCall: (method: unknown, args: unknown) => Promise<unknown>;
	}) => {
		lifecycle.onCall = onCall;
		return <div data-office-frame />;
	},
}));
(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const cleanups: (() => void)[] = [];
afterEach(() => {
	cleanups.splice(0).forEach((cleanup) => cleanup());
	document.body.replaceChildren();
	lifecycle.onCall = null;
	vi.restoreAllMocks();
});

function setup(
	read = "readDocument",
	truncated = false,
	editor: string | null = null,
) {
	const workspaceId = "11111111-1111-4111-8111-111111111111",
		gadgetId = "22222222-2222-4222-8222-222222222222",
		outputId = "33333333-3333-4333-8333-333333333333";
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	const resourcesKey = workspaceResourcesQueryOptions(workspaceId).queryKey;
	const openKey = workspaceOpenQueryOptions(workspaceId, gadgetId).queryKey;
	const outputKey = outputDetailQueryOptions(outputId).queryKey;
	const detail = {
		output: { id: outputId, workspaceId },
		currentRevision: {
			revision: 7,
			id: "revision",
			content: canonicalizeOutputContent({ kind: "document", blocks: [] }),
		},
	};
	const resource = {
		id: "resource",
		workspaceId,
		slot: "file",
		status: "active",
		providerId: "tedix",
		resourceType: "output",
		providerResourceId: outputId,
	};
	client.setQueryData<unknown>(resourcesKey, {
		items: truncated ? [] : [resource],
		truncated,
	});
	if (truncated)
		client.setQueryData<unknown>(
			workspaceResourcesQueryOptions(workspaceId, ["file"]).queryKey,
			{ items: [resource], truncated: false },
		);
	client.setQueryData<unknown>(openKey, { role: "build", isOwner: true });
	client.setQueryData<unknown>(outputKey, detail);
	const listKey = canvasOutputsQueryOptions(workspaceId).queryKey;
	client.setQueryData<unknown>(listKey, {
		items: [{ id: outputId, workspaceId, currentRevisionId: "revision" }],
	});
	let drafts: Map<string, AppRuntimeDraft> | null = null;
	function Capture() {
		drafts = useAppRuntimeDrafts();
		return null;
	}
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<AppRuntimeDraftProvider scope="person:workspace">
					<Capture />
					<AppRuntimeSandbox
						workspaceId={workspaceId}
						gadget={{ id: gadgetId, name: "Office" }}
						revision={2}
						revisionId="app-revision"
						manifest={{
							entry: "tedix:runtime/v1",
							capabilities: [],
							config: { version: 1, settings: { slot: "file", editor } },
							resourceGrants: [
								{ slot: "file", operations: ["outputs.read", "outputs.write"] },
							],
							operations: [
								{
									name: read,
									outputSlot: "file",
									effect: "read",
									description: read,
									input: {
										type: "object",
										properties: {},
										additionalProperties: false,
									},
								},
							],
						}}
						files={{ "client.js": "document.body.textContent='Office'" }}
					/>
				</AppRuntimeDraftProvider>
			</QueryClientProvider>,
		),
	);
	const draftKey = `${workspaceId}:${gadgetId}:app-revision:${outputId}`;
	drafts!.set(draftKey, {
		revision: 7,
		content: canonicalizeOutputContent({ kind: "document", blocks: [] }),
	});
	cleanups.push(() => {
		act(() => root.unmount());
		client.clear();
	});
	return {
		client,
		workspaceId,
		gadgetId,
		host,
		outputKey,
		openKey,
		detail,
		drafts: drafts!,
		draftKey,
	};
}
async function settle(change: () => void) {
	await act(async () => {
		change();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

it("opens a sheet whose binding is outside the workspace resource list", () => {
	const view = setup("readSheet", true);
	expect(view.host.querySelector("[data-office-frame]")).not.toBeNull();
});

it("uses the open Doc's live text for print and removes it when the bound source is denied", async () => {
	const view = setup("readDocument", false, "document-v3");
	await act(async () => {
		await lifecycle.onCall!("doc.printContent", {
			richText: {
				type: "doc",
				content: [
					{
						type: "paragraph",
						content: [{ type: "text", text: "Not yet saved" }],
					},
				],
			},
		});
	});
	expect(view.host.querySelector(".document-print")?.textContent).toBe(
		"Not yet saved",
	);
	await settle(() =>
		view.client
			.getQueryCache()
			.find({ queryKey: view.outputKey })!
			.setState({
				status: "error",
				error: Object.assign(new Error("Denied"), { code: "FORBIDDEN" }),
			}),
	);
	expect(view.host.querySelector(".document-print")).toBeNull();
});

it("suspends a temporary source failure while retaining the scoped draft for an authorized retry", async () => {
	const view = setup();
	expect(view.host.querySelector("[data-office-frame]")).not.toBeNull();
	await settle(() =>
		view.client
			.getQueryCache()
			.find({ queryKey: view.outputKey })!
			.setState({
				status: "error",
				error: Object.assign(new Error("Unavailable"), { status: 503 }),
			}),
	);
	expect(view.host.querySelector("[data-office-frame]")).toBeNull();
	expect(view.drafts.has(view.draftKey)).toBe(true);
	await settle(() =>
		view.client.setQueryData<unknown>(view.outputKey, view.detail),
	);
	expect(view.host.querySelector("[data-office-frame]")).not.toBeNull();
	expect(view.drafts.has(view.draftKey)).toBe(true);
});

it.each(["readDocument", "readSheet", "readPresentation"])(
	"%s removes the visible client and its retained draft on source denial",
	async (read) => {
		const view = setup(read);
		expect(view.host.querySelector("[data-office-frame]")).not.toBeNull();
		await settle(() =>
			view.client
				.getQueryCache()
				.find({ queryKey: view.outputKey })!
				.setState({
					status: "error",
					error: Object.assign(new Error("Denied"), { code: "FORBIDDEN" }),
				}),
		);
		expect(view.host.querySelector("[data-office-frame]")).toBeNull();
		expect(view.drafts.has(view.draftKey)).toBe(false);
	},
);

it("refuses retained draft restoration if a fresh read sees the file moved before cached metadata catches up", async () => {
	const view = setup();
	vi.spyOn(view.client, "fetchQuery").mockResolvedValue({
		...view.detail,
		output: {
			...view.detail.output,
			workspaceId: "44444444-4444-4444-8444-444444444444",
		},
	});
	await expect(
		lifecycle.onCall!("app.draft.read", {
			slot: "file",
			outputId: view.detail.output.id,
		}),
	).rejects.toThrow(/workspace/i);
	expect(view.drafts.has(view.draftKey)).toBe(false);
});

it("rejects a source moved to another readable workspace without a revision change", async () => {
	const view = setup();
	await settle(() =>
		view.client.setQueryData<unknown>(view.outputKey, {
			...view.detail,
			output: {
				...view.detail.output,
				workspaceId: "44444444-4444-4444-8444-444444444444",
			},
		}),
	);
	expect(view.host.querySelector("[data-office-frame]")).toBeNull();
	expect(view.drafts.has(view.draftKey)).toBe(false);
});

it("replaces the editable client and clears its draft on a read-only downgrade", async () => {
	const view = setup();
	const editable = view.host.querySelector("[data-office-frame]");
	expect(editable).not.toBeNull();
	await settle(() =>
		view.client.setQueryData<unknown>(view.openKey, {
			role: "use",
			isOwner: false,
		}),
	);
	expect(view.host.querySelector("[data-office-frame]")).not.toBeNull();
	expect(editable!.isConnected).toBe(false);
	expect(view.drafts.has(view.draftKey)).toBe(false);
});

it.each(["readDocument", "readSheet", "readPresentation"])(
	"%s: an editor in use stays when a release upgrades it, and opens new next time",
	async (read) => {
		const view = setup(read);
		const manifest = {
			entry: "tedix:runtime/v1",
			capabilities: [],
			config: { version: 1, settings: { slot: "file" } },
			resourceGrants: [
				{ slot: "file", operations: ["outputs.read", "outputs.write"] },
			],
			operations: [
				{
					name: read,
					outputSlot: "file",
					effect: "read",
					description: read,
					input: {
						type: "object",
						properties: {},
						additionalProperties: false,
					},
				},
			],
		};
		const version = (revision: number) =>
			({
				id: `editor-${revision}`,
				gadgetId: view.gadgetId,
				revision,
				manifest,
			}) as unknown as OsGadgetRevision;
		for (const revision of [1, 2, 3])
			view.client.setQueryData<unknown>(
				appRuntimeCodeQueryOptions(
					view.workspaceId,
					view.gadgetId,
					`editor-${revision}`,
				).queryKey,
				{ code: { files: { "client.js": `/* ${revision} */` } } },
			);
		const host = document.createElement("div");
		const other = document.createElement("iframe");
		document.body.append(host, other);
		const root = createRoot(host);
		cleanups.push(() => act(() => root.unmount()));
		const show = (revision: number, key = "open") =>
			settle(() =>
				root.render(
					<QueryClientProvider client={view.client}>
						<AppRuntimeDraftProvider scope="person:workspace">
							<AppRuntimePreview
								key={key}
								workspaceId={view.workspaceId}
								gadget={
									{
										id: view.gadgetId,
										name: "Office",
										currentRevisionId: `editor-${revision}`,
									} as unknown as OsGadget
								}
								revision={version(revision)}
							/>
						</AppRuntimeDraftProvider>
					</QueryClientProvider>,
				),
			);
		const frame = () => host.querySelector("[data-office-frame]");
		await show(1);
		const first = frame();
		await show(2);
		// Nobody has clicked into it yet: the current editor takes its place.
		expect(frame()).not.toBe(first);
		const used = frame();
		other.focus();
		act(() => void window.dispatchEvent(new Event("blur")));
		other.blur();
		const args = { slot: "file", outputId: view.detail.output.id };
		await show(3);
		expect(used).not.toBeNull();
		expect(frame()).toBe(used);
		await lifecycle.onCall!("app.draft.write", {
			...args,
			revision: 7,
			content: canonicalizeOutputContent({ kind: "document", blocks: [] }),
		});
		await show(3, "opened again");
		expect(frame()).not.toBe(used);
		vi.spyOn(view.client, "fetchQuery").mockResolvedValue(view.detail);
		expect(await lifecycle.onCall!("app.draft.read", args)).toMatchObject({
			ok: true,
			value: { revision: 7 },
		});
	},
);
