import { organizationsContract } from "@tedix/api-contract/contracts/organizations";
import { osAudit } from "../os-audit";
import { ORGANIZATION_SETTINGS_AUDIT } from "../settings-audit";
import { authedOrganizationsOs } from "./organizations-base";

export const auditedApiKeysOs = authedOrganizationsOs.use(
	osAudit(ORGANIZATION_SETTINGS_AUDIT, organizationsContract),
);
