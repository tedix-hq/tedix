import type {
	OrganizationAuditRuntime,
	OrganizationLogRetentionRuntime,
	OrganizationLogRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-log-rpc";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv } from "./env";

/**
 * The organization's log store, or undefined while this Worker has no
 * `ORGANIZATION_LOG` binding (appends then answer `forward` and reads
 * `not_live`, and the api fails the call).
 */
export function organizationLog(
	env: WorkspaceEnv,
	organizationId: string,
):
	| (OrganizationLogRuntime &
			OrganizationAuditRuntime &
			OrganizationLogRetentionRuntime)
	| undefined {
	const namespace = (env as { ORGANIZATION_LOG?: DurableObjectNamespace })
		.ORGANIZATION_LOG;
	if (!namespace) return undefined;
	return durableObjectStubByName(
		namespace,
		env,
		`org:${organizationId}`,
	) as unknown as OrganizationLogRuntime &
		OrganizationAuditRuntime &
		OrganizationLogRetentionRuntime;
}
