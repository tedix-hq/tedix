import { describe, expect, it, vi } from "vite-plus/test";

import { formsCreateHandler as createTedixForm } from "../templates/tedix/node_modules/@emdash-cms/plugin-forms/src/handlers/forms.ts";
import { handleCleanup as cleanupTedixForms } from "../templates/tedix/node_modules/@emdash-cms/plugin-forms/src/handlers/cron.ts";
import { submitHandler as submitTedixForm } from "../templates/tedix/node_modules/@emdash-cms/plugin-forms/src/handlers/submit.ts";
import {
	formCreateSchema as tedixCreateSchema,
	formUpdateSchema as tedixUpdateSchema,
} from "../templates/tedix/node_modules/@emdash-cms/plugin-forms/src/schemas.ts";
import { formsCreateHandler as createMarketingForm } from "../templates/marketing/node_modules/@emdash-cms/plugin-forms/src/handlers/forms.ts";
import { handleCleanup as cleanupMarketingForms } from "../templates/marketing/node_modules/@emdash-cms/plugin-forms/src/handlers/cron.ts";
import { submitHandler as submitMarketingForm } from "../templates/marketing/node_modules/@emdash-cms/plugin-forms/src/handlers/submit.ts";
import {
	formCreateSchema as marketingCreateSchema,
	formUpdateSchema as marketingUpdateSchema,
} from "../templates/marketing/node_modules/@emdash-cms/plugin-forms/src/schemas.ts";
import createNativeForms from "../templates/tedix/node_modules/@emdash-cms/plugin-forms/src/index.ts";
import { validateSubmission } from "../templates/tedix/node_modules/@emdash-cms/plugin-forms/src/validation.ts";

const formInput = {
	name: "Contact",
	slug: "contact",
	pages: [
		{
			fields: [
				{
					id: "message",
					type: "text",
					label: "Message",
					name: "message",
					required: true,
				},
			],
		},
	],
	settings: {},
};

const starters = [
	{
		name: "tedix",
		createSchema: tedixCreateSchema,
		updateSchema: tedixUpdateSchema,
		createForm: createTedixForm,
		submitForm: submitTedixForm,
		cleanupForms: cleanupTedixForms,
	},
	{
		name: "marketing",
		createSchema: marketingCreateSchema,
		updateSchema: marketingUpdateSchema,
		createForm: createMarketingForm,
		submitForm: submitMarketingForm,
		cleanupForms: cleanupMarketingForms,
	},
] as const;

function submissionFixture(form: ReturnType<typeof tedixCreateSchema.parse>) {
	const put = vi.fn(async (_id: string, _submission: unknown) => undefined);
	return {
		requestMeta: { ip: "203.0.113.44", userAgent: "test-agent", referer: null },
		storage: {
			forms: {
				get: async () => ({ ...form, status: "active" }),
				updateIf: async () => ({ applied: true }),
			},
			submissions: { put, count: async () => put.mock.calls.length },
		},
	};
}

describe.each(starters)(
	"$name Forms patch",
	({ createSchema, updateSchema, createForm, submitForm, cleanupForms }) => {
		it("defaults only new forms to 30 days and keeps explicit retention settings", async () => {
			expect(
				updateSchema.parse({ id: "existing", settings: {} }).settings ?? {},
			).not.toHaveProperty("retentionDays");

			const put = vi.fn(async (_id: string, _form: unknown) => undefined);
			const storage = { forms: { query: async () => ({ items: [] }), put } };
			for (const [settings, retentionDays] of [
				[{}, 30],
				[{ retentionDays: 0 }, 0],
			] as const) {
				const input = createSchema.parse({ ...formInput, settings });
				put.mockClear();
				await createForm({ input, storage } as unknown as Parameters<
					typeof createForm
				>[0]);
				expect(put.mock.calls[0]?.[1]).toMatchObject({
					settings: { retentionDays },
				});
			}
		});

		it("uses the request IP for Turnstile but does not store it", async () => {
			let verificationBody: unknown;
			const form = createSchema.parse({
				...formInput,
				settings: { spamProtection: "turnstile" },
			});
			const ctx = {
				...submissionFixture(form),
				input: {
					formId: "contact-id",
					data: { message: "Hello", "cf-turnstile-response": "token" },
				},
				kv: { get: async () => "secret" },
				http: {
					fetch: async (_url: string, init: RequestInit) => {
						verificationBody = JSON.parse(String(init.body));
						return Response.json({ success: true });
					},
				},
			};
			await submitForm(ctx as unknown as Parameters<typeof submitForm>[0]);
			expect(verificationBody).toMatchObject({
				remoteip: ctx.requestMeta.ip,
				response: "token",
			});
			const stored = ctx.storage.submissions.put.mock.calls[0]?.[1];
			expect(stored).toMatchObject({
				meta: { ip: null },
			});
			expect(JSON.stringify(stored)).not.toContain(ctx.requestMeta.ip);
		});

		it("expires older submissions for default-30 forms and preserves newer and explicit-zero forms", async () => {
			const defaultForm = createSchema.parse(formInput);
			const foreverForm = createSchema.parse({
				...formInput,
				settings: { retentionDays: 0 },
			});
			const age = (days: number) =>
				new Date(Date.now() - days * 86_400_000).toISOString();
			const entries = [
				{ id: "old", data: { formId: "default", createdAt: age(31) } },
				{ id: "recent", data: { formId: "default", createdAt: age(29) } },
				{ id: "forever", data: { formId: "forever", createdAt: age(90) } },
			];
			const deleted: string[] = [];
			const ctx = {
				kv: { list: async () => [] },
				storage: {
					forms: {
						query: async () => ({
							items: [
								{ id: "default", data: defaultForm },
								{ id: "forever", data: foreverForm },
							],
						}),
						updateIf: async () => ({ applied: true }),
					},
					submissions: {
						query: async ({
							where,
						}: {
							where: { formId: string; createdAt: { lt: string } };
						}) => ({
							items: entries.filter(
								(entry) =>
									entry.data.formId === where.formId &&
									entry.data.createdAt < where.createdAt.lt,
							),
						}),
						deleteMany: async (ids: string[]) => {
							deleted.push(...ids);
						},
						count: async () => 1,
					},
				},
				log: { info: () => undefined },
			};
			await cleanupForms(ctx as unknown as Parameters<typeof cleanupForms>[0]);
			expect(deleted).toEqual(["old"]);
		});
	},
);

