import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { organizations } from "@tedix/db/schema/organizations";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { eq } from "drizzle-orm";
import { DatabaseSync } from "node:sqlite";
import {
	createOsShareLink,
	revokeOsShareLink,
} from "@tedix/db/queries/os-shares";
import {
	createOsOutput,
	createOsOutputRevision,
} from "../services/workspace-output-revisions";
import { createDbQueryClient } from "@tedix/db/query-client";
import {
	osShareLinkInvitees,
	osShareLinks,
	osShareSessions,
} from "@tedix/db/schema/os-shares";
import {
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { handleOsShareFile, serveOsShareFile } from "./os-share-files";
import { openOsShareSession } from "./os-share-redemption";

const ORG = "org-fictional";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const VIDEO = "22222222-2222-4222-8222-222222222222";
const OTHER_FILE = "33333333-3333-4333-8333-333333333333";
const GUEST_EMAIL = "guest@example.test";
const BYTES = new TextEncoder().encode("0123456789");
const accountability = {
	organizationId: ORG,
	createdByKind: "user" as const,
	createdById: "user-1",
	createdAt: "2026-08-14T10:00:00.000Z",
};

function bucket() {
	const objects = new Map<string, Uint8Array>();
	return {
		objects,
		get: async (
			key: string,
			options?: { range: { offset: number; length: number } },
		) => {
			const bytes = objects.get(key);
			if (!bytes) return null;
			const slice = options
				? bytes.slice(
						options.range.offset,
						options.range.offset + options.range.length,
					)
				: bytes;
			return {
				size: bytes.length,
				body: slice,
				json: async () => JSON.parse(new TextDecoder().decode(bytes)),
			};
		},
		head: async (key: string) => {
			const bytes = objects.get(key);
			return bytes ? { size: bytes.length } : null;
		},
	};
}

function storeFile(
	r2: ReturnType<typeof bucket>,
	resourceId: string,
	filename: string,
) {
	const key = workspaceFileKey(ORG, WORKSPACE, resourceId);
	r2.objects.set(key, BYTES);
	r2.objects.set(
		`${key}.json`,
		new TextEncoder().encode(
			JSON.stringify({
				...accountability,
				workspaceId: WORKSPACE,
				resourceId,
				filename,
				mimeType: "video/mp4",
				size: BYTES.length,
				uploadId: "upload-1",
				expiresAt: accountability.createdAt,
				mimeValidated: true,
			}),
		),
	);
}

function documentWithFile(workspaceId: string, resourceId: string) {
	return JSON.stringify({
		kind: "document",
		file: { workspaceId, resourceId },
		blocks: [],
	});
}

async function fixture(verifiedEmail?: string) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			organizations,
			organizationMembers,
			osWorkspaces,
			osWorkspaceResources,
			osShareLinks,
			osShareSessions,
			osShareLinkInvitees,
		),
	);
	sqlite.exec(
		`INSERT INTO organizations (id, name, slug, descope_tenant_id) VALUES ('${ORG}', 'Example', 'example', 'tenant-1');`,
	);
	const db = createDbQueryClient(createD1Facade(sqlite));
	workspaceOutputFixture(sqlite);
	await db.insert(osWorkspaces).values({
		...accountability,
		id: WORKSPACE,
		name: "Pilot",
		status: "active",
		updatedAt: accountability.createdAt,
	});
	const r2 = bucket();
	for (const [outputId, resourceId, title] of [
		["out-video", VIDEO, "highlights.mp4"],
		["out-other", OTHER_FILE, "other.mp4"],
	] as const) {
		await db.insert(osWorkspaceResources).values({
			...accountability,
			id: resourceId,
			workspaceId: WORKSPACE,
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "file",
			providerResourceId: resourceId,
			name: title,
			status: "active",
			updatedAt: accountability.createdAt,
		});
		storeFile(r2, resourceId, title);
		await createOsOutput(
			db,
			{
				...accountability,
				id: outputId,
				workspaceId: WORKSPACE,
				kind: "document",
				title,
				status: "active",
				currentRevisionId: `${outputId}-rev`,
				updatedAt: accountability.createdAt,
			},
			{
				...accountability,
				id: `${outputId}-rev`,
				outputId,
				revision: 1,
				content: documentWithFile(WORKSPACE, resourceId),
				note: null,
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
			},
		);
	}
	const env = {
		SKILL_ARTIFACTS: r2 as unknown as R2Bucket,
		SECRETS_MASTER_KEY: "fictional-test-secret",
	};
	const link = await createOsShareLink(db, {
		...accountability,
		id: crypto.randomUUID(),
		resourceType: "output",
		resourceId: "out-video",
		tokenHash: "unused-redemption-token-hash",
		role: "viewer",
		access: verifiedEmail ? "invited" : "anyone_with_link",
	});
	if (verifiedEmail) {
		await db.insert(osShareLinkInvitees).values({
			id: crypto.randomUUID(),
			organizationId: ORG,
			shareLinkId: link.id,
			email: verifiedEmail,
			addedByKind: "user",
			addedById: accountability.createdById,
		});
	}
	const session = await openOsShareSession(
		db,
		link,
		new Date().toISOString(),
		undefined,
		undefined,
		undefined,
		verifiedEmail,
	);
	const { sessionToken } = (await session.json()) as { sessionToken: string };
	const metadata = (outputId = "out-video") =>
		handleOsShareFile(env, db, sessionToken, outputId);
	return {
		db,
		linkId: link.id,
		metadata,
		async signedUrl() {
			const response = await metadata();
			expect(response.status).toBe(200);
			const { url } = (await response.json()) as { url: string };
			return new URL(url, "https://example.test");
		},
		read(url: URL, range = "bytes=2-5") {
			const [, , , , sessionId, outputId] = url.pathname.split("/");
			return serveOsShareFile(
				new Request(url, { headers: { Range: range } }),
				env,
				db,
				{ sessionId: sessionId!, outputId: decodeURIComponent(outputId!) },
			);
		},
	};
}

