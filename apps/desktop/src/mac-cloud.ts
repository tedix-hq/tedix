import type { Session } from "electron";
import type { ScreenContext } from "@tedix/api-contract/utils/mac-control";
import { isOsPage } from "./navigation";
import { osCall } from "./os-call";

export type MacAccount =
	| { session: Session; page: string; email: string }
	| "local"
	| "signed-out";

export function macCloud(account: () => MacAccount) {
	const initial = account();
	if (initial === "local") return;
	function current() {
		const next = account();
		if (
			typeof initial === "string" ||
			typeof next === "string" ||
			!isOsPage(initial.page) ||
			!isOsPage(next.page) ||
			new URL(initial.page).origin !== new URL(next.page).origin ||
			initial.session !== next.session ||
			initial.email !== next.email
		)
			throw Error("Reopen Control Mac after signing in to Tedix Cloud.");
		return { session: next.session, origin: new URL(next.page).origin };
	}
	return {
		ready: typeof initial !== "string" && isOsPage(initial.page),
		current,
		async plan(input: ScreenContext, signal: AbortSignal) {
			const { session, origin } = current();
			const result = await osCall<{ step: string }>(
				session,
				origin,
				"voice/planMacStep",
				input,
				signal,
			);
			current();
			return result.step;
		},
		async transcribe(body: FormData, signal: AbortSignal) {
			const { session, origin } = current();
			const options = {
				credentials: "include",
				redirect: "error",
				cache: "no-store",
				signal,
			} as const;
			const response = await session.fetch(
				origin + "/api/kernel/ws-token",
				options,
			);
			if (!response.ok) throw Error("Voice sign-in failed");
			const { token } = (await response.json()) as { token?: string };
			if (!token || typeof token !== "string")
				throw Error("Voice sign-in failed");
			current();
			const transcript = await session.fetch(
				origin + "/api/kernel/voice/transcribe",
				{
					...options,
					method: "POST",
					headers: { Authorization: "Bearer " + token },
					body,
				},
			);
			current();
			return transcript;
		},
	};
}
