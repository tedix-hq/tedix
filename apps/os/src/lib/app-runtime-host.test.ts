import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import {
	OS_OUTPUT_CONTENT_MAX_BYTES,
	OS_SHEET_CELL_MAX_LENGTH,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { appRuntimeContextFromManifest } from "./app-runtime-context";
import { buildAppRuntimeDocument } from "./build-app-runtime-document";
import { handleAppRuntimeCall } from "./app-runtime-host";
import type {
	AppRuntimeContext,
	AppRuntimeHostDeps,
	AppRuntimeDraft,
} from "./app-runtime-host-types";
import { requestAppRuntimeExport } from "./app-runtime-download";
import { APP_RUNTIME_EXPORT_RESULT_METHOD } from "./app-runtime-protocol";

const outputId = "aaaaaaaa-0000-4000-8000-000000000001";
const resource = {
	id: "bbbbbbbb-0000-4000-8000-000000000001",
	organizationId: "org_blueharbor",
	workspaceId: "cccccccc-0000-4000-8000-000000000001",
	slot: "opportunities",
	providerId: "tedix",
	connectionScope: "tenant",
	personalOwnerUserId: null,
	connectionInstanceId: null,
	providerAccess: null,
	requiredScopes: [],
	resourceType: "output",
	providerResourceId: outputId,
	name: "Opportunities",
	metadata: {},
	status: "active",
	availability: null,
	createdByKind: "user",
	createdById: "u-1",
	createdAt: "2026-10-25T00:00:00.000Z",
	updatedAt: "2026-10-25T00:00:00.000Z",
	removedAt: null,
} as unknown as OsWorkspaceResource;

const context = (
	role: AppRuntimeContext["role"],
	operations: string[],
): AppRuntimeContext =>
	appRuntimeContextFromManifest(
		{
			entry: "tedix:runtime/v1",
			capabilities: [],
			resourceGrants: [{ slot: "opportunities", operations }],
			config: { version: 1, settings: { reviewer: "Maya" } },
		},
		{
			workspaceId: resource.workspaceId,
			gadget: { id: "g-1", name: "Opportunity cards", revision: 1 },
			role,
		},
	);

function deps(role: AppRuntimeContext["role"], operations = ["outputs.read"]) {
	return {
		context: context(role, operations),
		resources: [resource],
		readOutput: async (_id: string) =>
			canonicalizeOutputContent({
				kind: "sheet" as const,
				columns: ["#"],
				rows: [[1]],
			}),
	};
}

function draftHost() {
	const base = deps("owner", ["outputs.read", "outputs.write"]);
	return {
		...base,
		drafts: new Map<string, AppRuntimeDraft>(),
		appRevisionId: "app-r1",
		readOutput: vi.fn(base.readOutput),
	};
}

const draftFile = { slot: "opportunities", outputId };
const draftContent = {
	kind: "sheet" as const,
	columns: ["Draft"],
	rows: [["Unsaved"]],
};

describe("app runtime host", () => {
	it("only reads active people for a signed-in app role with the declared capability", async () => {
		const people = [{ value: "u-1", label: "Alex" }];
		const readActivePeople = vi.fn(async () => people);
		const call = (role: AppRuntimeContext["role"], capabilities: string[]) => {
			const host = deps(role);
			return handleAppRuntimeCall(
				{
					...host,
					context: { ...host.context, capabilities },
					readActivePeople,
				},
				"members.activePeople",
				{},
			);
		};
		const denied = { ok: false, error: "not_permitted" };
		expect(await call("use", [])).toEqual(denied);
		expect(await call("edit", ["members.activePeople"])).toEqual(denied);
		expect(await call("viewer", ["members.activePeople"])).toEqual(denied);
		expect(await call("use", ["members.activePeople"])).toEqual({
			ok: true,
			value: people,
		});
		expect(readActivePeople).toHaveBeenCalledTimes(1);
	});

	it("only gives an opted-in app's organizer its reply link", async () => {
		const url = "https://workspace.example/s/abcdefghijklmnopqrstuv";
		const readReplyLink = vi.fn(async () => url);
		const call = (role: AppRuntimeContext["role"], optedIn: boolean) => {
			const host = deps(role);
			return handleAppRuntimeCall(
				{
					...host,
					context: {
						...host.context,
						settings: { acceptsShareInput: optedIn },
					},
					readReplyLink,
				},
				"app.replyLink",
				{},
			);
		};
		await expect(call("use", true)).resolves.toMatchObject({
			ok: false,
			error: "not_permitted",
		});
		await expect(call("owner", false)).resolves.toMatchObject({
			ok: false,
			error: "not_permitted",
		});
		expect(readReplyLink).not.toHaveBeenCalled();
		await expect(call("build", true)).resolves.toEqual({
			ok: true,
			value: url,
		});
	});

	it("passes a requested PDF download name to the authorized output export", async () => {
		const exportOutput = vi.fn(async () => ({
			filename: "Launch canvas (rev 2).pdf",
			revision: 2,
			format: "pdf" as const,
		}));
		const result = await handleAppRuntimeCall(
			{ ...deps("owner"), exportOutput },
			"app.exportOutput",
			{
				slot: "opportunities",
				format: "pdf",
				expectedRevision: 2,
				downloadName: "Launch canvas",
			},
		);

		expect(result.ok).toBe(true);
		expect(exportOutput).toHaveBeenCalledWith(
			expect.objectContaining({
				outputId,
				format: "pdf",
				downloadName: "Launch canvas",
			}),
		);
	});

	it("rejects sheets over the UTF-8 output size limit before evaluation", async () => {
		const cell = "界".repeat(OS_SHEET_CELL_MAX_LENGTH);
		const cellBytes = new TextEncoder().encode(cell).length;
		const rows = Array.from(
			{ length: Math.ceil(OS_OUTPUT_CONTENT_MAX_BYTES / cellBytes) },
			() => [cell],
		);
		const content = { kind: "sheet", columns: ["Value"], rows };

		const result = await handleAppRuntimeCall(deps("owner"), "sheet.evaluate", {
			content,
		});
		expect(result.ok ? "evaluated" : result.error).toBe("too_large");
	});

	it("returns only fixed live output error codes to the app", async () => {
		const host = {
			...deps("owner", ["outputs.read", "outputs.write"]),
			liveOutput: vi.fn(),
		};
		const args = { slot: "opportunities", action: "join" };
		for (const [action, failure, code] of [
			[
				"join",
				new Error(
					"This document is too large to share live; changes still save normally.",
				),
				"too_large",
			],
			[
				"steps",
				new Error("You can no longer edit this file."),
				"not_permitted",
			],
			["join", { message: "Internal room failure" }, "host_unavailable"],
		] as const) {
			host.liveOutput.mockRejectedValueOnce(failure);
			expect(
				await handleAppRuntimeCall(host, "outputs.live", { ...args, action }),
			).toStrictEqual({ ok: false, error: code });
		}
		expect(
			await handleAppRuntimeCall(
				{
					...host,
					resources: [],
					refreshResources: async () => {
						throw new Error("Internal resource lookup failure");
					},
				},
				"outputs.live",
				args,
			),
		).toStrictEqual({ ok: false, error: "host_unavailable" });
	});

	it("explains a typed newer-revision conflict without exposing server details or retrying the draft", async () => {
		const failure = Object.assign(
			new Error("internal compare-and-swap details"),
			{
				code: "CONFLICT",
				data: { expectedRevision: 3, currentRevision: 4 },
			},
		);
		const replaceOutput = vi.fn().mockRejectedValue(failure);
		const onWrite = vi.fn();
		const host = {
			...deps("owner", ["outputs.write"]),
			replaceOutput,
			onWrite,
		};
		const args = {
			slot: "opportunities",
			expectedRevision: 3,
			content: { kind: "document", blocks: [] },
		};
		expect(await handleAppRuntimeCall(host, "outputs.replace", args)).toEqual({
			ok: false,
			error: "revision_conflict",
			detail:
				"A newer revision (4) has been saved. Your changes have not replaced it",
		});
		expect(replaceOutput).toHaveBeenCalledOnce();
		expect(onWrite).not.toHaveBeenCalled();
		for (const other of [
			Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }),
			Object.assign(new Error("Unknown revision"), {
				code: "CONFLICT",
				data: { expectedRevision: 3, currentRevision: null },
			}),
		]) {
			replaceOutput.mockRejectedValueOnce(other);
			await expect(
				handleAppRuntimeCall(host, "outputs.replace", args),
			).rejects.toBe(other);
		}
	});

	it("keeps drafts only in panel memory, scoped to workspace, gadget, app revision and output", async () => {
		const host = draftHost();
		await handleAppRuntimeCall(host, "app.draft.write", {
			...draftFile,
			revision: 2,
			content: draftContent,
		});
		expect(
			await handleAppRuntimeCall(host, "app.draft.read", draftFile),
		).toEqual({
			ok: true,
			value: { revision: 2, content: canonicalizeOutputContent(draftContent) },
		});
		for (const scoped of [
			draftHost(),
			{ ...host, appRevisionId: "app-r2" },
			{
				...host,
				context: {
					...host.context,
					gadget: { ...host.context.gadget, id: "another-gadget" },
				},
			},
		])
			expect(
				await handleAppRuntimeCall(scoped, "app.draft.read", draftFile),
			).toEqual({ ok: true, value: null });
		expect(
			await handleAppRuntimeCall(
				{
					...host,
					context: { ...host.context, workspaceId: "another-workspace" },
				},
				"app.draft.read",
				draftFile,
			),
		).toMatchObject({ ok: false, error: "slot_unbound" });
		expect(
			await handleAppRuntimeCall(host, "app.draft.read", {
				...draftFile,
				outputId: "another-output",
			}),
		).toMatchObject({ ok: false, error: "slot_unbound" });
		await handleAppRuntimeCall(host, "app.draft.clear", draftFile);
		expect(
			await handleAppRuntimeCall(host, "app.draft.read", draftFile),
		).toEqual({ ok: true, value: null });
	});

	it("authorizes a fresh source read before restoring a draft and clears it on access failure", async () => {
		const host = draftHost();
		await handleAppRuntimeCall(host, "app.draft.write", {
			...draftFile,
			revision: 1,
			content: draftContent,
		});
		host.readOutput.mockRejectedValueOnce(new Error("Source denied"));
		await expect(
			handleAppRuntimeCall(host, "app.draft.read", draftFile),
		).rejects.toThrow("Source denied");
		expect(host.readOutput).toHaveBeenCalledExactlyOnceWith(outputId);
		expect(
			await handleAppRuntimeCall(host, "app.draft.read", draftFile),
		).toEqual({ ok: true, value: null });
	});

	it("exports text through the host without granting the sandbox navigation or HTML downloads", async () => {
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		const create = vi
			.spyOn(URL, "createObjectURL")
			.mockReturnValue("blob:export");
		const revoke = vi
			.spyOn(URL, "revokeObjectURL")
			.mockImplementation(() => {});
		vi.useFakeTimers();
		try {
			expect(
				await handleAppRuntimeCall(deps("use"), "app.download", {
					filename: "../sheet.csv",
					mimeType: "text/csv;charset=utf-8",
					text: "Value\r\n42",
				}),
			).toEqual({ ok: true, value: { filename: ".._sheet.csv" } });
			expect(create).toHaveBeenCalledOnce();
			expect(document.querySelector("a[download]")).toBeNull();
			await vi.runAllTimersAsync();
			expect(revoke).toHaveBeenCalledWith("blob:export");
			for (const [role, mimeType] of [
				["viewer", "text/plain"],
				["use", "text/html"],
			] as const) {
				expect(
					await handleAppRuntimeCall(deps(role), "app.download", {
						filename: "test",
						mimeType,
						text: "test",
					}),
				).toMatchObject({ ok: false });
			}
			expect(click).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
		}
	});
	it("downloads only a matching export reply from the running app", async () => {
		const iframe = document.createElement("iframe");
		document.body.append(iframe);
		const proxy = iframe.contentWindow!;
		const post = vi.spyOn(proxy, "postMessage").mockImplementation(() => {});
		const create = vi
			.spyOn(URL, "createObjectURL")
			.mockReturnValue("blob:export");
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		const format = {
			name: "CSV",
			mimeType: "text/csv",
			handler: "report",
		} as const;
		const controller = new AbortController();
		vi.useFakeTimers();

		function reply(
			id: string,
			text: string,
			source: Window = proxy,
			origin = window.location.origin,
		) {
			window.dispatchEvent(
				new MessageEvent("message", {
					source,
					origin,
					data: {
						jsonrpc: "2.0",
						method: APP_RUNTIME_EXPORT_RESULT_METHOD,
						params: { id, text },
					},
				}),
			);
		}

		try {
			const pending = requestAppRuntimeExport(
				proxy,
				format,
				"../a/b",
				controller.signal,
			);
			const { id } = post.mock.calls[0]![0].params;
			reply(id, "wrong frame", window);
			reply(id, "wrong origin", proxy, "https://different.example");
			reply("stale", "wrong request");
			reply(id, "value\n42");
			await pending;
			const blob = create.mock.calls[0]?.[0] as Blob;
			expect(blob.type).toBe("text/csv;charset=utf-8");
			expect(await blob.text()).toBe("value\n42");
			expect(click.mock.contexts[0]).toMatchObject({ download: "ab.csv" });

			const deliver = vi.fn(async () => {});
			const delivery = requestAppRuntimeExport(
				proxy,
				format,
				'../\\:*?"<>|\x00\x7f\x85 ',
				controller.signal,
				deliver,
			);
			reply(post.mock.lastCall![0].params.id, "value\n42");
			await delivery;
			expect(deliver).toHaveBeenCalledExactlyOnceWith({
				fileName: "export.csv",
				mimeType: "text/csv",
				text: "value\n42",
			});

			expect(click).toHaveBeenCalledOnce();
			await vi.runAllTimersAsync();
		} finally {
			iframe.remove();
			vi.useRealTimers();
			vi.restoreAllMocks();
		}
	});

	it("asks the workspace agent only for a signed-in person, from a declared app, on a click", async () => {
		const activation = { isActive: true };
		vi.stubGlobal("window", { navigator: { userActivation: activation } });
		try {
			const askAgent = vi.fn(async () => "turn-1");
			const declared = (role: AppRuntimeContext["role"]) => {
				const host = deps(role);
				host.context.capabilities = ["agent.ask"];
				return { ...host, askAgent };
			};
			const ask = { text: " Summarise these rows ", conversation: "current" };
			expect(
				await handleAppRuntimeCall(declared("use"), "agent.ask", ask),
			).toEqual({ ok: true, value: { turnId: "turn-1" } });
			expect(
				await handleAppRuntimeCall(
					{ ...deps("use"), askAgent },
					"agent.ask",
					ask,
				),
			).toMatchObject({ ok: false, error: "not_permitted" });
			expect(
				await handleAppRuntimeCall(declared("edit"), "agent.ask", ask),
			).toMatchObject({ ok: false, error: "not_permitted" });
			activation.isActive = false;
			expect(
				await handleAppRuntimeCall(declared("owner"), "agent.ask", ask),
			).toMatchObject({ ok: false, detail: "user_activation_required" });
			expect(askAgent).toHaveBeenCalledExactlyOnceWith({
				text: "Summarise these rows",
				conversation: "current",
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("updates only the reviewed version of a task linked to the granted source Doc", async () => {
		const activation = { isActive: true };
		vi.stubGlobal("window", { navigator: { userActivation: activation } });
		try {
			const host = deps("owner");
			host.context.capabilities = ["work.documentTasks.editLinked"];
			const task = {
				id: crypto.randomUUID(),
				version: 4,
				title: "Old name",
				description: null,
			};
			const readLinked = vi.fn(async (_source: string, id?: string) =>
				!id || id === task.id ? [task] : [],
			);
			const updateLinked = vi.fn(async () => {});
			const linkedHost = {
				...host,
				documentTasks: {
					list: vi.fn(),
					create: vi.fn(),
					readLinked,
					updateLinked,
				},
			};
			const source = { slot: resource.slot, sourceDocumentId: outputId };
			const input = {
				id: task.id,
				expectedWorkItemVersion: 4,
				title: "Correct name",
			};
			const update = (taskEdit = input, from = source) =>
				handleAppRuntimeCall(linkedHost, "work.documentTasks.updateLinked", {
					...from,
					task: taskEdit,
				});
			expect(
				await update(input, {
					...source,
					sourceDocumentId: crypto.randomUUID(),
				}),
			).toEqual({ ok: false, error: "not_permitted" });
			expect(await update({ ...input, id: crypto.randomUUID() })).toEqual({
				ok: false,
				error: "not_permitted",
			});
			expect(await update({ ...input, expectedWorkItemVersion: 3 })).toEqual({
				ok: false,
				error: "revision_conflict",
			});
			activation.isActive = false;
			expect(await update()).toEqual({ ok: false, error: "not_permitted" });
			expect(updateLinked).not.toHaveBeenCalled();
			activation.isActive = true;
			expect(await update()).toEqual({ ok: true, value: null });
			expect(updateLinked).toHaveBeenCalledExactlyOnceWith(input);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	describe("app.openLink", () => {
		const assign = vi.fn();
		const open = vi.fn();
		const location = {
			hostname: "os.example.test",
			origin: "https://os.example.test",
			assign,
		};

		beforeEach(() => {
			assign.mockClear();
			open.mockClear();
			vi.stubGlobal("window", {
				location,
				navigator: { userActivation: { isActive: true } },
				open,
			});
		});
		afterEach(() => vi.unstubAllGlobals());

		it.each([
			"https://os.example.test:8443/s/share",
			"https://os.example.test/s",
			"http://harbour.example.test/map",
		])("opens %s in an isolated tab, including for viewers", async (url) => {
			expect(
				await handleAppRuntimeCall(deps("viewer"), "app.openLink", { url }),
			).toEqual({
				ok: true,
				value: null,
			});
			expect(open).toHaveBeenCalledExactlyOnceWith(
				url,
				"_blank",
				"noopener,noreferrer",
			);
			expect(assign).not.toHaveBeenCalled();
		});

		it.each([
			"/outputs/9d47fb5f-3b46-473f-aee3-f8770b11b314",
			"/work/items/9d47fb5f-3b46-473f-aee3-f8770b11b314",
		])("opens the same-origin document record %s", async (url) => {
			expect(
				await handleAppRuntimeCall(deps("viewer"), "app.openLink", { url }),
			).toEqual({ ok: true, value: null });
			expect(assign).toHaveBeenCalledExactlyOnceWith(location.origin + url);
			expect(open).not.toHaveBeenCalled();
		});

		it.each([
			undefined,
			"/s/relative",
			"//other.example.test/outputs/9d47fb5f-3b46-473f-aee3-f8770b11b314",
			"javascript:void(0)",
			"http://localhost:3030/s/share",
			"https://user@os.example.test/s/share",
			"https://:password@os.example.test/s/share",
			"https://example.test/" + "x".repeat(4096),
		])("rejects an invalid link before navigation", async (url) => {
			expect(
				await handleAppRuntimeCall(deps("use"), "app.openLink", { url }),
			).toEqual({
				ok: false,
				error: "bad_arguments",
			});
			expect(assign).not.toHaveBeenCalled();
			expect(open).not.toHaveBeenCalled();
		});
	});

	it("reads a granted slot through the bound Output and nothing else", async () => {
		const host = deps("use");
		const readOutput = vi.fn(host.readOutput);
		expect(
			await handleAppRuntimeCall({ ...host, readOutput }, "outputs.read", {
				slot: "opportunities",
			}),
		).toMatchObject({ ok: true, value: { kind: "sheet" } });
		expect(
			await handleAppRuntimeCall({ ...host, readOutput }, "outputs.read", {
				slot: "other",
			}),
		).toEqual({ ok: false, error: "not_permitted", detail: "no_grant" });
		expect(
			await handleAppRuntimeCall(
				{ ...deps("viewer"), readOutput },
				"outputs.read",
				{
					slot: "opportunities",
				},
			),
		).toEqual({ ok: false, error: "not_permitted", detail: "role" });
		expect(readOutput).toHaveBeenCalledExactlyOnceWith(outputId);
	});

	it.each([
		null,
		{ method: "constructor" },
		{ method: "alarm" },
		{ method: "ratings", args: {} },
		{ method: "ratings", args: Array(51).fill(null) },
	])("refuses malformed server calls before dispatch: %j", async (args) => {
		const callServer = vi.fn();
		expect(
			await handleAppRuntimeCall(
				{ ...deps("use"), callServer },
				"app.call",
				args,
			),
		).toMatchObject({ ok: false, error: "bad_arguments" });
		expect(callServer).not.toHaveBeenCalled();
	});

	it("escapes a mixed-case closing script tag after installing the bridge", () => {
		const html = buildAppRuntimeDocument({
			"server.js": "",
			"client.js": "document.title='</ScRiPt><b>x'",
		});
		expect(html).toMatch(
			/window\.tedix=[\s\S]*document\.title='<\\\/script><b>/,
		);
	});
});

describe("changed-only saves through the host", () => {
	const patch = {
		kind: "sheet",
		ops: [
			{
				op: "set",
				path: ["workbook", "sheets", { id: "one" }, "rows", 4, 2],
				value: { input: "x", value: "x" },
			},
		],
	};
	const args = { slot: "opportunities", baseRevision: 4, patch };

	it("lets a link visitor who may edit save by slot, and one who may only look save nothing", async () => {
		const patchOutput = vi.fn(async () => ({ revision: { revision: 5 } }));
		const visitor = (
			role: AppRuntimeContext["role"],
			operations = ["outputs.read", "outputs.write"],
		) => ({
			...deps(role, operations),
			patchOutput,
			resources: [],
			serverResolvesSlots: true,
		});
		expect(
			await handleAppRuntimeCall(visitor("edit"), "outputs.patch", args),
		).toMatchObject({ ok: true });
		expect(patchOutput).toHaveBeenCalledExactlyOnceWith({
			workspaceId: resource.workspaceId,
			outputId: "",
			slot: "opportunities",
			baseRevision: 4,
			patch,
			explicit: false,
		});
		patchOutput.mockClear();
		expect(
			await handleAppRuntimeCall(
				visitor("use", ["outputs.read", "outputs.write", "outputs.patch"]),
				"outputs.patch",
				args,
			),
		).toMatchObject({ ok: false, error: "not_permitted" });
		expect(
			await handleAppRuntimeCall(visitor("edit"), "outputs.patch", {
				...args,
				slot: "other",
			}),
		).toMatchObject({ ok: false, error: "not_permitted" });
		expect(patchOutput).not.toHaveBeenCalled();
	});

	it("refuses a patch from an owner with only a read grant", async () => {
		const patchOutput = vi.fn();
		expect(
			await handleAppRuntimeCall(
				{ ...deps("owner"), patchOutput },
				"outputs.patch",
				args,
			),
		).toMatchObject({ ok: false, error: "not_permitted" });
		expect(patchOutput).not.toHaveBeenCalled();
	});
});

describe("private platform costs capability", () => {
	it("requires a declared capability and blocks share viewers", async () => {
		const input = { from: "2026-11-01", to: "2026-11-30" };
		const readPlatformCostMargin = vi.fn().mockResolvedValue({ meters: [] });
		const host: AppRuntimeHostDeps = { ...deps("use"), readPlatformCostMargin };
		await expect(
			handleAppRuntimeCall(host, "billing.platformCosts", input),
		).resolves.toEqual({ ok: false, error: "not_permitted" });
		host.context.capabilities = ["billing.platformCosts"];
		host.context.role = "viewer";
		await expect(
			handleAppRuntimeCall(host, "billing.platformCosts", input),
		).resolves.toEqual({ ok: false, error: "not_permitted" });
		expect(readPlatformCostMargin).not.toHaveBeenCalled();
		host.context.role = "use";
		await expect(
			handleAppRuntimeCall(host, "billing.platformCosts", input),
		).resolves.toEqual({ ok: true, value: { meters: [] } });
	});
});
