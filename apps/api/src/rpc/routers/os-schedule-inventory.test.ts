import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { projectTediSchedule } from "./os-schedule-projection";
import { createTediSchedule, updateTediSchedule } from "./os-schedule-tedi";

const { fetchAdmin, getTedi } = vi.hoisted(() => ({
	fetchAdmin: vi.fn(),
	getTedi: vi.fn(),
}));
vi.mock("./tedis/runtime-admin", () => ({ agentAdminFetch: fetchAdmin }));
vi.mock("@tedix/db/queries/tedi-reads", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediByIdForOrganization: getTedi,
}));

it("only shows a private guest reminder to its recorded sender", () => {
	const tedi = { id: "tedi", name: "Tedi", displayName: null };
	const runtimeRow = {
		id: "reminder",
		callback: "onCronFire",
		sessionTarget: "workspace-reminder:sender-chat-hash",
		guestReminder: { userId: "sender", text: "Check the agenda" },
		message: "Private internal reminder prompt",
		source: "tool",
	};
	const sender = { userId: "sender", ownsTedi: false };
	expect(projectTediSchedule(runtimeRow, tedi, sender, false)).toEqual({
		id: "reminder",
		kind: "tedi",
		tediId: "tedi",
		name: "Check the agenda",
		source: "Tedi",
		enabled: true,
		cron: null,
		nextRunAt: null,
		canManage: true,
	});
	const tediOwner = { userId: "owner", ownsTedi: true };
	expect(projectTediSchedule(runtimeRow, tedi, tediOwner, false)).toBeNull();
	expect(projectTediSchedule(runtimeRow, tedi, null, true)).toBeNull();

	const legacy = { ...runtimeRow, guestReminder: undefined };
	expect(projectTediSchedule(legacy, tedi, tediOwner, false)).toBeNull();
});

it("only offers tedi schedule edits to people with update permission", () => {
	const tedi = { id: "tedi", name: "Tedi", displayName: null };
	const runtimeRow = {
		id: "job",
		callback: "onCronFire",
		message: "Check the board",
	};
	const owner = { userId: "owner", ownsTedi: true };
	const editor = { ...owner, canEdit: true };
	expect(projectTediSchedule(runtimeRow, tedi, owner, false)).toMatchObject({
		canControl: true,
	});
	expect(
		projectTediSchedule(runtimeRow, tedi, owner, false),
	).not.toHaveProperty("edit");
	expect(projectTediSchedule(runtimeRow, tedi, editor, false)).toMatchObject({
		edit: { message: "Check the board" },
	});
	expect(
		projectTediSchedule(
			{ ...runtimeRow, source: "template" },
			tedi,
			editor,
			false,
		),
	).toMatchObject({
		canManage: false,
	});
	expect(projectTediSchedule(runtimeRow, tedi, null, true)).toMatchObject({
		canManage: false,
	});
});

it("shows a recurring job's stop date, but only editors can extend it", () => {
	const tedi = { id: "tedi", name: "Tedi", displayName: null };
	const owner = { userId: "owner", ownsTedi: true };
	const raw = {
		id: "monthly",
		callback: "onCronFire",
		kind: "cron",
		source: "tool",
		expiresAt: "2027-01-29T12:00:00.000Z",
		nextRunAt: "2027-02-01T00:00:00.000Z",
	};
	const editor = { ...owner, canEdit: true };
	expect(projectTediSchedule(raw, tedi, editor, false)).toMatchObject({
		expiresAt: raw.expiresAt,
		canExtend: true,
		nextRunAt: null,
	});
	expect(projectTediSchedule(raw, tedi, owner, false)).toMatchObject({
		expiresAt: raw.expiresAt,
		canExtend: false,
	});
	expect(
		projectTediSchedule({ ...raw, source: "template" }, tedi, editor, false),
	).not.toHaveProperty("expiresAt");
});

const TEDI_ID = "11111111-1111-4111-8111-111111111111";
const context = (extra: object = {}) =>
	({ db: {}, organizationId: "org-1", ...extra }) as unknown as BaseContext;
const created = {
	tediId: TEDI_ID,
	name: "supervise",
	kind: "cron" as const,
	expr: "*/30 * * * *",
	message: "Check the board",
	session: "main",
};

beforeEach(() => {
	fetchAdmin.mockReset();
	getTedi.mockReset();
	getTedi.mockResolvedValue({ id: TEDI_ID, slug: "cto" });
});

it("creates a tedi schedule through the runtime's cron tool and reports the saved job", async () => {
	fetchAdmin.mockResolvedValue({
		ok: true,
		status: 200,
		json: {
			ok: true,
			job: {
				id: "job-1",
				name: "supervise",
				kind: "cron",
				expr: "*/30 * * * *",
				message: "Check the board",
				sessionTarget: "main",
				nextRunIso: "2026-12-16T14:00:00.000Z",
				expiresAt: "2027-01-15T13:30:00.000Z",
				stopNotice: "Stops on 15 January",
			},
			retiredIds: ["old"],
		},
	});
	await expect(createTediSchedule(context(), created)).resolves.toMatchObject({
		schedule: {
			id: "job-1",
			kind: "cron",
			session: "main",
			paused: false,
			stopNotice: "Stops on 15 January",
		},
		replacedIds: ["old"],
	});
	expect(fetchAdmin).toHaveBeenCalledWith(
		expect.anything(),
		expect.anything(),
		"/__admin/schedules/create",
		expect.objectContaining({
			body: {
				job: {
					name: "supervise",
					message: "Check the board",
					schedule: { kind: "cron", expr: "*/30 * * * *" },
				},
				sessionKey: "main",
			},
		}),
	);
});

it("surfaces the runtime's ceilings as a bad request", async () => {
	fetchAdmin.mockResolvedValue({
		ok: true,
		status: 200,
		json: { ok: false, error: "recurring interval too short" },
	});
	await expect(
		createTediSchedule(context(), { ...created, kind: "every", everyMs: 1000 }),
	).rejects.toMatchObject({
		code: "BAD_REQUEST",
		message: "recurring interval too short",
	});
});

it("lets a tedi schedule only its own wakes and needs a field to change", async () => {
	await expect(
		createTediSchedule(context({ tediId: "someone-else" }), created),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		updateTediSchedule(context(), { tediId: TEDI_ID, id: "job-1" }),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(fetchAdmin).not.toHaveBeenCalled();
});

it("sends only the changed fields when editing", async () => {
	fetchAdmin.mockResolvedValue({
		ok: true,
		status: 200,
		json: { ok: true, job: { id: "job-1", kind: "every", everyMs: 3_600_000 } },
	});
	await updateTediSchedule(context(), {
		tediId: TEDI_ID,
		id: "job-1",
		kind: "every",
		everyMs: 3_600_000,
	});
	expect(fetchAdmin.mock.calls[0]?.[3].body).toEqual({
		id: "job-1",
		job: { schedule: { kind: "every", everyMs: 3_600_000 } },
		sessionKey: undefined,
	});
});
