import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	hashKey,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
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
import { OsIdentityContext } from "@/lib/os-identity-context";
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

const OTHER_WORKSPACE = "44444444-4444-4444-8444-444444444444";
const lifecycle = vi.hoisted(() => ({
	outputRevisions: [] as readonly unknown[],
	onCall: null as null | ((method: unknown, args: unknown) => Promise<unknown>),
}));
vi.mock("./app-runtime-frame", () => ({
	AppRuntimeFrame: ({
		onCall,
		outputRevisions,
	}: {
		onCall: (method: unknown, args: unknown) => Promise<unknown>;
		outputRevisions: readonly unknown[];
	}) => {
		lifecycle.onCall = onCall;
		lifecycle.outputRevisions = outputRevisions;
		return <div data-office-frame />;
	},
}));
vi.mock("./new-task-dialog", () => ({
	DocTaskDialog: ({
		outputId,
		draft,
	}: {
		outputId: string;
		draft: { rows: { title: string }[] };
	}) => (
		<div data-task-source={outputId}>
			{draft.rows.map(({ title }) => title).join(", ")}
		</div>
	),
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
	content = canonicalizeOutputContent({ kind: "document", blocks: [] }),
	// Someone given this one file: no workspace list or app is read for them.
	alone = false,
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
			content,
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
	if (!alone)
		client.setQueryData<unknown>(resourcesKey, {
			items: truncated ? [] : [resource],
			truncated,
		});
	if (truncated)
		client.setQueryData<unknown>(
			workspaceResourcesQueryOptions(workspaceId, ["file"]).queryKey,
			{ items: [resource], truncated: false },
		);
	if (!alone)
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
	const render = (inWorkspace = workspaceId, subject = "ada") =>
		root.render(
			<OsIdentityContext.Provider value={{ name: "Ada", email: "", subject }}>
				<QueryClientProvider client={client}>
					<AppRuntimeDraftProvider scope="person:workspace">
						<Capture />
						<AppRuntimeSandbox
							workspaceId={inWorkspace}
							gadget={{ id: gadgetId, name: "Office" }}
							revision={2}
							revisionId="app-revision"
							manifest={{
								entry: "tedix:runtime/v1",
								capabilities: [],
								config: { version: 1, settings: { slot: "file", editor } },
								resourceGrants: [
									{
										slot: "file",
										operations: ["outputs.read", "outputs.write"],
									},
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
							sharedFile={
								alone
									? { role: "build", resource: resource as never }
									: undefined
							}
						/>
					</AppRuntimeDraftProvider>
				</QueryClientProvider>
			</OsIdentityContext.Provider>,
		);
	act(() => render());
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
		render,
		resourcesKey,
		resource,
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

it("opens the editor for someone who was given only that file", () => {
	const view = setup("readDocument", false, null, undefined, true);
	expect(view.host.querySelector("[data-office-frame]")).not.toBeNull();
});

it("prints the active Sheet's full snapshot only for its bound output", async () => {
	const view = setup("readSheet");
	await settle(() =>
		view.client.setQueryData<unknown>(view.outputKey, {
			...view.detail,
			currentRevision: {
				...view.detail.currentRevision,
				content: canonicalizeOutputContent({
					kind: "sheet",
					columns: ["A", "B"],
					rows: [],
				}),
			},
		}),
	);
	const snapshot = {
		name: "Invoices",
		columns: [
			{ id: "column-1", label: "A" },
			{ id: "column-2", label: "B" },
		],
		rows: Array.from({ length: 28 }, (_, index) =>
			index === 27
				? [null, { input: "Last invoice", value: "Last invoice" }]
				: [],
		),
	};
	await act(async () => {
		expect(
			await lifecycle.onCall!("sheet.printContent", {
				...snapshot,
				outputId: OTHER_WORKSPACE,
			}),
		).toEqual({ ok: false, error: "bad_arguments" });
		expect(
			await lifecycle.onCall!("sheet.printContent", {
				...snapshot,
				outputId: view.detail.output.id,
			}),
		).toEqual({ ok: true, value: null });
	});
	expect(view.host.querySelector(".sheet-print")).toBeNull();
	act(() => window.dispatchEvent(new Event("beforeprint")));
	expect(
		view.host.querySelector(".sheet-print tbody tr:last-child")?.textContent,
	).toBe("28Last invoice");
	act(() => window.dispatchEvent(new Event("afterprint")));
	expect(view.host.querySelector(".sheet-print")).toBeNull();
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

it("refuses PDF preview for a different slot or a denied document", async () => {
	const view = setup("readDocument", false, "document-v3");
	const preview = (slot: string) =>
		lifecycle.onCall!("app.exportOutput", {
			slot,
			format: "pdf",
			expectedRevision: 7,
		});
	expect(await preview("another-file")).toEqual({
		ok: false,
		error: "not_permitted",
	});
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
});

it("opens a task draft for the bound Doc and closes it when editing access is lost", async () => {
	const view = setup("readDocument", false, "document-v3");
	await act(async () => {
		expect(
			await lifecycle.onCall!("doc.openTaskDraft", {
				rows: [
					{ title: "Order packaging", owner: "Sam", due: "2027-01-05" },
					{ title: "Ask venue" },
				],
				outputId: OTHER_WORKSPACE,
			}),
		).toEqual({ ok: false, error: "bad_arguments" });
		expect(
			await lifecycle.onCall!("doc.openTaskDraft", {
				rows: [
					{ title: "Order packaging", owner: "Sam", due: "2027-01-05" },
					{ title: "Ask venue" },
				],
			}),
		).toEqual({ ok: true, value: null });
	});
	await vi.waitFor(() => {
		expect(
			view.host.querySelector(`[data-task-source="${view.detail.output.id}"]`)
				?.textContent,
		).toBe("Order packaging, Ask venue");
	});
	await settle(() =>
		view.client.setQueryData(
			view.openKey,
			(current) =>
				current && { ...current, role: "use" as const, isOwner: false },
		),
	);
	expect(view.host.querySelector("[data-task-source]")).toBeNull();
	expect(
		await lifecycle.onCall!("doc.openTaskDraft", { title: "Order packaging" }),
	).toEqual({ ok: false, error: "not_permitted" });
});

it("prepares live slides in deck order without printing notes or a denied source", async () => {
	const content = canonicalizeOutputContent({
		kind: "presentation",
		slides: [
			{ title: "First slide", bullets: [], notes: "Private first note" },
			{ title: "Second slide", bullets: [], notes: "Private second note" },
		],
	});
	if (content.kind !== "presentation") throw new Error("Expected slides");
	const view = setup("readPresentation", false, null, content);
	const [first, second] = content.deck.slides;
	const deck = {
		...content.deck,
		activeSlideId: second!.id,
		slides: [first, second].map((slide) => ({
			...slide!,
			elements: slide!.elements.map((element) => ({
				...element,
				text: element.text === "Second slide" ? "Unsaved title" : element.text,
			})),
		})),
	};
	await act(async () => {
		await lifecycle.onCall!("slides.printContent", deck);
	});
	const print = () => view.host.querySelector(".presentation-print");
	expect([...print()!.children].map((page) => page.textContent)).toEqual([
		"First slide",
		"Unsaved title",
	]);
	await fail(view, "outputKey", { code: "FORBIDDEN" });
	expect(print()).toBeNull();
});

// An open file used to be suspended here on purpose (e44e3d35a6, Work
// c0da54f0). Work 72aeb9a2 decided that a passing failure leaves it: taking the
// editor away loses what the person types next. The tests below hold the
// conditions of that decision.
type View = ReturnType<typeof setup>;
type ReadKey = "outputKey" | "openKey" | "resourcesKey";
const frameOf = (view: View) => view.host.querySelector("[data-office-frame]");
const fail = (view: View, key: ReadKey, error: object) =>
	settle(() =>
		view.client
			.getQueryCache()
			.find({ queryKey: view[key] })!
			.setState({
				status: "error",
				error: Object.assign(new Error("Failed"), error),
			}),
	);

it.each(["outputKey", "openKey", "resourcesKey"] as const)(
	"keeps an open file through a passing failure of %s and then checks access again",
	async (key) => {
		const view = setup();
		const frame = frameOf(view);
		await fail(view, key, { status: 503 });
		expect(frame).not.toBeNull();
		expect(frameOf(view)).toBe(frame);
		expect(lifecycle.outputRevisions).toHaveLength(1);
		expect(view.drafts.has(view.draftKey)).toBe(true);
		const answer = {
			outputKey: view.detail,
			openKey: { role: "build", isOwner: true },
			resourcesKey: { items: [view.resource], truncated: false },
		}[key];
		const asked = new Set<string>();
		cleanups.push(
			view.client.getQueryCache().subscribe((event) => {
				if (event.type === "updated" && event.action.type === "fetch")
					asked.add(event.query.queryHash);
			}),
		);
		await settle(() => view.client.setQueryData<unknown>(view[key], answer));
		expect(frameOf(view)).toBe(frame);
		for (const read of [view.outputKey, view.openKey, view.resourcesKey])
			expect(asked).toContain(hashKey(read));
	},
);

it.each([
	["a refusal", (view: View) => fail(view, "outputKey", { code: "FORBIDDEN" })],
	[
		"a moved file",
		(view: View) =>
			settle(() =>
				view.client.setQueryData<unknown>(view.outputKey, {
					...view.detail,
					output: { ...view.detail.output, workspaceId: OTHER_WORKSPACE },
				}),
			),
	],
	["a lost role", (view: View) => fail(view, "openKey", { code: "FORBIDDEN" })],
])(
	"removes the file and its draft on %s after an interruption, also when later reads fail",
	async (_, refuse) => {
		const view = setup();
		await fail(view, "outputKey", { status: 503 });
		await refuse(view);
		expect(frameOf(view)).toBeNull();
		expect(view.drafts.has(view.draftKey)).toBe(false);
		await fail(view, "outputKey", { status: 503 });
		await fail(view, "openKey", { status: 503 });
		expect(frameOf(view)).toBeNull();
	},
);

it.each([
	["workspace", OTHER_WORKSPACE, "ada"],
	["person", undefined, "grace"],
])(
	"does not keep a file for another %s while the connection is down",
	async (_, workspaceId, subject) => {
		const view = setup();
		await fail(view, "outputKey", { status: 503 });
		expect(frameOf(view)).not.toBeNull();
		act(() => view.render(workspaceId, subject));
		expect(frameOf(view)).toBeNull();
	},
);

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
