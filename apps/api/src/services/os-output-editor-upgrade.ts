import { ORPCError } from "@orpc/server";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import type {
	OsGadgetRevisionRow,
	OsGadgetRow,
} from "@tedix/db/schema/os-workspaces";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { type BaseContext, ErrorCodes } from "../rpc/orpc";
import { mapGadgetRevision } from "../rpc/routers/workspace-mappers";
import { queryDb } from "../rpc/routers/workspace-request-context";
import { installOutputEditor } from "./os-output-editor";
import { findOutputEditorBinding } from "./os-output-editor-binding";
import {
	EDITORS,
	editorManifestSlot,
	editorManifestVersion,
	outputEditorKindOfManifest,
} from "./os-output-editor-manifest";

/**
 * Typed refusals of an upgrade: a concurrent read already moved the editor
 * (CONFLICT), the caller lacks the output's source access (FORBIDDEN), or the
 * output is gone (NOT_FOUND). The read still answers; none is a failure.
 */
const REFUSALS = new Set<string>([
	ErrorCodes.CONFLICT,
	ErrorCodes.FORBIDDEN,
	ErrorCodes.NOT_FOUND,
]);

/**
 * Serve-time upgrade of a reusable office editor gadget. When the revision a
 * gadget read is about to serve runs a Doc, Sheet or Slides manifest behind
 * the current blueprint version, the current version is installed before the
 * read answers — the server-side counterpart of the page-mounted upgrade the
 * old client ran. Nothing here blocks a read: a caller without the output's
 * source access, or a gadget whose file binding moved, is served the
 * revision it already had, exactly as before. Concurrent reads of one
 * stale editor race on the revision compare-and-swap; the read that loses
 * serves the revision the winner installed.
 */
export async function upgradeStaleOutputEditor(
	context: BaseContext,
	gadget: OsGadgetRow,
	revision: OsGadgetRevisionRow,
): Promise<{ gadget: OsGadgetRow; revision: OsGadgetRevisionRow } | undefined> {
	try {
		if (gadget.status !== "active") return undefined;
		const manifest = mapGadgetRevision(revision).manifest;
		const kind = outputEditorKindOfManifest(manifest);
		const settings = manifest.config?.settings;
		if (!kind || editorManifestVersion(settings) >= EDITORS[kind].version)
			return undefined;
		const slot = editorManifestSlot(settings);
		if (!slot) return undefined;
		const db = queryDb(context);
		const bound = await findOutputEditorBinding(db, gadget, slot);
		if (!bound) return undefined;
		// The install path holds the binding CAS and the stale-manifest
		// upgrade; re-reading shows whether this gadget moved to it, by this
		// read or by a concurrent one that won the CAS.
		let refusal: string | undefined;
		try {
			await installOutputEditor(
				{
					workspaceId: gadget.workspaceId,
					outputId: bound.providerResourceId,
					kind,
				},
				context,
			);
		} catch (error) {
			if (!(error instanceof ORPCError) || !REFUSALS.has(error.code))
				throw error;
			refusal = error.code;
		}
		const upgraded = await getOsGadget(db, {
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
		});
		if (
			!upgraded?.currentRevisionId ||
			upgraded.currentRevisionId === revision.id
		) {
			if (refusal)
				console.info(
					JSON.stringify({
						event: "output_editor_upgrade_refused",
						organizationId: gadget.organizationId,
						gadgetId: gadget.id,
						code: refusal,
					}),
				);
			return undefined;
		}
		const upgradedRevision = await getOsGadgetRevision(db, {
			organizationId: gadget.organizationId,
			revisionId: upgraded.currentRevisionId,
		});
		return upgradedRevision
			? { gadget: upgraded, revision: upgradedRevision }
			: undefined;
	} catch (error) {
		console.warn(
			JSON.stringify({
				event: "output_editor_upgrade_failed",
				organizationId: gadget.organizationId,
				gadgetId: gadget.id,
				exception: safeExceptionTopology(error),
			}),
		);
		return undefined;
	}
}
