import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { createExternalAgentAttributionProcedures } from "./external-agent-attribution-routes";
import { createExternalAgentCredentialProcedures } from "./external-agent-credential-routes";
import { createExternalAgentPrincipalProcedures } from "./external-agent-principal-routes";
import { createExternalAgentSessionProcedures } from "./external-agent-session-routes";
import { baseErrors } from "../errors";

export const externalAgentIdentityContract = oc
	.route({ tags: ["external-agent-identity"], prefix: "/external-agents" })
	.errors(baseErrors)
	.router({
		...createExternalAgentPrincipalProcedures(),
		...createExternalAgentSessionProcedures(),
		...createExternalAgentCredentialProcedures(),
		...createExternalAgentAttributionProcedures(),
	});

export type ExternalAgentIdentityContract =
	typeof externalAgentIdentityContract;
