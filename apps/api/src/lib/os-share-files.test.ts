import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import {
	osShareLinkInvitees,
	osShareLinks,
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema-pg/tables/workspaces";
import { eq } from "drizzle-orm";
import {
	createOsShareLink,
	revokeOsShareLink,
} from "@tedix/db/queries/os-shares";
import {
	saveNewOutput,
	saveOutputRevision,
} from "../services/workspace-output-revisions";
import { describe, expect, it } from "vite-plus/test";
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
	const { db, engine } = await createWorkspaceTestCore(ORG);
	await engine.query(
		"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('share-author', $1, $2, 'author@example.test', 'member', 'active')",
		[ORG, accountability.createdById],
	);
	await engine.query(
		"UPDATE organizations SET name = 'Example', slug = 'example', descope_tenant_id = 'tenant-1' WHERE id = $1",
		[ORG],
	);
	workspaceOutputFixture(db);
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
		await saveNewOutput(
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
	const invitees = osShareLinkInvitees;
	if (verifiedEmail) {
		await db.insert(invitees).values({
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
		invitees,
		links: osShareLinks,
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
			.update(f.links)
			.set({ expiresAt: "2020-01-01T00:00:00.000Z" })
			.where(eq(f.links.id, f.linkId));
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
		await saveOutputRevision(f.db, {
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

		await f.db.delete(f.invitees);
		expect((await f.metadata()).status).toBe(404);
		expect((await f.read(url)).status).toBe(404);
	});
});
