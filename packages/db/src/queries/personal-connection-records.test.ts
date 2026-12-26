import { expect, it } from "vite-plus/test";
import { userConfigs } from "../schema-pg/core";
import { pgTableDdl } from "../test/pg-schema-ddl";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	createPersonalConnections,
	readPersonalConnections,
	updatePersonalConnections,
} from "./personal-connection-records";

it("keeps one person's unnamed sign-ins without a partial first record", async () => {
	const { db, engine, close } = await createPGliteFacade();
	try {
		for (const ddl of pgTableDdl(userConfigs)) await engine.exec(ddl);
		// A connect before the first list must not hide the other accounts.
		await updatePersonalConnections(db, "user-1", { connected: ["notion"] });
		expect(await readPersonalConnections(db, "user-1")).toBeNull();

		await createPersonalConnections(db, "user-1", ["github"]);
		await createPersonalConnections(db, "user-2", ["github"]);
		await updatePersonalConnections(db, "user-1", {
			connected: ["notion", "org-1:search"],
			disconnected: ["github"],
		});
		// A slow first list cannot replace the newer record.
		await createPersonalConnections(db, "user-1", ["github"]);
		expect(await readPersonalConnections(db, "user-1")).toEqual(
			new Set(["notion", "org-1:search"]),
		);
		expect(await readPersonalConnections(db, "user-2")).toEqual(
			new Set(["github"]),
		);
	} finally {
		await close();
	}
});
