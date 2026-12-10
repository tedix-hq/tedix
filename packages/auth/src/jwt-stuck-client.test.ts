import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const now = Math.floor(Date.now() / 1000);
const claims = { sub: "U_example", iss: "P_example", exp: now + 600 };

/**
 * One entry per SDK client the module creates: true means it never answers,
 * a string means every call is rejected with that SDK error.
 */
let stuckClients: (boolean | string)[] = [];
let clientsCreated = 0;

vi.mock("@descope/node-sdk", () => ({
	default: () => {
		const stuck = stuckClients[clientsCreated] ?? false;
		clientsCreated += 1;
		return {
			validateSession: () =>
				typeof stuck === "string"
					? Promise.reject(new Error(stuck))
					: stuck
						? new Promise(() => {})
						: Promise.resolve({ jwt: "token", token: claims }),
		};
	},
}));

const { TokenValidationError, validateToken } = await import("./jwt");

describe("validateToken with a client that stopped answering", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(console, "warn").mockImplementation(() => {});
		clientsCreated = 0;
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps the client and rejects the token on an ordinary verification failure", async () => {
		stuckClients = [
			"session validation failed. Error: JWSSignatureVerificationFailed: signature verification failed",
			false,
		];
		const error = await validateToken("token", {
			projectId: "P_bad_signature",
		}).catch((caught: unknown) => caught);
		expect((error as InstanceType<typeof TokenValidationError>).code).toBe(
			"SIGNATURE_INVALID",
		);
		expect(clientsCreated).toBe(1);
	});
});
