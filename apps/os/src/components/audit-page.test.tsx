import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { encodeAuditCursor } from "@tedix/api-contract/schemas/audit-cursor";
import {
	AUDIT_DEFAULT_FILTERS,
	AUDIT_DEFAULT_SEARCH,
	auditSearchInput,
	type AuditSearch,
} from "@/lib/audit-search";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { Collection } from "@/components/kumo/page";
import { AUDIT_PAGE_SIZE } from "@/lib/audit-search";
import { auditSearchQueryOptions } from "@/lib/os-query-options";
import { describe, expect, it } from "vite-plus/test";
import {
	auditActionLabel,
	actorLabel,
	actorTone,
	actorTypeLabel,
	AuditActorChip,
	auditActorOptions,
	type AuditEvent,
	AuditEventDetails,
	AuditEventRow,
	AuditEventTable,
	AuditFilters,
	AuditPage,
	FACET_LIMIT,
	formatAuditMetadata,
	resourceTypeFacets,
} from "./audit-page";

function renderAuditPage() {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	client.setQueryData(
		auditSearchQueryOptions({ limit: AUDIT_PAGE_SIZE }).queryKey,
		{
			data: [
				baseEvent,
				event({
					id: "22222222-2222-4222-8222-222222222223",
					resourceType: "app",
				}),
			],
			pagination: { total: 2, limit: AUDIT_PAGE_SIZE, offset: 0 },
		} as never,
	);
	return new DOMParser().parseFromString(
		renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<AuditPage search={AUDIT_DEFAULT_SEARCH} onSearchChange={() => {}} />
			</QueryClientProvider>,
		),
		"text/html",
	);
}
const kumoClass = (element: React.ReactElement) =>
	new DOMParser().parseFromString(renderToStaticMarkup(element), "text/html")
		.body.firstElementChild?.className;

const baseEvent: AuditEvent = {
	id: "11111111-1111-4111-8111-111111111111",
	organizationId: "22222222-2222-4222-8222-222222222222",
	actorId: "33333333-3333-4333-8333-333333333333",
	actorType: "tedi",
	action: "record_skill",
	resourceType: "skill",
	resourceId: "44444444-4444-4444-8444-444444444444",
	metadata: { toolId: "record_skill" },
	ipAddress: null,
	userAgent: null,
	timestamp: "2026-08-12T10:00:00.000Z",
};

function event(overrides: Partial<AuditEvent>): AuditEvent {
	return { ...baseEvent, ...overrides };
}

describe("actorTone", () => {
	it("marks humans active, tedis done, external agents warn", () => {
		expect(actorTone("user")).toBe("active");
		expect(actorTone("tedi")).toBe("done");
		expect(actorTone("external_agent")).toBe("warn");
	});

	it("keeps machine actors neutral — machine writes are normal, not warnings", () => {
		expect(actorTone("service")).toBe("neutral");
		expect(actorTone("m2m")).toBe("neutral");
		expect(actorTone("api_key")).toBe("neutral");
		expect(actorTone("kernel")).toBe("neutral");
		expect(actorTone("anonymous")).toBe("neutral");
	});
});

describe("actorTypeLabel", () => {
	it("sentence-cases ordinary actor types", () => {
		expect(actorTypeLabel("user")).toBe("Person");
		expect(actorTypeLabel("external_agent")).toBe("Coding assistant");
		expect(actorTypeLabel("kernel")).toBe("Tedix");
	});

	it("preserves acronym casings sentenceCase would mangle", () => {
		expect(actorTypeLabel("api_key")).toBe("API key");
		expect(actorTypeLabel("m2m")).toBe("M2M");
	});
});

describe("actorLabel", () => {
	it("resolves tedi actors through the shared name map", () => {
		expect(
			actorLabel(baseEvent, {
				"33333333-3333-4333-8333-333333333333": "CTO",
			}),
		).toBe("CTO");
		expect(actorLabel(baseEvent)).toBe("Name unavailable");
	});

	it("uses an honest fallback when a person name is unavailable", () => {
		expect(actorLabel(event({ actorType: "user", actorId: "U123" }))).toBe(
			"Name unavailable",
		);
		expect(actorLabel(event({ actorType: "api_key", actorId: "sk_1" }))).toBe(
			"sk_1",
		);
	});

	it("returns null for anonymous actors — the chip already says so", () => {
		expect(actorLabel(event({ actorType: "anonymous" }))).toBeNull();
	});
});

