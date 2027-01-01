import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { LiveChangeNotice } from "@tedix/api-contract/schemas/dispatcher-health";
import { installLiveQueryUpdates } from "@/lib/live-changes";
import { setOsFormattingPreferences } from "@/lib/format";
import { outputMetric } from "./outputs-labels";
import { OutputsPage } from "./outputs-page";

it("uses German singular and plural file counts and preserves the English wording", () => {
	const metric = (rowCount: number, sheetCount: number) =>
		outputMetric({
			kind: "sheet",
			columns: [],
			rows: [],
			columnCount: 0,
			rowCount,
			sheetCount,
		});
	try {
		setOsFormattingPreferences({ locale: "de-DE", timezone: null });
		expect(metric(1, 2)).toBe("1 Zeile · 2 Tabellenblätter");
		expect(metric(2, 1)).toBe("2 Zeilen · 1 Tabellenblatt");
		expect(metric(0, 1)).toBe("0 Zeilen · 1 Tabellenblatt");
		setOsFormattingPreferences({ locale: "en-US", timezone: null });
		expect(metric(1, 2)).toBe("1 rows · 2 sheets");
	} finally {
		setOsFormattingPreferences({ locale: null, timezone: null });
	}
});

const { library, workspaces, apps, stream, received } = vi.hoisted(() => ({
	stream: vi.fn(),
	library: vi.fn(),
	workspaces: vi.fn().mockResolvedValue({ items: [] }),
	apps: vi.fn(),
	received: vi.fn().mockResolvedValue({ items: [] }),
}));

vi.mock("@/lib/api", async (importOriginal) => {
	const api = await importOriginal<typeof import("@/lib/api")>();
	// Other operations still supply their generated keys to the live stream.
	const override = (base: object, overrides: object) =>
		new Proxy(overrides, {
			get: (target, key) =>
				Reflect.has(target, key)
					? Reflect.get(target, key)
					: Reflect.get(base, key),
		});
	return {
		...api,
		osSupervisorStream: stream,
		osApi: override(api.osApi, {
			userProfile: { getMine: async () => ({ id: "me" }) },
			osShares: { shares: { received } },
			osWorkspaces: override(api.osApi.osWorkspaces, {
				outputs: override(api.osApi.osWorkspaces.outputs, {
					library,
					restore: vi.fn(),
				}),
				workspaces: override(api.osApi.osWorkspaces.workspaces, {
					list: workspaces,
				}),
				gadgets: override(api.osApi.osWorkspaces.gadgets, { list: apps }),
			}),
		}),
	};
});
vi.mock("@tanstack/react-router", () => ({
	useLocation: () => undefined,
	useNavigate: vi.fn(),
	useRouter: () => ({
		buildLocation: ({
			params,
		}: {
			params: { outputId?: string; workspaceId?: string };
		}) => ({
			href: params.workspaceId
				? `/workspace/${params.workspaceId}`
				: `/outputs/${params.outputId}`,
		}),
	}),
}));
vi.mock("@/components/create-document-dialog", () => ({
	NewResourceMenu: () => <span>New resource</span>,
}));
vi.mock("@/components/output-dialogs", () => ({
	DeleteOutputDialog: () => null,
	RenameDialog: () => null,
}));
vi.mock("@/components/share-controls", () => ({ ShareDialog: () => null }));
vi.mock("@/components/outputs-webmcp-tools", () => ({
	useOutputsWebMcpTools: vi.fn(),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { role: "viewer", permissions } },
	}),
}));
vi.mock("@/lib/use-output-library-mutations", () => ({
	useOutputLibraryMutations: () => ({
		archive: { isPending: false },
		rename: { isPending: false },
		remove: { isPending: false },
	}),
}));
vi.mock("@/components/workspace-app-cards", () => ({
	WorkspaceAppCard: ({ gadget }: { gadget: { name: string } }) => (
		<span>{gadget.name}</span>
	),
}));
(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const permissions = ["os:read"];
function file(id: string, title: string) {
	return {
		output: {
			id,
			title,
			kind: "document",
			status: "active",
			workspaceId: null,
			updatedAt: "2026-01-01T00:00:00Z",
		},
		workspace: null,
		scope: "mine",
		preview: { kind: "metadata" },
	};
}

it("counts matching files shared with you in the All and Documents tabs", async () => {
	library.mockResolvedValue({ items: [], truncated: false });
	workspaces.mockResolvedValue({ items: [] });
	apps.mockResolvedValue({ items: [] });
	received.mockResolvedValue({
		items: [
			{
				id: "share-1",
				resourceType: "output",
				resourceId: "shared-doc",
				title: "Quarterly plan",
				outputKind: "document",
				role: "viewer",
				path: "/s/shared-doc",
				sharedByName: "Colleague",
				sharedAt: "2026-01-01T00:00:00Z",
				unread: false,
			},
		],
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	const waitFor = async (assertion: () => void) =>
		vi.waitFor(async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			assertion();
		});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		await waitFor(() => expect(host.textContent).toContain("Quarterly plan"));
		const tab = (label: string) =>
			[...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
				(candidate) => candidate.textContent?.startsWith(label),
			)!;
		expect(tab("All").textContent).toBe("All 1");
		expect(tab("Documents").textContent).toBe("Documents 1");
		act(() => tab("Documents").click());
		expect(host.textContent).toContain("Quarterly plan");

		const input = host.querySelector<HTMLInputElement>(
			"input[aria-label='Search files']",
		)!;
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, "Quarterly plan");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await waitFor(() =>
			expect(tab("Documents").textContent).toBe("Documents 1"),
		);
	} finally {
		act(() => root.unmount());
		client.clear();
		received.mockResolvedValue({ items: [] });
	}
});

