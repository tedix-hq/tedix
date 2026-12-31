import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
	tediDuplicateDefaults,
	type CreateTediChannel,
} from "@/components/create-tedi-form";
import { CreateTediPage } from "@/components/create-tedi-page";
import {
	modelCatalogQueryOptions,
	runtimeEntitlementsQueryOptions,
	tediDetailQueryOptions,
} from "@/lib/query-options/tedis";

const { createTedi, listTedis } = vi.hoisted(() => ({
	createTedi: vi.fn((_input: unknown) => new Promise<never>(() => {})),
	listTedis: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: { create: createTedi, get: vi.fn(), list: listTedis },
		modelCatalog: {
			list: async () => ({ models: [] }),
			listProviderModels: async () => ({ models: [] }),
		},
		runtimeEntitlements: {
			get: async () => ({
				entitlement: { active: true, planName: "Starter", maxTedis: 1 },
			}),
		},
		userSettings: {
			getContext: async () => ({
				authority: { permissions: ["tedis:create"] },
			}),
			getPreferences: async () => ({ preferences: {} }),
		},
	},
}));
vi.mock("@/lib/tedi-permissions", () => ({
	TEDIS_CREATE_DENIED_REASON: "",
	useCanCreateTedis: () => true,
}));
vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	useNavigate: () => vi.fn(),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
	createTedi.mockClear();
});

async function mountCreatePage(
	client: QueryClient,
	check: (container: HTMLElement) => Promise<void>,
	duplicateFrom?: string,
) {
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	function Page() {
		const [channel, setChannel] = useState<CreateTediChannel>();
		return (
			<CreateTediPage
				duplicateFrom={duplicateFrom}
				channel={channel}
				advanced={false}
				onChannelChange={setChannel}
				onAdvancedChange={() => {}}
			/>
		);
	}
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<Page />
				</QueryClientProvider>,
			),
		);
		await check(container);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
}

it("checks the plan before showing fields and guides a creator who cannot change plans", async () => {
	const roster = Promise.withResolvers<{ pagination: { total: number } }>();
	listTedis.mockReturnValueOnce(roster.promise);
	const client = new QueryClient();
	await mountCreatePage(client, async (container) => {
		expect(container.textContent).toContain("Checking your plan");
		expect(container.querySelector("form")).toBeNull();
		await act(async () => roster.resolve({ pagination: { total: 1 } }));
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(container.textContent).toContain(
				"Your Starter plan includes 1 tedi.",
			);
		});
		expect(container.querySelector("form")).toBeNull();
		expect(
			container.querySelector('a[href="/admin/billing?tab=plan"]'),
		).toBeNull();
		expect(container.textContent).toContain(
			"Ask an owner about changing the plan.",
		);
	});
});

function clientWithAllowedModels(refs = ["m/default", "m/source"]) {
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	client.setQueryData(runtimeEntitlementsQueryOptions().queryKey, {
		entitlement: { active: true, planName: "Growth", maxTedis: 5 },
	} as never);
	client.setQueryData(modelCatalogQueryOptions().queryKey, {
		models: refs.map((ref) => ({
			ref,
			label: ref,
			allowed: true,
			selectable: true,
			deniedBy: null,
		})),
		routing: { modelRef: "m/default" },
	} as never);
	return client;
}

it.each([
	{
		local: true,
		guidance:
			"Choose a model that can do tasks in Options at the top of the Tedix window.",
	},
	{ local: false, guidance: "Ask an organization admin to enable a model." },
])(
	"keeps no-model guidance after Connect later (local: $local)",
	async ({ local, guidance }) => {
		vi.stubGlobal("__LOCAL_DEMO_ENABLED__", local);
		const agent = vi
			.spyOn(navigator, "userAgent", "get")
			.mockReturnValue("TedixDesktop/test");
		try {
			listTedis.mockResolvedValueOnce({ pagination: { total: 0 } });
			await mountCreatePage(clientWithAllowedModels([]), async (container) => {
				await vi.waitFor(async () => {
					await act(async () => {});
					expect(container.textContent).toContain(guidance);
				});
				const name =
					container.querySelector<HTMLInputElement>('input[name="name"]')!;
				await act(async () => {
					Object.getOwnPropertyDescriptor(
						HTMLInputElement.prototype,
						"value",
					)!.set!.call(name, "Scout");
					name.dispatchEvent(new Event("input", { bubbles: true }));
				});
				const connection =
					container.querySelector<HTMLElement>('[role="combobox"]')!;
				await act(async () => connection.click());
				const later = [
					...document.querySelectorAll<HTMLElement>('[role="option"]'),
				].find((option) => option.textContent === "Connect later")!;
				await act(async () => later.click());
				expect(connection.textContent).toBe("Connect later");
				expect(container.textContent).toContain(guidance);
				expect(
					container.querySelector<HTMLButtonElement>("[data-chat-model-picker]")
						?.disabled,
				).toBe(true);
				expect(
					container.querySelector<HTMLButtonElement>(
						'button[form="create-tedi-form"]',
					)?.disabled,
				).toBe(true);
			});
		} finally {
			agent.mockRestore();
			vi.unstubAllGlobals();
		}
	},
);

