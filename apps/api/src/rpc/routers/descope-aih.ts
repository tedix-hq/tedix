import {
	deleteCiMcpCredentialClientProcedure,
	issueCiMcpCredentialProcedure,
} from "./descope-aih-ci-credentials";
import {
	deleteMcpClientProcedure,
	repairDevtoolDcrClientsProcedure,
	searchMcpClientsProcedure,
	updateMcpClientProcedure,
} from "./descope-aih-clients";
import {
	auditDriftProcedure,
	auditOrganizationDriftProcedure,
	repairStaleFgaRelationProcedure,
} from "./descope-aih-drift";
import {
	createMcpServerProcedure,
	deleteMcpServerProcedure,
	listMcpServersProcedure,
	loadMcpServerProcedure,
	reconcileMcpAppServersProcedure,
	updateMcpServerProcedure,
} from "./descope-aih-servers";
import { descopeAihOs } from "./descope-aih-shared";

export const descopeAihContractRouter = descopeAihOs.router({
	listMcpServers: listMcpServersProcedure,
	loadMcpServer: loadMcpServerProcedure,
	createMcpServer: createMcpServerProcedure,
	updateMcpServer: updateMcpServerProcedure,
	deleteMcpServer: deleteMcpServerProcedure,
	searchMcpClients: searchMcpClientsProcedure,
	updateMcpClient: updateMcpClientProcedure,
	deleteMcpClient: deleteMcpClientProcedure,
	repairDevtoolDcrClients: repairDevtoolDcrClientsProcedure,
	issueCiMcpCredential: issueCiMcpCredentialProcedure,
	deleteCiMcpCredentialClient: deleteCiMcpCredentialClientProcedure,
	auditDrift: auditDriftProcedure,
	repairStaleFgaRelation: repairStaleFgaRelationProcedure,
	auditOrganizationDrift: auditOrganizationDriftProcedure,
	reconcileMcpAppServers: reconcileMcpAppServersProcedure,
});
