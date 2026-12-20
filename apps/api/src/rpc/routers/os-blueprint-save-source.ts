import type { OsBlueprintOutputRequirement } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { parseDerivedAccessEnvelope } from "../../services/os-derived-resource-access";
import { getOsOutputWithCurrentRevision } from "../../services/workspace-output-revisions";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { queryDb } from "./workspace-request-context";

/** Seeded rows share one D1 row with the apps' source files. */
const SEED_MAX_BYTES = 512 * 1024;

/**
 * A declared sheet that is live in this workspace takes its current columns,
 * so the new workspace opens with the same header. Its rows are copied only
 * when the caller names the slot: rows are the workspace's own data, and a
 * blueprint can travel to other organizations. A sheet built from connected
 * or private sources is never seeded.
 */
export async function carrySheetShapes(
	context: BaseContext,
	params: {
		organizationId: string;
		workspaceId: string;
		outputs: OsBlueprintOutputRequirement[];
		resources: {
			slot: string | null;
			providerId: string;
			resourceType: string;
			providerResourceId: string;
		}[];
		seedSlots: Set<string>;
	},
): Promise<OsBlueprintOutputRequirement[]> {
	const live = new Map<string, string>();
	for (const resource of params.resources)
		if (
			resource.slot &&
			resource.providerId === "tedix" &&
			resource.resourceType === "output"
		)
			live.set(resource.slot, resource.providerResourceId);
	const declared = params.outputs.map((output, index) => ({
		output,
		slot: output.slot ?? `output_${index + 1}`,
	}));
	for (const slot of params.seedSlots)
		if (
			!declared.some(
				(entry) =>
					entry.slot === slot &&
					entry.output.kind === "sheet" &&
					live.has(slot),
			)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Slot ${slot} is not a sheet this blueprint declares`,
			);
	const db = queryDb(context);
	let seedBytes = 0;
	const carried = await Promise.all(
		declared.map(async ({ output, slot }) => {
			const { rows: _inheritedRows, ...shape } = output;
			const outputId = output.kind === "sheet" ? live.get(slot) : undefined;
			if (!outputId) return shape;
			const seed = params.seedSlots.has(slot);
			const current = await getOsOutputWithCurrentRevision(db, {
				organizationId: params.organizationId,
				workspaceId: params.workspaceId,
				outputId,
			});
			const content = current
				? parseSheetProjection(current.revision.content)
				: null;
			if (
				!current ||
				current.output.workspaceId !== params.workspaceId ||
				current.output.status !== "active" ||
				!content
			) {
				if (seed)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`Sheet ${output.title} is unavailable to seed`,
					);
				return shape;
			}
			// An untouched sheet has one placeholder column, which a new sheet
			// gets anyway.
			const blank =
				content.rows.length === 0 &&
				content.columns.length === 1 &&
				content.columns[0] === "A";
			if (!seed) return blank ? shape : { ...shape, columns: content.columns };
			const envelope = parseDerivedAccessEnvelope(
				current.revision.accessEnvelope,
			);
			if (!envelope || envelope.sources.length > 0)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Sheet ${output.title} is built from connected or private sources; its rows cannot be seeded`,
				);
			const rows = [...content.rows];
			while (
				rows.length > 0 &&
				rows.at(-1)!.every((cell) => cell === null || cell === "")
			)
				rows.pop();
			seedBytes += JSON.stringify(rows).length;
			return { ...shape, columns: content.columns, rows };
		}),
	);
	if (seedBytes > SEED_MAX_BYTES)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Seeded sheet rows exceed the blueprint limit of 512 KB",
		);
	return carried;
}

export function parseBlueprintSource<T>(
	body: string,
	schema: { parse(value: unknown): T },
	message: string,
): T {
	try {
		return schema.parse(JSON.parse(body));
	} catch {
		throw createError(ErrorCodes.BAD_REQUEST, message);
	}
}

function parseSheetProjection(body: string) {
	try {
		const parsed = OsOutputContentSchema.safeParse(JSON.parse(body));
		return parsed.success && parsed.data.kind === "sheet" ? parsed.data : null;
	} catch {
		return null;
	}
}