it("shows the shared mark on an owner's file and removes it after the list refreshes", async () => {
	let isShared = true;
	library.mockImplementation(async () => ({
		items: [
			{
				...file("owner-doc", "Owner's plan"),
				...(isShared ? { shared: true } : {}),
			},
		],
		truncated: false,
	}));
	workspaces.mockResolvedValue({ items: [] });
	apps.mockResolvedValue({ items: [] });
	received.mockResolvedValue({ items: [] });
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(
				host.querySelector('[aria-label="Shared with other people"]'),
			).not.toBeNull(),
		);

		isShared = false;
		await act(async () => {
			await client.invalidateQueries();
		});
		await vi.waitFor(() =>
			expect(
				host.querySelector('[aria-label="Shared with other people"]'),
			).toBeNull(),
		);
	} finally {
		act(() => root.unmount());
		client.clear();
	}
});

it("finds a file outside the initial 200 and restores the recent list when search is cleared", async () => {
	const recentFiles = Array.from({ length: 200 }, (_, index) =>
		file(`recent-${index}`, `Recent file ${index}`),
	);
	const olderFile = file("older", "Last year's budget");
	library.mockImplementation(({ search }: { search?: string }) => {
		const matches = [...recentFiles, olderFile].filter(
			(item) => !search || item.output.title.toLowerCase().includes(search),
		);
		return { items: matches.slice(0, 200), truncated: matches.length > 200 };
	});

	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	const waitFor = async (assertion: () => void) =>
		vi.waitFor(async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			assertion();
		});
	const searchFor = (value: string) => {
		const input = host.querySelector<HTMLInputElement>(
			"input[aria-label='Search files']",
		)!;
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		await waitFor(() => expect(host.textContent).toContain("Recent file 0"));
		expect(host.textContent).not.toContain(olderFile.output.title);

		searchFor("Last year");
		searchFor(`  ${olderFile.output.title}  `);
		expect(library).toHaveBeenCalledTimes(1);
		expect(host.textContent).not.toContain("No matching files");
		await waitFor(() =>
			expect(host.textContent).toContain(olderFile.output.title),
		);
		expect(library.mock.calls.map(([input]) => input)).toEqual([
			{ status: "active", limit: 200, includeMakers: true },
			{
				status: "active",
				limit: 200,
				search: olderFile.output.title.toLowerCase(),
			},
		]);

		searchFor("");
		expect(host.textContent).toContain("Recent file 0");
		expect(host.textContent).not.toContain(olderFile.output.title);

		library.mockImplementation(({ search, before }) => {
			expect(search).toBe("lighthouse passage");
			if (before?.outputId === "pdf")
				return {
					items: [file("title", "Passage to the Lighthouse")],
					truncated: false,
				};
			return {
				items: [
					{
						...file("doc", "Journal"),
						match: { index: 2, snippet: "The lighthouse passage was clear." },
					},
					{ ...file("pdf", "Chart.pdf"), fileKind: "pdf" },
				],
				truncated: true,
			};
		});
		searchFor("Lighthouse passage");
		await waitFor(() =>
			expect(host.textContent).toContain("Passage to the Lighthouse"),
		);
		expect(host.textContent).toContain("The lighthouse passage was clear.");
		expect(host.querySelector("[data-file-open]")?.textContent).toBe(
			"Passage to the Lighthouse",
		);
		const pdf = [
			...host.querySelectorAll<HTMLButtonElement>("[role=tab]"),
		].find((tab) => tab.textContent?.includes("PDF"));
		expect(pdf?.textContent).toContain("1");
		act(() => pdf!.click());
		expect(host.textContent).toContain("Chart.pdf");
		expect(host.textContent).not.toContain("Journal");
	} finally {
		act(() => root.unmount());
		client.clear();
	}
});