describe("share-scoped file endpoint", () => {
	it("returns 404 for the file URL once the link is revoked", async () => {
		const f = await fixture();
		const url = await f.signedUrl();
		await revokeOsShareLink(f.db, {
			organizationId: ORG,
			shareLinkId: f.linkId,
		});
		expect((await f.read(url)).status).toBe(404);
		expect((await f.metadata()).status).toBe(404);
	});

	it("returns 404 for the file URL once the link expires", async () => {
		const f = await fixture();
		const url = await f.signedUrl();
		await f.db
			.update(osShareLinks)
			.set({ expiresAt: "2020-01-01T00:00:00.000Z" })
			.where(eq(osShareLinks.id, f.linkId));
		expect((await f.read(url)).status).toBe(404);
	});

	it("denies file metadata for an unshared output and rejects a tampered URL", async () => {
		const f = await fixture();
		expect((await f.metadata("out-other")).status).toBe(404);
		const url = await f.signedUrl();
		url.searchParams.set("sig", "forged");
		expect((await f.read(url)).status).toBe(404);
	});

	it("refuses a document whose file lives in another workspace", async () => {
		const f = await fixture();
		await createOsOutputRevision(f.db, {
			...accountability,
			id: "foreign-file-rev",
			outputId: "out-video",
			expectedRevision: 1,
			content: documentWithFile("44444444-4444-4444-8444-444444444444", VIDEO),
		});
		expect((await f.metadata()).status).toBe(404);
	});

	it("serves bounded ranges only while the guest remains invited", async () => {
		const f = await fixture(GUEST_EMAIL);
		const url = await f.signedUrl();
		const partial = await f.read(url);
		expect(partial.status).toBe(206);
		expect(partial.headers.get("Content-Range")).toBe("bytes 2-5/10");
		expect(await partial.text()).toBe("2345");
		expect((await f.read(url, "bytes=10-")).status).toBe(416);

		await f.db.delete(osShareLinkInvitees);
		expect((await f.metadata()).status).toBe(404);
		expect((await f.read(url)).status).toBe(404);
	});
});
