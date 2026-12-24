export const OFFICE_SNAPSHOT_NAMESPACE = "office.operations.v1";

export function officeSnapshotKey(owner: {
	organizationId: string;
	userId: string;
}) {
	return {
		userId: owner.userId,
		namespace: OFFICE_SNAPSHOT_NAMESPACE,
		key: owner.organizationId,
	};
}
