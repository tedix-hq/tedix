import { ORPCError } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { CLIENT_ERROR_CODES } from "../../rpc/orpc";
import { resolveCalendarAdapter } from "./credentials";

vi.mock("@tedix/db/queries/connection-providers", () => ({
	listConnectionProviders: async () => [
		{ id: "google-calendar", descopeAppId: "google-cal" },
	],
}));
const instance = {
	id: "inst",
	providerId: "google-cal",
	label: "Work",
	tokenIds: ["token"],
	tokenSub: "subject",
};
vi.mock("@tedix/db/queries/connection-instances", () => ({
	listConnectionInstances: async () => [instance],
	getConnectionInstance: async () => instance,
}));
vi.mock("@tedix/auth/named-connection-tokens", () => ({
	fetchPersonalConnectionToken: async () => ({
		id: "token",
		tokenSub: "subject",
		accessToken: "access",
		scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
	}),
}));

describe("resolveCalendarAdapter", () => {
	it("rejects writes on a read-only account with a client error, not a 500", async () => {
		const { adapter } = await resolveCalendarAdapter(
			{ authType: "user", user: { sub: "owner" }, db: {}, env: {} } as never,
			"org",
			{
				adapter: "google",
				providerId: "google-cal",
				connectionScope: "user",
				connectionInstanceId: "inst",
			},
		);
		const error = await adapter
			.create({} as never, {} as never)
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ORPCError);
		expect(error).toMatchObject({ code: "PRECONDITION_FAILED" });
		expect(
			CLIENT_ERROR_CODES.has((error as ORPCError<string, unknown>).code),
		).toBe(true);
	});
});
