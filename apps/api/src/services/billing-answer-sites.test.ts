import { expect, it, vi } from "vite-plus/test";
import { countSites } from "./billing-answer-sites";
import type { ProductionReportRunInput } from "./production-reports-types";

const SLUGS = Array.from(
	{ length: 12 },
	(_, at) => `site-${"abcdefghijkl"[at]}`,
);
vi.mock("@tedix/db/queries/billing-figure-stores-report", () => ({
	listSiteSlugs: async () => SLUGS,
}));

it("counts every site once, also a large one in slices, and reports one it cannot read", async () => {
	const calls: string[] = [];
	const env = {
		PLATFORM_SERVICE_TOKEN: "test-token",
		CMS: {
			fetch: async (request: Request) => {
				const url = new URL(request.url);
				const slug = url.pathname.split("/")[4]!;
				const from = url.searchParams.get("from");
				calls.push(slug + (from ? "+" : ""));
				if (slug === "site-c")
					return Response.json({ ok: false, error: "gone" }, { status: 502 });
				const count = { table: "ec_posts", rows: 1, withFigure: 0, quoting: 0 };
				return Response.json({
					ok: true,
					counts: [count],
					...(slug === "site-b" &&
						!from && { next: { table: "ec_posts", after: "7" } }),
				});
			},
		},
	};
	const totals = { rows: 0, storesRead: 0, storesUnavailable: 0 };
	let cursor: string | null = "";
	while (cursor !== null) {
		const page = await countSites({
			cursor,
			context: { env },
		} as unknown as ProductionReportRunInput);
		for (const row of page.rows)
			for (const name of Object.keys(totals) as (keyof typeof totals)[])
				totals[name] += Number(row[name] ?? 0);
		cursor = page.nextCursor;
	}
	expect(calls).toEqual(
		SLUGS.flatMap((slug) =>
			slug === "site-b"
				? [slug, `${slug}+`]
				: slug === "site-c"
					? [slug, slug]
					: [slug],
		),
	);
	expect(totals).toEqual({ rows: 12, storesRead: 11, storesUnavailable: 1 });
});
