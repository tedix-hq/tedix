/** Subject keys are derived from the reviewed descriptor, never request metadata. */
export function tenantPolicySubjectKey(value: unknown): string | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const descriptor = value as Record<string, unknown>;
	const nonempty = (v: unknown): v is string =>
		typeof v === "string" && v.length > 0;
	if (descriptor.kind === "profile" && nonempty(descriptor.actorUserId))
		return JSON.stringify(["user", descriptor.actorUserId]);
	if (descriptor.kind !== "machine" && descriptor.kind !== "native_rpc")
		return null;
	const subject = descriptor.subject;
	if (!subject || typeof subject !== "object" || Array.isArray(subject))
		return null;
	const s = subject as Record<string, unknown>;
	if (!nonempty(s.principalId) || !nonempty(s.mcpServerId)) return null;
	if (s.scope === "principal")
		return JSON.stringify(["machine-principal", s.principalId, s.mcpServerId]);
	if (
		s.scope === "session" &&
		nonempty(s.sessionId) &&
		nonempty(s.clientRecordId)
	)
		return JSON.stringify([
			"machine-session",
			s.principalId,
			s.mcpServerId,
			s.sessionId,
			s.clientRecordId,
		]);
	return null;
}