describe("resourceTypeFacets", () => {
	it("orders facets by frequency with name tiebreaks", () => {
		const events = [
			event({ resourceType: "skill" }),
			event({ resourceType: "app" }),
			event({ resourceType: "app" }),
			event({ resourceType: "tedi" }),
		];
		expect(resourceTypeFacets(events)).toEqual(["app", "skill", "tedi"]);
	});

	it("caps the facet list and handles the empty case", () => {
		const events = ["a", "b", "c", "d", "e", "f"].map((resourceType) =>
			event({ resourceType }),
		);
		expect(resourceTypeFacets(events)).toHaveLength(FACET_LIMIT);
		expect(resourceTypeFacets(events, 2)).toEqual(["a", "b"]);
		expect(resourceTypeFacets([])).toEqual([]);
	});
});

describe("AuditActorChip", () => {
	it("renders a Kumo Badge stamped with the actor tone", () => {
		const html = renderToStaticMarkup(<AuditActorChip actorType="tedi" />);
		expect(html).toContain('data-slot="badge"');
		expect(html).toContain('data-tone="done"');
		expect(html).toContain("Tedi");
	});

	it("stamps the warn tone for external harness agents", () => {
		const html = renderToStaticMarkup(
			<AuditActorChip actorType="external_agent" />,
		);
		expect(html).toContain('data-tone="warn"');
		expect(html).toContain("Coding assistant");
	});
});

describe("AuditEventRow", () => {
	it("uses one canonical divided collection on narrow screens", () => {
		const doc = renderAuditPage();
		const collection = doc.querySelector(
			'[data-slot="collection"][aria-label="Audit events"]',
		);
		expect(collection?.className).toBe(
			kumoClass(
				<Collection aria-label="Audit events" className="lg:hidden">
					<li />
				</Collection>,
			),
		);
		expect(collection?.querySelectorAll("li")).toHaveLength(2);
	});

	it("renders actor identity, action, target, and machine-readable time", () => {
		const html = renderToStaticMarkup(
			<AuditEventRow
				event={baseEvent}
				tediNames={{ "33333333-3333-4333-8333-333333333333": "CTO" }}
			/>,
		);
		expect(html).toContain('data-tone="done"');
		expect(html).toContain("CTO");
		expect(html).toContain("Record skill");
		// The exact action string survives on the title attribute.
		expect(html).toContain('title="record_skill"');
		expect(html).toContain("skill · 44444444-4444-4444-8444-444444444444");
		expect(html).toContain('dateTime="2026-08-12T10:00:00.000Z"');
	});

	it("omits the target id and ip when absent", () => {
		const html = renderToStaticMarkup(
			<AuditEventRow
				event={event({ actorType: "kernel", resourceId: null })}
			/>,
		);
		expect(html).toContain("Tedix");
		expect(html).not.toContain("44444444-4444-4444-8444-444444444444");
		expect(html).not.toContain("from ");
	});

	it("shows the source ip when the event carries one", () => {
		const html = renderToStaticMarkup(
			<AuditEventRow
				event={event({ actorType: "user", ipAddress: "203.0.113.7" })}
			/>,
		);
		expect(html).toContain("from 203.0.113.7");
	});

	it("offers a labelled detail action while keeping the summary visible", () => {
		const html = renderToStaticMarkup(
			<AuditEventRow event={baseEvent} onInspect={() => {}} />,
		);
		expect(html).toContain("Record skill");
		expect(html).toContain('aria-label="View details for record_skill event"');
		expect(html).toContain(">Details<");
	});
});

describe("AuditEventTable", () => {
	it("uses the Kumo table adapter for wide operational scans", () => {
		const html = renderToStaticMarkup(
			<AuditEventTable
				events={[baseEvent]}
				tediNames={{ "33333333-3333-4333-8333-333333333333": "CTO" }}
			/>,
		);
		expect(html).toContain('data-slot="table"');
		expect(html).toContain('class="hidden lg:block"');
		expect(html).toContain('aria-label="Audit events table"');
		expect(html).toContain("Actor");
		expect(html).toContain("Record skill");
		expect(html).toContain("CTO");
	});

	it("offers one detail action per event without turning the row into a link", () => {
		const html = renderToStaticMarkup(
			<AuditEventTable events={[baseEvent]} onInspect={() => {}} />,
		);
		expect(html).toContain("Details");
		expect(html).toContain('aria-label="View details for record_skill event"');
		expect(html).toContain("Record skill");
	});
});

