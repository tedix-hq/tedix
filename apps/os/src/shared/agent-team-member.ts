import { MemberSchema } from "@tedix/api-contract/schemas/organization";

/** The roster and View access fields available to a Team check runner. */
export const agentTeamMemberSchema = MemberSchema.pick({
	id: true,
	email: true,
	name: true,
	avatarUrl: true,
	role: true,
	kind: true,
	tediId: true,
	customPermissions: true,
	status: true,
});