it("refreshes loaded search pages on notices and keeps focus until a file disappears", async () => {
	vi.useFakeTimers();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	let publish!: (notice: LiveChangeNotice) => void;
	stream.mockImplementation(
		async (_input, { signal }: { signal: AbortSignal }) =>
			new ReadableStream<LiveChangeNotice>({
				start(controller) {
					publish = (notice) => controller.enqueue(notice);
					publish("connected");
					signal.addEventListener("abort", () => controller.close(), {
						once: true,
					});
				},
			}),
	);
	const lost = {
		...file("lost", "Private journal"),
		match: { index: 0, snippet: "Confidential lighthouse passage" },
	};
	const kept = file("kept", "Lighthouse log");
	const obsolete = file("obsolete", "Old journal");
	const archived = file("archived", "Lighthouse notes");
	let firstPage = [lost, obsolete, archived];
	let secondPage = [kept];
	let pendingPage: Promise<void> | undefined;
	library.mockClear().mockImplementation(async ({ search, before }) => {
		if (!search)
			return { items: [...firstPage, ...secondPage], truncated: false };
		if (before) await pendingPage;
		return before
			? { items: secondPage, truncated: false }
			: { items: firstPage, truncated: secondPage.length > 0 };
	});
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const client = new QueryClient();
	const uninstall = installLiveQueryUpdates(client);
	const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
	const link = (id: string) =>
		host.querySelector<HTMLAnchorElement>(`[data-file-open="${id}"]`);
	const documents = () =>
		[...host.querySelectorAll<HTMLButtonElement>("[role=tab]")].find((tab) =>
			tab.textContent?.startsWith("Documents"),
		)!;
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		await advance(1_000);
		const input = host.querySelector<HTMLInputElement>(
			"input[aria-label='Search files']",
		)!;
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, "Lighthouse");
			input.dispatchEvent(new Event("input", { bubbles: true }));
			documents().click();
		});
		// React commits each fetched page before requesting another one.
		await advance(300);
		await advance(10);
		expect(documents().textContent).toBe("Documents 4");
		expect(link("kept")).toBeTruthy();
		act(() => link("lost")!.focus());
		const page = host.querySelector<HTMLElement>(".outputs-library")!;
		page.scrollTop = 42;

		// A new version drops a match, and an archive removes a result. The
		// next cursor now comes from the updated page one.
		firstPage = [lost];
		secondPage = [file("kept", "Lighthouse log renamed")];
		const gate = Promise.withResolvers<void>();
		pendingPage = gate.promise;
		publish("revisions");
		await advance(3_100);
		expect(library).toHaveBeenLastCalledWith(
			expect.objectContaining({
				before: expect.objectContaining({ outputId: "lost" }),
			}),
			expect.anything(),
		);
		expect(link("obsolete")).toBeTruthy();
		expect(document.activeElement).toBe(link("lost"));
		gate.resolve();
		await advance(10);
		expect(link("obsolete")).toBeNull();
		expect(link("archived")).toBeNull();
		expect(link("kept")?.textContent).toBe("Lighthouse log renamed");
		expect(document.activeElement).toBe(link("lost"));
		expect(documents().textContent).toBe("Documents 2");

		firstPage = secondPage;
		secondPage = [];
		publish("access");
		await advance(3_100);
		expect(link("lost")).toBeNull();
		expect(host.textContent).not.toContain(lost.match.snippet);
		expect(documents().textContent).toBe("Documents 1");
		expect(documents().getAttribute("aria-selected")).toBe("true");
		expect(input.value).toBe("Lighthouse");
		expect(document.activeElement).toBe(link("kept"));
		expect(page.scrollTop).toBe(42);
	} finally {
		uninstall();
		act(() => root.unmount());
		host.remove();
		client.clear();
		hidden.mockRestore();
		vi.useRealTimers();
	}
});

