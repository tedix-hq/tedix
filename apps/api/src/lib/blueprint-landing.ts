/**
 * One gallery blueprint's landing page: the signed-in read
 * (`blueprints.galleryPage`) and the signed-out public read
 * (`GET /public/blueprints/:id`) both come from here.
 *
 * The page is built from an ALLOWLIST, never by stripping fields from a row:
 * every value below is named explicitly, and the public shape is parsed through
 * the strict `OsBlueprintPublicPageSchema` before it leaves, so a field added
 * to the row or the definition later cannot ride along.
 */
import { starterTask } from "@tedix/api-contract/schemas/os-blueprint-starter-content";
import {
	type OsBlueprintGalleryPage,
	type OsBlueprintPublicPage,
	OsBlueprintPublicPageSchema,
} from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { parseStoredOsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { DbQueryClient } from "@tedix/db/query-client";
import { gallerySheetInputs } from "@tedix/api-contract/utils/os-app-starter";
import {
	getCatalogOsBlueprint,
	getOsBlueprintRevision,
} from "@tedix/db/queries/os-workspaces/blueprints";

const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve a catalog-visible, published blueprint's landing page. Private,
 * unpublished, missing, and unreadable blueprints resolve to `undefined`.
 * The query's catalog predicate is the visibility boundary.
 */
export async function readGalleryBlueprintPage(
	db: DbQueryClient,
	blueprintId: string,
): Promise<OsBlueprintGalleryPage | undefined> {
	if (!UUID_PATTERN.test(blueprintId)) return undefined;
	const source = await getCatalogOsBlueprint(db, blueprintId);
	if (!source?.blueprint.currentRevisionId) return undefined;
	const revision = await getOsBlueprintRevision(db, {
		organizationId: source.blueprint.organizationId,
		revisionId: source.blueprint.currentRevisionId,
	});
	if (!revision) return undefined;
	let definition;
	try {
		definition = parseStoredOsBlueprintDefinition(revision.definition);
	} catch {
		console.warn("gallery_blueprint_definition_invalid", { blueprintId });
		return undefined;
	}
	const requirements = definition.requirements;
	return {
		id: source.blueprint.id,
		name: source.blueprint.name,
		description: source.blueprint.description,
		publishedAt: revision.publishedAt,
		featured: source.blueprint.featuredAt !== null,
		apps: definition.gadgets.map((gadget) => ({ name: gadget.name })),
		needs: {
			connections: (requirements?.connections ?? []).map((connection) => ({
				providerId: connection.providerId,
			})),
			resources: (requirements?.resources ?? []).map((resource) => ({
				label: resource.label,
				providerId: resource.providerId,
			})),
			skills: (requirements?.skills ?? []).map((skill) => ({
				slug: skill.slug,
			})),
			outputs: (requirements?.outputs ?? []).map((output) => ({
				title: output.title,
				kind: output.kind,
			})),
		},
		organizationName: source.organizationName,
		...(definition.starterContent && {
			starterPreview: {
				revisionId: revision.id,
				documents: definition.starterContent.documents.map(
					({ title }) => title,
				),
				tasks: definition.starterContent.tasks.map(
					(task) => starterTask(task).title,
				),
			},
		}),
		sheetInputs: gallerySheetInputs(definition).map(
			({ slot, label, columns }) => ({
				slot,
				label,
				sampleAvailable: columns.length > 0,
			}),
		),
	};
}

/** The signed-out projection: the gallery page minus the publisher's name. */
function toPublicBlueprintPage(
	page: OsBlueprintGalleryPage,
): OsBlueprintPublicPage | undefined {
	const {
		organizationName: _publisher,
		sheetInputs: _sheetInputs,
		starterPreview: _starterPreview,
		...rest
	} = page;
	try {
		return OsBlueprintPublicPageSchema.parse(rest);
	} catch {
		console.warn("public_blueprint_page_invalid", { blueprintId: page.id });
		return undefined;
	}
}

const PUBLIC_HEADERS = {
	"Cache-Control": "public, max-age=60",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
} as const;

/** `GET /public/blueprints/:id`: the public page or an indistinguishable 404. */
export async function handlePublicBlueprintPage(
	db: DbQueryClient,
	blueprintId: string,
): Promise<Response> {
	const page = await readGalleryBlueprintPage(db, blueprintId);
	const blueprint = page && toPublicBlueprintPage(page);
	if (!blueprint) {
		return Response.json(
			{ error: "Not found" },
			{ status: 404, headers: PUBLIC_HEADERS },
		);
	}
	return Response.json({ blueprint }, { headers: PUBLIC_HEADERS });
}
