import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { readCloudflareUsageReport } from "./cloudflare-usage-report";

vi.mock("@tedix/db/queries/billing/cloudflare-costs", () => ({
	listCloudflareDailyCosts: async () => [],
	listCloudflareWorkersAiReconciliations: async () => [],
	sumCloudflareWorkersAiCredits: async () => 0,
}));
vi.mock("@tedix/db/queries/billing/platform-cost-margin", () => ({
	latestCreditFx: async () => null,
}));
vi.mock("./fleet-authority", () => ({ resolveFleetAuthorityDb: () => ({}) }));

const env = { CF_ACCOUNT_ID: "acct", CF_BILLING_TOKEN: "token" };
const window = {
	from: "2026-12-10T00:00:00.000Z",
	to: "2026-12-19T00:00:00.000Z",
};
const usageRow = {
	BillingCurrency: "USD",
	ChargePeriodStart: "2026-12-17T00:00:00Z",
	ChargePeriodEnd: "2026-12-18T00:00:00Z",
	ServiceName: "Workers Requests",
	BilledCost: 1.5,
};

let usage: (() => Promise<Response>) | undefined;
let usageCalls = 0;
let cache: Map<string, Response>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	usageCalls = 0;
	cache = new Map();
	warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.stubGlobal("caches", {
		default: {
			match: async (key: Request) => cache.get(key.url)?.clone(),
			put: async (key: Request, response: Response) => {
				cache.set(key.url, response);
			},
		},
	});
	vi.stubGlobal("fetch", async (url: string) => {
		if (!url.includes("/billable-usage"))
			return new Response("{}", { status: 404 });
		usageCalls += 1;
		return usage!();
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	warn.mockRestore();
});

const json = (body: unknown) =>
	new Response(JSON.stringify(body), { status: 200 });

describe("readCloudflareUsageReport live refresh", () => {
	it("serves stored usage while a slow refresh fills the cache for the next read", async () => {
		let finish!: (response: Response) => void;
		usage = () => new Promise((resolve) => (finish = resolve));

		const first = readCloudflareUsageReport(env, window);
		await vi.advanceTimersByTimeAsync(2_000);
		const report = await first;
		expect(report?.refreshFailed).toBeUndefined();
		expect(report?.incompleteDays).toContain("2026-12-17");

		finish(json({ success: true, result: [usageRow] }));
		await vi.waitFor(() => expect(cache.size).toBe(1));

		const next = await readCloudflareUsageReport(env, window);
		expect(usageCalls).toBe(1);
		expect(next?.rows).toContainEqual({
			day: "2026-12-17",
			service: "Workers Requests",
			costMicros: 1_500_000,
		});
		expect(warn).not.toHaveBeenCalledWith(
			"Cloudflare usage refresh failed",
			expect.anything(),
		);
	});

	it("flags a refresh that fails and caches nothing", async () => {
		usage = async () => new Response("", { status: 403 });

		const report = await readCloudflareUsageReport(env, window);

		expect(report?.refreshFailed).toBe(true);
		expect(cache.size).toBe(0);
		expect(warn).toHaveBeenCalledWith("Cloudflare usage refresh failed", {
			errorClass: "CloudflareBillableUsageError",
			status: 403,
			reason: "http_status",
			apiCodes: [],
		});
	});
});
