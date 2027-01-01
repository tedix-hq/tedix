import { call } from "@orpc/server";
import type { BaseContext } from "../rpc/orpc";

export async function readAppMilestoneDates(
	context: BaseContext,
	projectId: string,
	{ ids, limit, offset }: { ids?: string[]; limit: number; offset: number },
) {
	const { getManyProcedure, listProcedure } =
		await import("../rpc/routers/work-items/work-item-list");
	const page = ids
		? null
		: await call(
				listProcedure,
				{
					projectId,
					excludeDisposition: "proposed",
					dueDays: { from: "0001-01-01", through: "9999-12-31" },
					limit,
					offset,
				},
				{ context },
			);
	const items = ids
		? (await call(getManyProcedure, { ids }, { context })).items
		: (page?.data ?? []);
	return {
		rows: items.flatMap((item) =>
			item.projectId === projectId &&
			item.dueDate &&
			(item.disposition === "accepted" || item.disposition === "completed")
				? [{ id: item.id, title: item.title, day: item.dueDate.slice(0, 10) }]
				: [],
		),
		nextOffset: page?.pagination.hasMore ? offset + limit : null,
	};
}
