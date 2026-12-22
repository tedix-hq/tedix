import { type BaseContext, createError, ErrorCodes } from "../orpc";

export function isHumanSkillActivator(
	context: Pick<BaseContext, "authType" | "user">,
): boolean {
	return context.authType === "user" && Boolean(context.user?.sub);
}

export function requireHumanSkillActivation(context: BaseContext): void {
	if (!isHumanSkillActivator(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A signed-in human operator must activate skill proposals; tedis and machine credentials may propose and test, but cannot activate",
		);
	}
}
