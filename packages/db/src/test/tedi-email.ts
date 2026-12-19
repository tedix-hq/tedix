import { onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "./test-postgres";

export async function createMailboxFixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-1', 'First', 'first'), ('org-2', 'Second', 'second');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('tedi-1', 'org-1', 'First', 'first'), ('tedi-2', 'org-1', 'Second', 'second');
	`);
	return fixture;
}