describe("AuditEventDetails", () => {
	it("shows exact event context and escaped metadata", () => {
		const html = renderToStaticMarkup(
			<AuditEventDetails
				event={event({
					ipAddress: "203.0.113.7",
					userAgent: "Example browser",
					metadata: { traceId: "trace-1", note: "<script>alert(1)</script>" },
				})}
				tediNames={{ "33333333-3333-4333-8333-333333333333": "CTO" }}
			/>,
		);
		expect(html).toContain("CTO");
		expect(html).toContain("record_skill");
		expect(html).toContain("203.0.113.7");
		expect(html).toContain("Example browser");
		expect(html).toContain("trace-1");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).not.toContain("<script>");
	});

	it("puts identifiers in copyable fields and leaves prose as text", () => {
		const doc = new DOMParser().parseFromString(
			renderToStaticMarkup(
				<AuditEventDetails event={event({ resourceId: null })} />,
			),
			"text/html",
		);
		const value = (label: string) =>
			[...doc.querySelectorAll("dt")].find((dt) => dt.textContent === label)
				?.nextElementSibling;
		for (const label of ["Actor ID", "Event ID", "Organization ID"])
			expect(value(label)?.querySelector("button")).not.toBeNull();
		expect(value("Resource ID")?.textContent).toBe("Not recorded");
		expect(value("Resource ID")?.querySelector("button")).toBeNull();
		expect(value("Action")?.querySelector("button")).toBeNull();
	});

	it("handles absent or unrenderable metadata", () => {
		expect(formatAuditMetadata(null)).toBe("No metadata recorded");
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(formatAuditMetadata(cyclic)).toBe("Metadata could not be displayed");
	});
});

describe("AuditFilters", () => {
	const noop = () => undefined;

	it("seeds the drafts from the applied URL values", () => {
		const html = renderToStaticMarkup(
			<AuditFilters
				applied={{
					...AUDIT_DEFAULT_FILTERS,
					action: "record_skill",
					resourceType: "skill",
				}}
				onApply={noop}
				onClear={noop}
			/>,
		);
		expect(html).toContain('value="record_skill"');
		expect(html).toContain('value="skill"');
		expect(html).toContain(">Clear<");
	});

	it("shows the 'all' sentinel as an empty resource-type draft with no Clear", () => {
		const html = renderToStaticMarkup(
			<AuditFilters
				applied={{ ...AUDIT_DEFAULT_FILTERS, action: "", resourceType: "all" }}
				onApply={noop}
				onClear={noop}
			/>,
		);
		expect(html).not.toContain('value="all"');
		expect(html).not.toContain(">Clear<");
	});

	it("uses integrated Kumo fields inside one bounded operational toolbar", () => {
		const html = renderToStaticMarkup(
			<AuditFilters
				applied={{ ...AUDIT_DEFAULT_FILTERS, action: "", resourceType: "all" }}
				onApply={noop}
				onClear={noop}
			/>,
		);
		// The closed phone disclosure does not mount hidden form controls; the
		// desktop lane remains the only rendered form in the default view.
		expect(html.match(/data-slot="input"/g)).toHaveLength(5);
		expect(html).toContain(">Action<");
		expect(html).toContain(">Resource type<");
		expect(html).toContain(">Actor<");
		expect(html.match(/type="date"/g)).toHaveLength(2);
		expect(html).toContain('data-slot="page-toolbar"');
		expect(html).toContain('data-tier="well"');
		expect(html).toContain('aria-label="Audit filters"');
		expect(html).toContain("border-kumo-line");
		expect(html).not.toContain("border-kumo-hairline");
		expect(html).not.toContain("rounded-lg border border-kumo-line p-3");
	});

	it("collapses default phone filters behind a labelled Kumo disclosure", () => {
		const html = renderToStaticMarkup(
			<AuditFilters
				applied={{ ...AUDIT_DEFAULT_FILTERS, action: "", resourceType: "all" }}
				onApply={noop}
				onClear={noop}
			/>,
		);
		expect(html).toContain('data-kumo-component="CollapsibleTrigger"');
		expect(html).toContain("All actions · all resource types");
		expect(html).toContain("md:hidden");
		expect(html).toContain("hidden md:block");
	});

	it("summarizes applied phone filters and renders their clear action", () => {
		const html = renderToStaticMarkup(
			<AuditFilters
				applied={{
					...AUDIT_DEFAULT_FILTERS,
					action: "record_skill",
					resourceType: "skill",
				}}
				onApply={noop}
				onClear={noop}
			/>,
		);
		expect(html).toContain("2 active · record_skill · Skill");
		expect(html).toContain("rotate-180");
		expect(html).toContain('data-appearance="inline"');
		expect(html.match(/data-slot="input"/g)).toHaveLength(10);
		expect(html).toContain(">Clear<");
	});
});