describe("native Forms permissions and consent", () => {
	it("declares only supported private native tools with plugins:manage permission", () => {
		const plugin = createNativeForms();
		expect(plugin.routes?.["submissions/import"]).toBeUndefined();
		expect(plugin.mcp?.tools?.import_submissions).toBeUndefined();
		for (const tool of Object.values(plugin.mcp?.tools ?? {})) {
			expect(plugin.routes?.[tool.route]?.permission).toBe("plugins:manage");
			expect(plugin.routes?.[tool.route]?.public).not.toBe(true);
		}
	});
	it("requires true for required consent and accepts the native HTML checked value", () => {
		const fields = [
			{
				id: "consent",
				name: "consent",
				label: "Consent",
				type: "checkbox" as const,
				required: true,
				width: "full" as const,
			},
		];
		for (const value of [false, "false", "0", undefined, ""])
			expect(validateSubmission(fields, { consent: value }).valid).toBe(false);
		for (const value of [true, "true", "on", "1"])
			expect(validateSubmission(fields, { consent: value })).toMatchObject({
				valid: true,
				data: { consent: true },
			});
	});
});

it("rate limits native submissions with atomic pseudonym buckets and suppresses spam notifications", async () => {
	const form = tedixCreateSchema.parse({
		...formInput,
		settings: {
			rateLimitPerHour: 1,
			spamKeywords: ["spam"],
			notifyEmails: ["leads@example.test"],
		},
	});
	const state = new Map<string, { value: unknown; revision: string }>();
	const pseudonym = `h1:${"a".repeat(32)}`;
	const send = vi.fn();
	const ctx = {
		...submissionFixture(form),
		input: { formId: "contact", data: { message: "spam message" } },
		request: new Request("https://tenant.test", {
			headers: { "X-Tedix-Lead-IP-Hash": pseudonym },
		}),
		kv: {
			getVersioned: async (key: string) => state.get(key) ?? null,
			compareAndSet: async (
				key: string,
				revision: string | null,
				value: unknown,
			) => {
				const current = state.get(key);
				if ((current?.revision ?? null) !== revision) return { applied: false };
				state.set(key, {
					value,
					revision: String(Number(current?.revision ?? "0") + 1),
				});
				return { applied: true };
			},
		},
		email: { send },
		log: { error: () => undefined },
	};
	const results = await Promise.allSettled([
		submitTedixForm(ctx as never),
		submitTedixForm(ctx as never),
	]);
	expect(results).toContainEqual(
		expect.objectContaining({
			status: "rejected",
			reason: expect.objectContaining({ message: "Rate limit exceeded" }),
		}),
	);
	const writes = ctx.storage.submissions.put.mock.calls;
	expect(writes).toHaveLength(1);
	expect(writes[0]?.[1]).toMatchObject({ status: "archived" });
	expect(JSON.stringify(writes)).not.toContain(pseudonym);
	expect(send).not.toHaveBeenCalled();
	ctx.request = new Request("https://tenant.test");
	await expect(submitTedixForm(ctx as never)).rejects.toThrow(
		"temporarily unavailable",
	);
});
