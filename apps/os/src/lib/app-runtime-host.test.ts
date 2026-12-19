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
import { buildAppRuntimeDocument } from "./app-runtime-document";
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

const context = (role: AppRuntimeContext["role"]): AppRuntimeContext =>
	appRuntimeContextFromManifest(
		{
			entry: "tedix:runtime/v1",
			capabilities: [],
			resourceGrants: [{ slot: "opportunities", operations: ["outputs.read"] }],
			config: { version: 1, settings: { reviewer: "Maya" } },
		},
		{
			workspaceId: resource.workspaceId,
			gadget: { id: "g-1", name: "Opportunity cards", revision: 1 },
			role,
		},
	);

function deps(role: AppRuntimeContext["role"], reads: string[] = []) {
	return {
		context: context(role),
		resources: [resource],
		readOutput: async (id: string) => {
			reads.push(id);
			return canonicalizeOutputContent({
				kind: "sheet" as const,
				columns: ["#"],
				rows: [[1]],
			});
		},
	};
}

describe("app runtime host", () => {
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
			...deps("owner"),
			liveOutput: vi.fn(),
		};
		host.context.grants = [
			{ slot: "opportunities", operations: ["outputs.read", "outputs.write"] },
		];
		const args = { slot: "opportunities", action: "join" };
		for (const [action, failure, code] of [
			[
				"join",
				new Error(
					"This document is too large to share live; changes still save normally.",
				),
				"too_large",
			],
			["ops", new Error("You can no longer edit this file."), "not_permitted"],
			["join", new Error("Internal room failure"), "host_unavailable"],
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
		const host = { ...deps("owner"), replaceOutput, onWrite };
		host.context.grants = [
			{ slot: "opportunities", operations: ["outputs.write"] },
		];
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
			Object.assign(new Error("File moved"), { code: "CONFLICT" }),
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
		const drafts = new Map<string, AppRuntimeDraft>();
		const base = deps("owner");
		const host: AppRuntimeHostDeps = {
			...base,
			drafts,
			appRevisionId: "app-r1",
			context: {
				...base.context,
				grants: [
					{
						slot: "opportunities",
						operations: ["outputs.read", "outputs.write"],
					},
				],
			},
		};
		const args = { slot: "opportunities", outputId };
		const content = {
			kind: "sheet" as const,
			columns: ["Draft"],
			rows: [["Unsaved"]],
		};
		expect(
			await handleAppRuntimeCall(host, "app.draft.write", {
				...args,
				revision: 2,
				content,
			}),
		).toEqual({ ok: true, value: null });
		expect(drafts.size).toBe(1);
		expect(await handleAppRuntimeCall(host, "app.draft.read", args)).toEqual({
			ok: true,
			value: { revision: 2, content: canonicalizeOutputContent(content) },
		});
		for (const scoped of [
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
				await handleAppRuntimeCall(scoped, "app.draft.read", args),
			).toEqual({ ok: true, value: null });
		expect(
			await handleAppRuntimeCall(
				{
					...host,
					context: { ...host.context, workspaceId: "another-workspace" },
				},
				"app.draft.read",
				args,
			),
		).toMatchObject({ ok: false, error: "slot_unbound" });
		expect(
			await handleAppRuntimeCall(host, "app.draft.read", {
				...args,
				outputId: "another-output",
			}),
		).toMatchObject({ ok: false, error: "slot_unbound" });
		await handleAppRuntimeCall(host, "app.draft.clear", args);
		expect(drafts.size).toBe(0);
	});

	it("authorizes a fresh source read before restoring a draft and clears it on access failure", async () => {
		const drafts = new Map<string, AppRuntimeDraft>();
		const base = deps("owner");
		const host: AppRuntimeHostDeps = {
			...base,
			drafts,
			appRevisionId: "app-r1",
			context: {
				...base.context,
				grants: [
					{
						slot: "opportunities",
						operations: ["outputs.read", "outputs.write"],
					},
				],
			},
			readOutput: vi.fn(base.readOutput),
		};
		const args = { slot: "opportunities", outputId };
		expect(await handleAppRuntimeCall(host, "app.draft.read", args)).toEqual({
			ok: true,
			value: null,
		});
		expect(host.readOutput).not.toHaveBeenCalled();
		await handleAppRuntimeCall(host, "app.draft.write", {
			...args,
			revision: 1,
			content: { kind: "sheet", columns: ["Draft"], rows: [] },
		});
		await handleAppRuntimeCall(host, "app.draft.read", args);
		expect(host.readOutput).toHaveBeenCalledWith(outputId);
		host.readOutput = vi.fn().mockRejectedValue(new Error("Source denied"));
		await expect(
			handleAppRuntimeCall(host, "app.draft.read", args),
		).rejects.toThrow("Source denied");
		expect(drafts.size).toBe(0);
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
			expect(click).toHaveBeenCalledOnce();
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
			const { id, handler } = post.mock.calls[0]![0].params;
			expect(handler).toBe("report");
			reply(id, "wrong frame", window);
			reply(id, "wrong origin", proxy, "https://different.example");
			reply("stale", "wrong request");
			expect(click).not.toHaveBeenCalled();
			reply(id, "value\n42");
			await expect(pending).resolves.toBeUndefined();
			expect(create.mock.calls[0]?.[0]).toMatchObject({
				type: "text/csv;charset=utf-8",
			});
			expect(click.mock.contexts[0]).toMatchObject({ download: "ab.csv" });

			for (const [appName, fileName] of [
				["My app", "My app.csv"],
				["", "export.csv"],
				['../\\:*?"<>|\x00\x7f\x85 ', "export.csv"],
			] as const) {
				const deliver = vi.fn(async () => {});
				const delivery = requestAppRuntimeExport(
					proxy,
					format,
					appName,
					controller.signal,
					deliver,
				);
				reply(post.mock.lastCall![0].params.id, "value\n42");
				await delivery;
				expect(deliver).toHaveBeenCalledExactlyOnceWith({
					fileName,
					mimeType: "text/csv",
					text: "value\n42",
				});
			}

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
			const agentStatus = vi.fn(() => ({
				status: "done" as const,
				text: "Three rows.",
			}));
			const declared = (role: AppRuntimeContext["role"]) => ({
				...deps(role),
				context: { ...context(role), capabilities: ["agent.ask"] },
				askAgent,
				agentStatus,
			});
			const ask = { text: " Summarise these rows ", conversation: "current" };
			expect(
				await handleAppRuntimeCall(declared("use"), "agent.ask", ask),
			).toEqual({ ok: true, value: { turnId: "turn-1" } });
			expect(askAgent).toHaveBeenCalledExactlyOnceWith({
				text: "Summarise these rows",
				conversation: "current",
			});
			expect(
				await handleAppRuntimeCall(declared("use"), "agent.status", {
					turnId: "turn-1",
				}),
			).toEqual({ ok: true, value: { status: "done", text: "Three rows." } });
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
			expect(askAgent).toHaveBeenCalledOnce();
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
			"https://other.example.test/s/share",
			"https://os.example.test:8443/s/share",
			"https://os.example.test/settings",
			"https://os.example.test/s",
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
			undefined,
			"/s/relative",
			"javascript:void(0)",
			"data:text/plain,example",
			"http://example.test/",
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
		const reads: string[] = [];
		expect(
			await handleAppRuntimeCall(deps("use", reads), "outputs.read", {
				slot: "opportunities",
			}),
		).toMatchObject({ ok: true, value: { kind: "sheet" } });
		expect(reads).toEqual([outputId]);
		expect(
			await handleAppRuntimeCall(deps("use"), "outputs.read", {
				slot: "other",
			}),
		).toEqual({ ok: false, error: "not_permitted", detail: "no_grant" });
		expect(
			await handleAppRuntimeCall(deps("viewer"), "outputs.read", {
				slot: "opportunities",
			}),
		).toEqual({ ok: false, error: "not_permitted", detail: "role" });
		expect(
			await handleAppRuntimeCall(deps("use"), "outputs.read", {}),
		).toMatchObject({ ok: false, error: "bad_arguments" });
	});

	it.each([
		null,
		{},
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

	it.each(["</script", "</SCRIPT", "</ScRiPt"])(
		"escapes %s while keeping client.js after the bridge",
		(close) => {
			const html = buildAppRuntimeDocument({
				"server.js": "",
				"client.js": `document.title='${close}><b>x'`,
			});
			expect(html).toContain("window.tedix=");
			expect(html.indexOf("window.tedix=")).toBeLessThan(
				html.indexOf("document.title"),
			);
			expect(html).not.toContain("'</script><b>");
			expect(html).toContain("<\\/script><b>");
		},
	);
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
	const host = (
		role: AppRuntimeContext["role"],
		operations: string[],
		extra: Partial<AppRuntimeHostDeps> = {},
	) => {
		const base = deps(role);
		base.context.grants = [{ slot: "opportunities", operations }];
		return { ...base, ...extra } as AppRuntimeHostDeps;
	};
	const saved = {
		output: { id: outputId },
		revision: { id: "r5", revision: 5 },
		mergedWith: null,
		catchUp: null,
	};

	it("lets a link visitor who may edit save by slot, and one who may only look save nothing", async () => {
		const patchOutput = vi.fn(async () => saved);
		const args = { slot: "opportunities", baseRevision: 4, patch };
		const visitor = (role: AppRuntimeContext["role"]) => ({
			...host(role, ["outputs.read", "outputs.write"], { patchOutput }),
			resources: [],
			serverResolvesSlots: true,
		});
		expect(
			await handleAppRuntimeCall(visitor("edit"), "outputs.patch", args),
		).toEqual({ ok: true, value: saved });
		expect(patchOutput).toHaveBeenCalledWith({
			workspaceId: resource.workspaceId,
			outputId: "",
			slot: "opportunities",
			baseRevision: 4,
			patch,
			explicit: false,
		});
		patchOutput.mockClear();
		expect(
			await handleAppRuntimeCall(visitor("use"), "outputs.patch", args),
		).toMatchObject({ ok: false, error: "not_permitted" });
		expect(
			await handleAppRuntimeCall(visitor("edit"), "outputs.patch", {
				...args,
				slot: "other",
			}),
		).toMatchObject({ ok: false, error: "not_permitted" });
		expect(patchOutput).not.toHaveBeenCalled();
	});

	it("refuses a patch from a role or grant that may not write before any call", async () => {
		const patchOutput = vi.fn(async () => saved);
		const args = { slot: "opportunities", baseRevision: 4, patch };
		expect(
			await handleAppRuntimeCall(
				host("use", ["outputs.read", "outputs.write", "outputs.patch"], {
					patchOutput,
				}),
				"outputs.patch",
				args,
			),
		).toMatchObject({ ok: false, error: "not_permitted" });
		expect(
			await handleAppRuntimeCall(
				host("owner", ["outputs.read"], { patchOutput }),
				"outputs.patch",
				args,
			),
		).toMatchObject({ ok: false, error: "not_permitted" });
		const owner = host("owner", ["outputs.read", "outputs.write"], {
			patchOutput,
		});
		expect(
			await handleAppRuntimeCall(owner, "outputs.patch", {
				...args,
				slot: "elsewhere",
			}),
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
