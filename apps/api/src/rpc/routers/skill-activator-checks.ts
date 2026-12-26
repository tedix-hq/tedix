import { type BaseContext, createError, ErrorCodes } from "../orpc";

/** A person's sign-in, used by that person or by their agent. */
export function isSignInSkillActivator(
	context: Pick<BaseContext, "authType" | "user">,
): boolean {
	return context.authType === "user" && Boolean(context.user?.sub);
}

export function requireSignInForSkillPromotion(context: BaseContext): void {
	if (!isSignInSkillActivator(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Promoting a tedi's skill needs a person's sign-in, used by that person or their agent; tedis and machine credentials may only propose and test",
		);
	}
}