it("suggests the actors already shown while accepting any actor id", () => {
	const directory = new Map([["user:U123", { name: "Sample Owner" }]]);
	const options = auditActorOptions(
		[
			event({ actorType: "user", actorId: "U123" }),
			event({ actorType: "user", actorId: "U123" }),
			event({ actorType: "tedi", actorId: "tedi-1" }),
			event({ actorType: "anonymous", actorId: "anon" }),
		],
		{ "tedi-1": "Scout" },
		directory,
	);
	expect(options).toEqual([
		{ id: "U123", label: "Sample Owner (Person)" },
		{ id: "tedi-1", label: "Scout (Tedi)" },
	]);
	const doc = new DOMParser().parseFromString(
		renderToStaticMarkup(
			<AuditFilters
				applied={{
					...AUDIT_DEFAULT_FILTERS,
					actorId: "custom-actor",
					from: "2026-12-01",
					to: "2026-12-09",
				}}
				actorOptions={options}
				onApply={() => {}}
				onClear={() => {}}
			/>,
		),
		"text/html",
	);
	const input = doc.querySelector('input[name="actorId"]');
	expect(input?.getAttribute("value")).toBe("custom-actor");
	const list = doc.getElementById(input?.getAttribute("list") ?? "");
	expect(
		list?.querySelector('option[value="U123"]')?.getAttribute("label"),
	).toBe("Sample Owner (Person)");
	expect(doc.querySelector('input[name="from"]')?.getAttribute("value")).toBe(
		"2026-12-01",
	);
	expect(doc.querySelector('input[name="to"]')?.getAttribute("value")).toBe(
		"2026-12-09",
	);
	expect(doc.body.textContent).toContain(
		"2 active · Any action · All resource types · Actor custom-actor · 2026-12-01 to 2026-12-09",
	);
});

it("applies actor and date filters from page 2 back to the first page", async () => {
	const cursor = encodeAuditCursor({
		timestamp: baseEvent.timestamp,
		id: baseEvent.id,
	});
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	const changes: Partial<AuditSearch>[] = [];
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const type = (name: string, value: string) => {
		const input = host.querySelector<HTMLInputElement>(
			`input[name="${name}"]`,
		)!;
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<AuditPage
						search={{ ...AUDIT_DEFAULT_SEARCH, page: 2, cursors: [cursor] }}
						onSearchChange={(update) => changes.push(update)}
					/>
				</QueryClientProvider>,
			),
		);
		await act(async () => {
			type("actorId", "user-1");
			type("from", "2026-12-01");
			type("to", "2026-12-09");
		});
		await act(async () =>
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "Apply")!
				.click(),
		);
		expect(changes).toEqual([
			{
				...AUDIT_DEFAULT_FILTERS,
				actorId: "user-1",
				from: "2026-12-01",
				to: "2026-12-09",
				page: 1,
				cursors: [],
			},
		]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});

describe("AuditPage", () => {
	it("uses the public Kumo tabs for resource facets", () => {
		const doc = renderAuditPage();
		const group = doc.querySelector(
			'[role="group"][aria-label="Resource type"]',
		);
		expect(group?.querySelector('[data-kumo-component="Tabs"]')).not.toBeNull();
		expect(group?.textContent).toContain("All");
		expect(group?.textContent).toContain("App");
		expect(group?.textContent).toContain("Skill");
	});

	it("offers one Export action beside Refresh", () => {
		const doc = renderAuditPage();
		const exportButton = [...doc.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Export",
		);
		expect(exportButton).not.toBeUndefined();
		expect(exportButton?.getAttribute("aria-haspopup")).toBe("menu");
	});

	const renderState = (state: "error" | "pending") => {
		const client = new QueryClient({
			defaultOptions: { queries: { enabled: false, retry: false } },
		});
		if (state === "error")
			client
				.getQueryCache()
				.build(client, auditSearchQueryOptions({ limit: AUDIT_PAGE_SIZE }))
				.setState({
					status: "error",
					error: new Error("Audit service unavailable"),
					fetchStatus: "idle",
				} as never);
		return new DOMParser().parseFromString(
			renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<AuditPage search={AUDIT_DEFAULT_SEARCH} onSearchChange={() => {}} />
				</QueryClientProvider>,
			),
			"text/html",
		);
	};

	it("explains an unavailable trail with a retry instead of an empty list", () => {
		const doc = renderState("error");
		const alert = doc.querySelector('[role="alert"]');
		expect(alert?.textContent).toContain("Audit events could not be loaded");
		expect(alert?.textContent).toContain("Audit service unavailable");
		expect(
			[...(alert?.querySelectorAll("button") ?? [])].map((b) => b.textContent),
		).toContain("Retry");
		expect(doc.body.textContent).not.toContain("No audit events");
		expect(doc.querySelector('table[aria-label="Audit events"]')).toBeNull();
	});

	it("shows only the loading skeleton while the first page loads", () => {
		const doc = renderState("pending");
		expect(doc.querySelector('[role="alert"]')).toBeNull();
		expect(doc.body.textContent).not.toContain("No audit events");
		expect(doc.querySelector('table[aria-label="Audit events"]')).toBeNull();
		expect(
			doc
				.querySelector('[role="status"][aria-busy="true"]')
				?.getAttribute("aria-label"),
		).toBe("Loading audit events");
	});
});

