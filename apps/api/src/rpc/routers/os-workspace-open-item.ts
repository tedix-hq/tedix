import { call as callProcedure, implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import type { BaseContext } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { gadgetsGet, gadgetsGetCode, gadgetsList } from "./gadget-reads";
import { osCollaboratorsContractRouter as collaborators } from "./os-collaborators";
import { outputsGet, outputsList } from "./os-output-reads";
import { osWorkspaceProcedures } from "./os-workspace-library";
import { osWorkspaceResourceProcedures } from "./os-workspace-resources";

const readOs = implement(osWorkspacesContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(osAudit(OS_WORKSPACES_AUDIT))
	.use(AUTHZ.osRead);

/**
 * One reply for a page that opens a file or app from a link. Every part is
 * the answer of the read the page would otherwise make, with that read's own
 * checks, so nothing here decides who may see what. The parts run together,
 * and none is returned unless the access check passes.
 */
export const openItem = readOs.workspaces.openItem.handler(
	async ({ input, context }) => {
		const { workspaceId, itemType, itemId, limit } = input;
		const options = (path: string) => ({ context, path: path.split("/") });
		// The page reads a missing part itself and then sees the real error.
		const part = <T>(read: Promise<T>) => read.catch(() => null);

		const readLinkedOutput = (outputId: string) =>
			part(
				callProcedure(
					outputsGet,
					{ outputId, workspaceId },
					options("osWorkspaces/outputs/get"),
				),
			);
		const directOutput =
			itemType === "output" ? readLinkedOutput(itemId) : null;

		const lists = Promise.all([
			part(
				callProcedure(
					gadgetsList,
					{ workspaceId, status: "active", limit },
					options("osWorkspaces/gadgets/list"),
				),
			),
			part(
				callProcedure(
					osWorkspaceResourceProcedures.list,
					{ workspaceId, status: "active", limit },
					options("osWorkspaces/resources/list"),
				),
			),
		]);
		const opening = lists.then(async ([gadgets, resources]) => {
			// The same pairing the page uses: a file names its editor app.
			const links = (resources?.items ?? []).filter(
				(row) =>
					row.providerId === "tedix" &&
					row.resourceType === "output" &&
					typeof row.metadata.gadgetId === "string",
			);
			const outputId =
				itemType === "output"
					? itemId
					: links.find((row) => row.metadata.gadgetId === itemId)
							?.providerResourceId;
			const linkedId = links.find((row) => row.providerResourceId === itemId)
				?.metadata.gadgetId;
			const gadgetId =
				itemType === "gadget"
					? itemId
					: typeof linkedId === "string" &&
						  gadgets?.items.some((row) => row.id === linkedId)
						? linkedId
						: undefined;
			const [output, gadget, opened, code] = await Promise.all([
				itemType === "output"
					? directOutput
					: outputId
						? readLinkedOutput(outputId)
						: null,
				gadgetId
					? part(
							callProcedure(
								gadgetsGet,
								{ workspaceId, gadgetId },
								options("osWorkspaces/gadgets/get"),
							),
						)
					: null,
				gadgetId
					? part(
							callProcedure(
								collaborators.open,
								{ workspaceId, appId: gadgetId },
								options("osCollaborators/open"),
							),
						)
					: null,
				gadgetId
					? part(
							callProcedure(
								gadgetsGetCode,
								{
									workspaceId,
									gadgetId,
									knownFilesSha256: input.knownFilesSha256,
								},
								options("osWorkspaces/gadgets/getCode"),
							),
						)
					: null,
			]);
			return { output, gadget, opened, code };
		});
		const [access, workspace, outputs, [gadgets, resources], parts] =
			await Promise.all([
				callProcedure(
					collaborators.access,
					{ workspaceId },
					options("osCollaborators/access"),
				),
				part(
					callProcedure(
						osWorkspaceProcedures.get,
						{ workspaceId },
						options("osWorkspaces/workspaces/get"),
					),
				),
				part(
					callProcedure(
						outputsList,
						{ workspaceId, limit },
						options("osWorkspaces/outputs/list"),
					),
				),
				lists,
				opening,
			]);
		return { access, workspace, gadgets, outputs, resources, ...parts };
	},
);
