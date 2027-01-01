import { env as workerEnv } from "cloudflare:workers";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import type { BaseContext } from "../orpc";
import { osWorkspacesContractRouter } from "./os-workspaces";
import { workInteractionsContractRouter } from "./work-interactions";

const OWNER = "member-robin";
const OTHER = "member-kai";

async function setup() {
	const { db, engine, url } = await createWorkspaceTestCore(
		"00000000-0000-4000-8000-000000000001",
	);
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-robin','00000000-0000-4000-8000-000000000001','member-robin','robin@example.test','member','active'),
		       ('m-kai','00000000-0000-4000-8000-000000000001','member-kai','kai@example.test','member','active');
	`);
	workspaceOutputFixture(db);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	Object.assign(workerEnv, env);
	const context = (sub: string) =>
		({
			authType: "user",
			db,
			env,
			headers: new Headers(),
			organizationId: "00000000-0000-4000-8000-000000000001",
			url: new URL("https://api.tedix.test/rpc/os-workspaces"),
			user: {
				aud: "test",
				dct: "tenant-1",
				exp: 2,
				iat: 1,
				iss: "https://auth.tedix.test",
				permissions: ["os:read", "os:author", "tedis:read"],
				roles: [],
				sub,
			},
		}) as BaseContext;
	const member = (sub: string) =>
		createRouterClient(osWorkspacesContractRouter, {
			context: context(sub),
			interceptors: [workspaceTestRequest],
		});
	const questions = (sub: string) =>
		createRouterClient(workInteractionsContractRouter, {
			context: context(sub),
			interceptors: [workspaceTestRequest],
		});
	const addTask = (id: string, title: string) =>
		engine.exec(
			`INSERT INTO work_items (id, org_id, title, disposition, accountable_owner_type, accountable_owner_id, admission_spec_revision, metadata, created_at, updated_at)
			VALUES ('${id}','00000000-0000-4000-8000-000000000001','${title}','accepted','user','member-robin','test','{}','2027-01-01T00:00:00.000Z','2027-01-01T00:00:00.000Z')`,
		);
	const fileTask = (id: string, workspaceId: string) =>
		engine.exec(
			`UPDATE work_items SET workspace_id = '${workspaceId}' WHERE id = '${id}'`,
		);
	return { member, questions, addTask, fileTask };
}

describe("customer page", () => {
	it("lists sourced records, keeps one decision and hides what the reader cannot open", async () => {
		const { member, questions, addTask, fileTask } = await setup();
		const task = "00000000-0000-4000-8000-00000000c001";
		await addTask(task, "Call Northwind Bakery");
		await questions(OWNER).create({
			workItemId: task,
			kind: "question",
			subject: "Which day can they take delivery?",
			prompt: "Ask before the call.",
			reason: "Only Kai knows the delivery day.",
			requestedFrom: { type: "user", id: OTHER },
		});
		const owner = member(OWNER);
		const { workspace: team } = await owner.workspaces.create({
			name: "Sales",
			visibility: "org",
		});
		const { workspace: mine } = await owner.workspaces.create({
			name: "Robin (private)",
			visibility: "private",
		});
		const privateTask = "00000000-0000-4000-8000-00000000c002";
		await addTask(privateTask, "Northwind Bakery discount call");
		await fileTask(privateTask, mine.id);
		const document = async (workspaceId: string, title: string) =>
			(
				await owner.outputs.create({
					kind: "document",
					title,
					workspaceId,
					content: {
						kind: "document",
						blocks: [{ type: "paragraph", text: title }],
					},
				})
			).output.id;
		const shared = await document(team.id, "Northwind Bakery order notes");
		const private_ = await document(mine.id, "Northwind Bakery discount plan");
		const linked = await document(team.id, "Delivery terms");
		const { output: sheet } = await owner.outputs.create({
			kind: "sheet",
			title: "Customers",
			workspaceId: team.id,
			content: {
				kind: "sheet",
				columns: ["Customer", "Email", "Terms"],
				rows: [
					[
						"Northwind Bakery",
						"orders@northwind.example",
						`https://os.tedix.test/outputs/${linked} https://os.tedix.test/work/items/${privateTask}`,
					],
				],
			},
		});
		const input = {
			workspaceId: team.id,
			sheetOutputId: sheet.id,
			name: "northwind bakery",
		};
		const seen = async (sub: string) => {
			const page = await member(sub).customerPages.get(input);
			return {
				contact: page.contact.map((cell) => cell.value),
				matches: new Map(page.records.map((r) => [r.id, r.match])),
				sources: page.records.every((r) => r.source && r.at && r.href),
				page,
			};
		};

		const first = await seen(OWNER);
		expect(first.contact[0]).toBe("orders@northwind.example");
		expect(first.sources).toBe(true);
		expect(first.matches).toEqual(
			new Map([
				[shared, "possible"],
				[private_, "possible"],
				[linked, "linked"],
				[task, "possible"],
				[privateTask, "linked"],
			]),
		);
		expect(first.page.questions.map((q) => q.title)).toEqual([
			"Which day can they take delivery?",
		]);
		const other = await seen(OTHER);
		expect([...other.matches.keys()].sort()).toEqual(
			[shared, linked, task].sort(),
		);
		expect(JSON.stringify(other.page)).not.toContain("discount");

		const decide = (
			sub: string,
			id: string,
			decision: "confirmed" | "removed",
		) =>
			member(sub).customerPages.decide({
				...input,
				kind: "file",
				id,
				decision,
			});
		await expect(decide(OTHER, private_, "removed")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(await decide(OWNER, shared, "removed")).toEqual({
			decision: "removed",
		});
		expect(await decide(OTHER, shared, "confirmed")).toEqual({
			decision: "removed",
		});
		expect(await decide(OWNER, private_, "confirmed")).toEqual({
			decision: "confirmed",
		});
		expect((await seen(OWNER)).matches).toEqual(
			new Map([
				[private_, "confirmed"],
				[linked, "linked"],
				[privateTask, "linked"],
				[task, "possible"],
			]),
		);
		expect((await seen(OTHER)).matches).toEqual(
			new Map([
				[linked, "linked"],
				[task, "possible"],
			]),
		);
	});
});