it("adds a tedi with just a name and instructions, with Telegram opt-in", async () => {
	listTedis.mockResolvedValueOnce({ pagination: { total: 0 } });
	await mountCreatePage(clientWithAllowedModels(), async (container) => {
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(container.querySelector("form")).not.toBeNull();
		});
		const connection = () =>
			[...container.querySelectorAll<HTMLElement>('[role="combobox"]')].find(
				(control) =>
					["Chat in Tedix only", "Telegram"].includes(
						control.textContent ?? "",
					),
			)!;
		const telegramToken = () =>
			container.querySelector('[placeholder="123456:ABC-DEF..."]');
		expect(connection().textContent).toBe("Chat in Tedix only");
		expect(telegramToken()).toBeNull();

		const name =
			container.querySelector<HTMLInputElement>('input[name="name"]')!;
		const instructions = container.querySelector<HTMLTextAreaElement>(
			'textarea[name="personality"]',
		)!;
		await act(async () => {
			for (const [field, value] of [
				[name, "  Support tedi  "],
				[instructions, "  Draft replies to support questions.  "],
			] as const) {
				Object.getOwnPropertyDescriptor(
					Object.getPrototypeOf(field),
					"value",
				)!.set!.call(field, value);
				field.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		const submit = container.querySelector<HTMLButtonElement>(
			'button[form="create-tedi-form"]',
		)!;
		expect(submit.disabled).toBe(false);

		for (const label of ["Telegram", "Chat in Tedix only"]) {
			await act(async () => connection().click());
			const option = [
				...document.querySelectorAll<HTMLElement>('[role="option"]'),
			].find((option) => option.textContent === label)!;
			await act(async () => option.click());
			expect(Boolean(telegramToken())).toBe(label === "Telegram");
			expect(submit.disabled).toBe(label === "Telegram");
		}

		await act(async () => submit.click());
		await vi.waitFor(() =>
			expect(createTedi.mock.calls[0]?.[0]).toMatchObject({
				name: "Support tedi",
				personality: "Draft replies to support questions.",
			}),
		);
	});
});

it("creates the copy on the source's model when the tedi and catalog are already loaded", async () => {
	listTedis.mockResolvedValueOnce({ pagination: { total: 1 } });
	const client = clientWithAllowedModels();
	client.setQueryData(tediDetailQueryOptions("t1").queryKey, {
		id: "t1",
		name: "Scout",
		runtimeOverrides: {
			agents: { defaults: { model: { primary: "m/source" } } },
		},
	} as never);
	await mountCreatePage(
		client,
		async (container) => {
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(container.querySelector("form")).not.toBeNull();
			});
			await act(async () => {
				container
					.querySelector("form")!
					.dispatchEvent(
						new Event("submit", { bubbles: true, cancelable: true }),
					);
				await vi.waitFor(() => expect(createTedi).toHaveBeenCalledOnce());
			});
		},
		"t1",
	);
	expect(createTedi.mock.calls[0]![0]).toMatchObject({
		name: "Scout copy",
		runtimeOverrides: {
			agents: { defaults: { model: { primary: "m/source" } } },
		},
	});
});

it("duplicates role, model and tool policy but nothing sensitive", () => {
	const toolPolicy = { mode: "allowlist" } as never;
	const defaults = tediDuplicateDefaults({
		id: "t1",
		name: "Scout",
		displayName: null,
		personality: "Role: Researcher",
		language: "de",
		timezone: "UTC",
		toolPolicy,
		runtimeOverrides: { agents: { defaults: { model: { primary: "m/x" } } } },
		channels: { telegram: { enabled: true, botId: "1" } },
	} as never);
	expect(defaults).toEqual({
		name: "Scout copy",
		displayName: "",
		personality: "Role: Researcher",
		language: "de",
		timezone: "UTC",
		model: "m/x",
		toolPolicy,
	});
});