describe("plain activity labels", () => {
	it("keeps internal operation names out of the activity list", () => {
		expect(auditActionLabel("createmany")).toBe("Created multiple records");
		expect(auditActionLabel("documents.createMany")).toBe(
			"Created multiple records",
		);
		expect(auditActionLabel("home.tool_write")).toBe("Chat action");
		expect(auditActionLabel("skill_run.completed")).toBe("Skill run completed");
	});
});

it("resolves people and coding assistants from the actor directory while retaining diagnostic IDs", () => {
	const directory = new Map([
		["user:U123", { name: "Sample Owner" }],
		["external_agent:session-1", { name: "Codex session" }],
	]);
	expect(
		actorLabel(event({ actorType: "user", actorId: "U123" }), {}, directory),
	).toBe("Sample Owner");
	expect(
		actorLabel(
			event({ actorType: "external_agent", actorId: "session-1" }),
			{},
			directory,
		),
	).toBe("Codex session");
	expect(
		renderToStaticMarkup(
			<AuditEventDetails
				event={event({ actorType: "user", actorId: "U123" })}
			/>,
		),
	).toContain("U123");
});

it("suggests typed settings actions while retaining custom action input", () => {
	const doc = new DOMParser().parseFromString(
		renderToStaticMarkup(
			<AuditFilters
				applied={{
					...AUDIT_DEFAULT_FILTERS,
					action: "custom.event",
					resourceType: "all",
				}}
				onApply={() => {}}
				onClear={() => {}}
			/>,
		),
		"text/html",
	);
	const input = doc.querySelector('input[name="action"]');
	expect(input?.getAttribute("value")).toBe("custom.event");
	const list = doc.getElementById(input?.getAttribute("list") ?? "");
	expect(
		list?.querySelector('option[value="organization.secret.set"]'),
	).not.toBeNull();
	expect(
		list?.querySelector('option[value="organization.api_key.rotated"]'),
	).not.toBeNull();
});

it("navigates Next and Previous with cursor history and keeps the selected action", async () => {
	const cursor = encodeAuditCursor({
		timestamp: baseEvent.timestamp,
		id: baseEvent.id,
	});
	const initial = {
		...AUDIT_DEFAULT_SEARCH,
		action: "organization.secret.set",
	};
	const next = { ...initial, page: 2, cursors: [cursor] };
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	for (const [search, hasMore, nextCursor] of [
		[initial, true, cursor],
		[next, false, null],
	] as const) {
		client.setQueryData(
			auditSearchQueryOptions(auditSearchInput(search)).queryKey,
			{
				data: [baseEvent],
				pagination: {
					total: 21,
					limit: AUDIT_PAGE_SIZE,
					offset: 0,
					hasMore,
					nextCursor,
				},
			},
		);
	}
	const changes: Partial<AuditSearch>[] = [];
	function View() {
		const [search, setSearch] = useState<AuditSearch>(initial);
		return (
			<QueryClientProvider client={client}>
				<AuditPage
					search={search}
					onSearchChange={(update) => {
						changes.push(update);
						setSearch((previous) => ({ ...previous, ...update }));
					}}
				/>
			</QueryClientProvider>
		);
	}
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => root.render(<View />));
		const button = (name: string) =>
			[...host.querySelectorAll("button")].find(
				(button) => button.textContent === name,
			)!;
		expect(button("Previous").disabled).toBe(true);
		await act(async () => button("Next").click());
		expect(changes.at(-1)).toEqual({ page: 2, cursors: [cursor] });
		expect(host.textContent).toContain("Page 2");
		expect(button("Next").disabled).toBe(true);
		expect(
			host.querySelector<HTMLInputElement>('input[name="action"]')?.value,
		).toBe(initial.action);
		await act(async () => button("Previous").click());
		expect(changes.at(-1)).toEqual({ page: 1, cursors: [] });
		expect(host.textContent).toContain("Page 1");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});
