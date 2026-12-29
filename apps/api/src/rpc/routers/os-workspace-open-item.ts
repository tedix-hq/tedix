import { call as callProcedure, implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { withSharedReads } from "@tedix/db/core-store/shared-reads";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { skipOutputValidation, type BaseContext } from "../orpc";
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
 * checks, so nothing here decides who may see what. The parts run together
 * and share identical database reads. Without access, or without one of the
 * lists, the whole reply fails.
 */
// Every part is already checked against its own schema by its own read, and a
// large sheet is slow to check twice.
export const openItem = skipOutputValidation(
	readOs.workspaces.openItem.handler(({ input, context }) =>
		withSharedReads(async () => {
			const { workspaceId, itemType, itemId, limit } = input;
			const options = (path: string) => ({ context, path: path.split("/") });
			// The page asks again for a file or app that is missing here, and then
			// shows why it cannot open.
			const part = <T>(read: Promise<T>) => read.catch(() => null);

			const readLinkedOutput = (outputId: string) =>
				part(
					callProcedure(
						outputsGet,
						{ outputId, workspaceId },
						options("osWorkspaces/outputs/get"),
					),
				);
			const openApp = async (gadgetId: string) => {
				const readCode = () =>
					part(
						callProcedure(
							gadgetsGetCode,
							{
								workspaceId,
								gadgetId,
								knownFilesSha256: input.knownFilesSha256,
							},
							options("osWorkspaces/gadgets/getCode"),
						),
					);
				const [gadget, opened, code] = await Promise.all([
					part(
						callProcedure(
							gadgetsGet,
							{ workspaceId, gadgetId },
							options("osWorkspaces/gadgets/get"),
						),
					),
					part(
						callProcedure(
							collaborators.open,
							{ workspaceId, appId: gadgetId },
							options("osCollaborators/open"),
						),
					),
					readCode(),
				]);
				// Reading the app of a file brings an older editor up to date. The code
				// read beside it is then the old one, and the page would ask again.
				const upgraded =
					code?.code &&
					gadget?.currentRevision &&
					code.code.revisionId !== gadget.currentRevision.id;
				return { gadget, opened, code: upgraded ? await readCode() : code };
			};
			const resourceList = callProcedure(
				osWorkspaceResourceProcedures.list,
				{ workspaceId, status: "active", limit },
				options("osWorkspaces/resources/list"),
			);
			// The same pairing the page uses: a source row names a file's app.
			const link = resourceList.then(({ items }) =>
				items.find(
					(row) =>
						row.providerId === "tedix" &&
						row.resourceType === "output" &&
						(itemType === "output"
							? row.providerResourceId
							: row.metadata.gadgetId) === itemId,
				),
			);
			const app =
				itemType === "gadget"
					? openApp(itemId)
					: link.then((row) =>
							typeof row?.metadata.gadgetId === "string"
								? openApp(row.metadata.gadgetId)
								: { gadget: null, opened: null, code: null },
						);
			const file =
				itemType === "output"
					? readLinkedOutput(itemId)
					: link.then((row) =>
							row ? readLinkedOutput(row.providerResourceId) : null,
						);
			const [
				access,
				workspace,
				gadgets,
				outputs,
				resources,
				output,
				{ gadget, opened, code },
			] = await Promise.all([
				callProcedure(
					collaborators.access,
					{ workspaceId },
					options("osCollaborators/access"),
				),
				callProcedure(
					osWorkspaceProcedures.get,
					{ workspaceId },
					options("osWorkspaces/workspaces/get"),
				),
				callProcedure(
					gadgetsList,
					{ workspaceId, status: "active", limit },
					options("osWorkspaces/gadgets/list"),
				),
				callProcedure(
					outputsList,
					{ workspaceId, limit },
					options("osWorkspaces/outputs/list"),
				),
				resourceList,
				file,
				app,
			]);
			return {
				access,
				workspace,
				gadgets,
				outputs,
				resources,
				output,
				gadget,
				opened,
				code,
			};
		}),
	),
);
