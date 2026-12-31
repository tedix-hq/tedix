import { call } from "@orpc/server";
import type { ListWorkItemsInputSchema } from "@tedix/api-contract/schemas/work-item-list-input";
import { getMembersByAnyUserId } from "@tedix/db/queries/member-reads";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import type { z } from "zod";
import { requireOrgId } from "../rpc/org-scope";
import type { BaseContext } from "../rpc/orpc";

export async function readAppDueTasks(
	context: BaseContext,
	input: Pick<
		z.output<typeof ListWorkItemsInputSchema>,
		"limit" | "offset" | "dueDays"
	> & {
		projectId: string;
	},
) {
	const organizationId = requireOrgId(context);
	const { listProcedure } =
		await import("../rpc/routers/work-items/work-item-list");
	const { data, pagination } = await call(
		listProcedure,
		{ ...input, openOnly: true },
		{ context },
	);
	const [members, tedis] = await Promise.all([
		getMembersByAnyUserId(
			context.db,
			organizationId,
			data.flatMap(({ accountableOwnerId, accountableOwnerType }) =>
				accountableOwnerId && accountableOwnerType === "user"
					? [accountableOwnerId]
					: [],
			),
		),
		listTediDisplayNamesByIds(context.db, {
			organizationId,
			ids: data.flatMap(({ accountableOwnerId, accountableOwnerType }) =>
				accountableOwnerId && accountableOwnerType === "tedi"
					? [accountableOwnerId]
					: [],
			),
		}),
	]);
	const tediNames = new Map(
		tedis.map(({ id, displayName, name }) => [id, displayName || name]),
	);
	return {
		pagination,
		rows: data.map(
			({ id, title, dueDate, accountableOwnerId, accountableOwnerType }) => {
				const member =
					accountableOwnerType === "user" && accountableOwnerId
						? members.get(accountableOwnerId)
						: undefined;
				return {
					id,
					title,
					day: dueDate?.slice(0, 10) ?? "",
					ownerId: member?.userId ?? accountableOwnerId,
					ownerType: accountableOwnerType,
					ownerName:
						(accountableOwnerType === "tedi" && accountableOwnerId
							? tediNames.get(accountableOwnerId)
							: member?.name
						)?.trim() || null,
				};
			},
		),
	};
}
