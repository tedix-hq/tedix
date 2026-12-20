import { beforeAll } from "vite-plus/test";
import { createDbClient } from "../client";
import {
	loadedD1ClientFactory,
	registerD1ClientFactory,
} from "../d1-client-factory";

beforeAll(() => {
	// A full client mock replaces the module's normal factory registration.
	if (loadedD1ClientFactory()) return;
	registerD1ClientFactory({
		createDbClient,
		createDbSession() {
			throw new Error("This test fixture does not provide a D1 session");
		},
	});
});
