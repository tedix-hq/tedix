import { ProjectHealthSchema } from "@tedix/api-contract/contracts/projects";
import { ListWorkCliProjectionResultSchema } from "@tedix/api-contract/schemas/work-cli-projections";
import { WorkGraphHealthReportSchema } from "@tedix/api-contract/schemas/work-graph-health";
import * as z from "zod";
import { stripControlChars } from "./terminal";
import type { WorkContext } from "./work";
import { LIST_PAGE_SIZE, listBoardPage } from "./work-board-pages";
import { projectArg } from "./work-list-filters";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";

export async function workHealth(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (id) throw new Error("Usage: tedix work health [--project <id>] [--json]");
	const call = await boardCall(
		ctx,
		"work.get_work_graph_health",
		projectArg(ctx.work.project),
	);
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read Work graph health: ${call.error.message}`,
		);
	const parsed = WorkGraphHealthReportSchema.safeParse(call.value);
	if (!parsed.success) {
		const message = "The Work graph health report was malformed.";
		return fail(ctx, { message }, message);
	}
	const report = parsed.data;
	return ok(ctx, call.value, () => {
		const scope = report.projectId
			? `project ${report.projectId}`
			: "the organization";
		const lines = [
			`Work graph health for ${scope} (scanned ${report.scannedCount} Work Items)`,
		];
		for (const cluster of report.duplicates) {
			lines.push(
				`- Possible duplicates for "${cluster.normalizedTitle}": ${cluster.duplicateWorkItemIds.join(", ")} (matches ${cluster.canonicalWorkItemId})`,
			);
		}
		for (const item of report.idleAccepted) {
			lines.push(
				`- Accepted Work has been idle for ${item.idleDays} days: ${item.title} (${item.workItemId})`,
			);
		}
		for (const item of report.naming) {
			lines.push(`- Check Work ${item.workItemId}: ${item.detail}`);
		}
		for (const attempt of report.expiredAttempts) {
			const expiry = attempt.expiresAt
				? ` (lease ended ${attempt.expiresAt})`
				: "";
			lines.push(
				`- Work ${attempt.workItemId} has an expired attempt ${attempt.attemptId}${expiry}.`,
			);
		}
		if (lines.length === 1) lines.push("No findings in the scanned Work.");
		if (Object.values(report.truncated).some(Boolean))
			lines.push("The scan reached a limit. There may be more findings.");
		console.log(stripControlChars(lines.join("\n")));
	});
}

const PortfolioSchema = z.object({
	data: z.array(
		z.object({
			project: z.object({
				id: z.string(),
				name: z.string(),
				metadata: z.record(z.string(), z.unknown()).nullable(),
			}),
			byDisposition: z.record(z.string(), z.number().int().nonnegative()),
			health: ProjectHealthSchema.nullable(),
		}),
	),
});

async function readPortfolioReadyCount(ctx: WorkContext, projectId: string) {
	const filters = {
		projectId,
		disposition: "accepted",
		includeReadiness: true,
	};
	const first = await listBoardPage(ctx, "work.list_work_items", {
		...filters,
		includeReadinessReasons: true,
		limit: 1,
	});
	if (first.error) return { error: first.error };
	const parsed = ListWorkCliProjectionResultSchema.safeParse(first.value);
	const counts =
		parsed.success &&
		parsed.data.view === "board" &&
		parsed.data.readinessCounts;
	if (!counts)
		return { error: { message: "Tedix returned no readiness counts" } };
	let ready = counts.ready;
	if (counts.truncated) {
		// The first page counts up to 500 accepted items in list order.
		// Later pages include readiness per item without recounting the first 500.
		let offset = counts.ready + counts.notReady;
		for (;;) {
			const result = await listBoardPage(ctx, "work.list_work_items", {
				...filters,
				limit: LIST_PAGE_SIZE,
				offset,
			});
			if (result.error) return { error: result.error };
			const page = ListWorkCliProjectionResultSchema.safeParse(result.value);
			if (
				!page.success ||
				page.data.view !== "board" ||
				page.data.data.some((row) => row.readiness == null) ||
				(page.data.pagination.hasMore && page.data.data.length === 0)
			)
				return {
					error: { message: "Tedix returned an incomplete readiness page" },
				};
			ready += page.data.data.filter((row) => row.readiness?.ready).length;
			if (!page.data.pagination.hasMore) break;
			offset += page.data.data.length;
		}
	}
	return { ready };
}

export async function workPortfolio(
	ctx: WorkContext,
	arg: string,
): Promise<number> {
	if (arg || ctx.work.as || ctx.work.input)
		throw new Error("Use tedix work portfolio [--json]");
	const portfolio = await boardCall(ctx, "projects.get_project_portfolio", {});
	if (portfolio.error)
		return fail(
			ctx,
			portfolio.error,
			`Could not read the portfolio: ${portfolio.error.message}`,
		);
	const parsed = PortfolioSchema.safeParse(portfolio.value);
	if (!parsed.success) {
		const message = "Tedix returned an incomplete portfolio";
		return fail(ctx, { message }, message);
	}

	const rows = parsed.data.data.map(({ project, byDisposition, health }) => {
		const title = project.metadata?.portfolioTitle;
		const accepted = byDisposition.accepted ?? 0;
		return {
			accepted,
			summary: {
				projectId: project.id,
				name: (typeof title === "string" && title.trim()) || project.name,
				health,
				open: (byDisposition.proposed ?? 0) + accepted,
				ready: 0,
			},
		};
	});

	// Each first page counts accepted Work for the whole area. Bound the number
	// of concurrent reads and skip areas with no accepted Work.
	const withAccepted = rows.filter(({ accepted }) => accepted > 0);
	const batchSize = 6;
	for (let start = 0; start < withAccepted.length; start += batchSize) {
		const results = await Promise.all(
			withAccepted.slice(start, start + batchSize).map(async ({ summary }) => {
				const result = await readPortfolioReadyCount(ctx, summary.projectId);
				if (result.error) return result.error;
				summary.ready = result.ready;
			}),
		);
		const error = results.find((result) => result !== undefined);
		if (error)
			return fail(ctx, error, `Could not count ready Work: ${error.message}`);
	}

	const data = rows.map(({ summary }) => summary);
	return ok(ctx, { data }, () => {
		if (!data.length) {
			console.log("No areas in the portfolio.");
			return;
		}
		console.log("HEALTH         OPEN  READY  AREA");
		for (const { name, health, open, ready } of data) {
			const label = health
				? health[0]!.toUpperCase() + health.slice(1).replaceAll("_", " ")
				: "Not recorded";
			const area = stripControlChars(name).replace(/\s+/g, " ").trim();
			console.log(
				`${label.padEnd(13)} ${String(open).padStart(5)} ${String(ready).padStart(6)}  ${area}`,
			);
		}
	});
}