it("moves search focus to the open file link in list and grid and stays in search otherwise", async () => {
	const duplicates = ["budget", "report"].map((id) => {
		const item = file(id, "Quarterly budget");
		return {
			...item,
			output: { ...item.output, workspaceId: "finance", folderPath: id },
			workspace: { id: "finance", name: "Finance", status: "archived" },
		};
	});
	library.mockImplementation(({ search }) => ({
		items:
			search === "no such file"
				? []
				: [...duplicates, file("annual", "Annual report")],
		truncated: false,
	}));
	permissions.push("os:author");
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const client = new QueryClient();
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		const input = host.querySelector<HTMLInputElement>(
			"[aria-label='Search files']",
		)!;
		await vi.waitFor(async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(host.querySelector("a[href='/outputs/budget']")).not.toBeNull();
		});
		const search = (value: string) => {
			input.focus();
			act(() => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)?.set?.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		};
		const press = (key: string) => {
			act(() => {
				document.activeElement?.dispatchEvent(
					new KeyboardEvent("keydown", {
						key,
						bubbles: true,
						cancelable: true,
					}),
				);
			});
		};
		for (const layout of ["List view", "Grid view"]) {
			const toggle = host.querySelector<HTMLButtonElement>(
				`[aria-label='${layout}']`,
			)!;
			act(() => toggle.click());
			expect(toggle.getAttribute("aria-pressed")).toBe("true");
			search("Quarterly");
			await vi.waitFor(async () => {
				await act(async () => {
					await new Promise((resolve) => setTimeout(resolve, 0));
				});
				expect(host.querySelector("a[href='/outputs/budget']")).not.toBeNull();
				expect(host.querySelector("a[href='/outputs/report']")).not.toBeNull();
			});
			press("ArrowDown");
			expect(document.activeElement).toBe(
				host.querySelector("a[href='/outputs/budget']"),
			);
			expect(
				document.activeElement?.getAttribute("aria-description"),
			).toContain("Finance · budget");
			press("ArrowDown");
			expect(document.activeElement).toBe(
				host.querySelector("a[href='/outputs/report']"),
			);
			expect(
				document.activeElement?.getAttribute("aria-description"),
			).toContain("Finance · report");
			press("ArrowUp");
			press("ArrowUp");
			expect(document.activeElement).toBe(input);
		}

		act(() =>
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "Select")!
				.click(),
		);
		input.focus();
		press("ArrowDown");
		press("Enter");
		expect(document.activeElement).toBe(input);
		expect(
			host
				.querySelector("[aria-label='Select Quarterly budget']")
				?.getAttribute("aria-pressed"),
		).toBe("false");

		search("No such file");
		await vi.waitFor(async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(host.textContent).toContain("No matching files");
		});
		press("ArrowDown");
		press("Enter");
		expect(document.activeElement).toBe(input);
	} finally {
		permissions.splice(1);
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("selects a named maker and fetches their files beyond the recent list", async () => {
	const maker = { kind: "tedi", id: "reporter", name: "Reporter" } as const;
	const older = {
		...file("older", "Quarterly report"),
		creatorName: maker.name,
		output: {
			...file("older", "Quarterly report").output,
			createdByKind: maker.kind,
			createdById: maker.id,
		},
	};
	library.mockClear().mockImplementation(async (input) =>
		input.maker
			? { items: [older], truncated: false }
			: {
					items: [file("recent", "Someone else's file")],
					truncated: true,
					makers: [maker],
				},
	);
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const client = new QueryClient();
	const wait = (assertion: () => void) =>
		vi.waitFor(async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			assertion();
		});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		await wait(() => expect(host.textContent).toContain("Someone else's file"));
		const trigger = host.querySelector<HTMLButtonElement>(
			"[aria-label='Filter files: Yours and shared']",
		)!;
		await act(async () => {
			trigger.dispatchEvent(
				new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
			);
		});
		const option = [
			...document.querySelectorAll<HTMLElement>("[role='menuitem']"),
		].find((item) => item.textContent?.includes(maker.name));
		expect(option).toBeDefined();
		await act(async () => option?.click());
		await wait(() => expect(host.textContent).toContain("Quarterly report"));
		expect(host.textContent).not.toContain("Someone else's file");
		expect(library).toHaveBeenCalledWith(
			expect.objectContaining({ maker: { kind: "tedi", id: "reporter" } }),
			expect.anything(),
		);
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("drops a stale app after its workspace disappears and keeps other apps usable", async () => {
	library.mockResolvedValue({ items: [] });
	workspaces.mockResolvedValue({
		items: [
			{ id: "a", name: "One" },
			{ id: "b", name: "Two" },
		],
	});
	let missing = false;
	apps.mockImplementation(async ({ workspaceId, excludeOutputEditors }) => {
		if (missing && workspaceId === "a")
			throw Object.assign(new Error("Missing"), { code: "NOT_FOUND" });
		return {
			items: [
				{
					id: workspaceId,
					name: workspaceId === "a" ? "Old dashboard" : "Active dashboard",
				},
				...(!excludeOutputEditors
					? [{ id: "editor", name: "Doc · Untitled" }]
					: []),
			],
		};
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const wait = async (text: string) =>
		vi.waitFor(async () => {
			await act(async () => {
				await new Promise((r) => setTimeout(r, 0));
			});
			expect(host.textContent).toContain(text);
		});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		await wait("Old dashboard");
		expect(host.textContent).not.toContain("Doc · Untitled");
		missing = true;
		await act(async () => {
			await client.invalidateQueries();
		});
		await wait("Try again");
		expect(host.textContent).toContain("Active dashboard");
		expect(host.textContent).not.toContain("Old dashboard");
		expect(host.textContent).not.toContain("Apps are unavailable");
		missing = false;
		act(() =>
			host
				.querySelector<HTMLButtonElement>('[data-slot="load-error"] button')!
				.click(),
		);
		await wait("Old dashboard");
	} finally {
		act(() => root.unmount());
		client.clear();
		workspaces.mockResolvedValue({ items: [] });
	}
});

it("shows archive attribution instead of edit time and orders dated archives first", async () => {
	const archivedAt = new Date(Date.now() - 180_000).toISOString();
	const legacy = file("legacy", "Legacy archive");
	const attributed = file("attributed", "Shared archive");
	library.mockImplementation(({ status }) => ({
		items:
			status === "archived"
				? [
						{
							...legacy,
							output: {
								...legacy.output,
								status,
								updatedAt: new Date().toISOString(),
							},
						},
						{
							...attributed,
							output: {
								...attributed.output,
								status,
								workspaceId: "active-space",
							},
							workspace: {
								id: "active-space",
								name: "Active workspace",
								status: "active",
							},
							archivedAt,
							archivedByName: "Alex Reader",
						},
					]
				: [],
		truncated: false,
	}));
	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		const archivedTab = [
			...host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
		].find((tab) => tab.textContent?.startsWith("Archived"))!;
		act(() => archivedTab.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toContain("Archived by Alex Reader · 3m ago");
		});
		const links = [...host.querySelectorAll("[data-file-open]")];
		expect(links.map((link) => link.textContent)).toEqual([
			"Shared archive",
			"Legacy archive",
		]);
		expect(links[0]?.getAttribute("href")).toBe("/outputs/attributed");
		expect(
			[...host.querySelectorAll("time")].map((time) => time.dateTime),
		).toEqual([archivedAt]);
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("only offers New once a viewer has an explicit author grant", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	library.mockResolvedValue({ items: [], truncated: false });
	const render = () =>
		act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			),
		);
	try {
		await render();
		expect(host.textContent).not.toContain("New resource");
		permissions.push("os:author");
		await render();
		expect(host.textContent).toContain("New resource");
	} finally {
		permissions.splice(1);
		await act(async () => root.unmount());
		client.clear();
	}
});
