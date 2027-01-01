import { describe, expect, it } from "vite-plus/test";
import {
	dateOrderOf,
	groupImportedTasks,
	importedTasks,
	matchMember,
	readImportDate,
	readPastedTasks,
	readTaskFile,
} from "./task-import";

const file = (name: string, text: string) =>
	readTaskFile(name, new TextEncoder().encode(text));

describe("task import", () => {
	it.each([
		[
			"trello",
			"board.csv",
			`Card ID,Card Name,Card URL,Card Description,Labels,Members,Due Date,Due Reminder,List ID,List Name,Board ID,Board Name,Archived,Start Date,Due Complete
65f0c1a2b3,Book the hall,https://trello.example/c/1,"For 40 people, with chairs",Event (green),"annaberg, tomli",2027-01-15T12:00:00.000Z,-1,l1,Doing,b1,Launch,false,,false
65f0c1a2b4,Old card,,,,,,,l1,Doing,b1,Launch,true,,false`,
			"annaberg",
		],
		[
			"asana",
			"Launch.csv",
			`Task ID,Created At,Completed At,Last Modified,Name,Section/Column,Assignee,Assignee Email,Start Date,Due Date,Tags,Notes,Projects,Parent task
1209876543210987,2026-12-01,,2026-12-02,Book the hall,Doing,Anna Berg,anna@harbour.example,,2027-01-15,event,"For 40 people, with chairs",Launch,
1209876543210988,2026-12-01,2026-12-20,2026-12-20,Old card,Doing,,,,,,,Launch,`,
			"anna@harbour.example",
		],
		[
			"linear",
			"export.csv",
			`"ID","Team","Title","Description","Status","Estimate","Priority","Project ID","Project","Creator","Assignee","Labels","Created","Updated","Completed","Canceled","Archived","Due Date","Parent issue"
"OPS-1","Ops","Book the hall","For 40 people, with chairs","In Progress","","High","","Launch","tom","anna@harbour.example","event","2026-12-01T09:00:00.000Z","2026-12-01T09:00:00.000Z","","","","2027-01-15",""
"OPS-2","Ops","Old card","","Done","","Low","","Launch","tom","","","2026-12-01T09:00:00.000Z","2026-12-01T09:00:00.000Z","2026-12-05T09:00:00.000Z","","","",""`,
			"anna@harbour.example",
		],
		[
			"notion",
			"Tasks 0123456789abcdef0123456789abcdef.csv",
			`\uFEFFTask name,Status,Assignee,Due,Priority
Book the hall,In progress,Anna Berg,"January 15, 2027",High
Old card,Done,,,`,
			"Anna Berg",
		],
		[
			"sheet",
			"tasks.csv",
			`Aufgabe;Wer;Fällig;Status
Book the hall;Anna Berg;15.01.2027;offen
Old card;;;erledigt`,
			"Anna Berg",
		],
	])("knows the columns of a %s export", async (tool, name, text, person) => {
		const table = await file(name, text);
		expect(table.tool).toBe(tool);
		const { tasks, unreadableDates } = importedTasks(table, "day");
		expect(unreadableDates).toBe(0);
		expect(tasks).toMatchObject([
			{
				title: "Book the hall",
				dueDate: "2027-01-15",
				person,
				finished: false,
			},
			{ title: "Old card", finished: true },
		]);
	});

	it("reads a Trello board on the free plan, which exports only JSON", async () => {
		const table = await file(
			"board.json",
			JSON.stringify({
				lists: [
					{ id: "l1", name: "Doing", closed: false },
					{ id: "l2", name: "Later", closed: true },
				],
				members: [{ id: "m1", fullName: "Anna Berg" }],
				actions: [
					{
						type: "commentCard",
						idMemberCreator: "m1",
						date: "2026-12-18T13:45:00Z",
						data: {
							card: { id: "c1" },
							text: "The quote is ready.\nPlease review.",
						},
					},
					{
						type: "updateCard",
						data: { card: { id: "c1" }, text: "Not a comment" },
					},
					{
						type: "commentCard",
						data: { card: { id: "other" }, text: "Wrong card" },
					},
				],
				cards: [
					{
						id: "c1",
						name: "Book the hall",
						desc: "",
						idList: "l1",
						idMembers: ["m1"],
						labels: [{ name: "Sound, lighting" }, { name: "Rush" }],
						due: null,
					},
					{
						id: "c2",
						name: "On a closed list",
						desc: "",
						idList: "l2",
						idMembers: [],
					},
				],
			}),
		);
		const { tasks } = importedTasks(table, "day", {
			groups: new Map([["Doing", "group-1"]]),
			priorities: new Map([["Rush", "high"]]),
		});
		expect(tasks).toMatchObject([
			{
				key: "trello:c1",
				person: "Anna Berg",
				finished: false,
				groupId: "group-1",
				priority: "high",
				detailFields: ["Members", "Labels", "Card ID"],
				comments: [
					{
						author: "Anna Berg",
						date: "2026-12-18T13:45:00Z",
						body: "The quote is ready.\nPlease review.",
					},
				],
			},
			{ key: "trello:c2", finished: true },
		]);
		expect(tasks[0]?.description).toContain("Labels: Sound, lighting");
		expect(tasks[0]?.description).not.toMatch(/Doing|Rush|quote/);
	});

	it("keeps long IDs apart and gives equal titles a key each", async () => {
		const asana = await file(
			"a.csv",
			"Task ID,Name,Completed At,Comments,Comment Author,Comment Date\n12098765432109871,A,,Check the quote,Sam River,18 Dec 2026\n12098765432109872,B,,",
		);
		expect(importedTasks(asana, "day").tasks).toMatchObject([
			{
				key: "asana:12098765432109871",
				comments: [
					{ body: "Check the quote", author: "Sam River", date: "18 Dec 2026" },
				],
			},
			{ key: "asana:12098765432109872" },
		]);
		const list = readPastedTasks("Task\tID\nCall\tOLD-01\ncall\tOLD-02");
		expect(importedTasks(list, "day").tasks).toMatchObject([
			{ key: "title:call", description: expect.stringContaining("ID: OLD-01") },
			{
				key: "title:call#2",
				description: expect.stringContaining("ID: OLD-02"),
			},
		]);
	});

	it("groups repeated source rows without renumbering saved same-title keys", () => {
		const table = readPastedTasks(
			"Task,Details\nCall,Harbour office\nCall,Harbour office\nCall,Ticket office\nCall,\nCall,\n",
		);
		const { tasks } = importedTasks(table, "day");
		expect(groupImportedTasks(table, tasks)).toEqual([
			{ key: "title:call", rows: [0, 1], versions: [tasks[0]] },
			{ key: "title:call#3", rows: [2], versions: [tasks[2]] },
			{ key: "title:call#4", rows: [3], versions: [tasks[3]] },
			{ key: "title:call#5", rows: [4], versions: [tasks[4]] },
		]);
	});

	it("keeps distinct versions of a source ID and reuses the first open row's key", () => {
		const table = readPastedTasks(
			"Card ID,Card Name,List Name,Due Date\nc1,Call,Done,\nc1,Call,Doing,2027-01-03\nc1,Call,Doing,2027-01-04\nc1,Call,Doing,2027-01-04\nc2,Call,Doing,2027-01-04\n",
		);
		const { tasks } = importedTasks(table, "day");
		expect(tasks[0]?.finished).toBe(true);
		expect(groupImportedTasks(table, tasks)).toEqual([
			{ key: "trello:c1#2", rows: [0, 1, 2, 3], versions: tasks.slice(0, 3) },
			{ key: "trello:c2", rows: [4], versions: [tasks[4]] },
		]);
	});

	it("takes pasted lines as tasks, commas included", () => {
		const table = readPastedTasks(
			"- [ ] Buy milk, eggs and bread\n2. Call the harbour office\n\n• Print posters",
		);
		expect(importedTasks(table, "day").tasks.map(({ title }) => title)).toEqual(
			["Buy milk, eggs and bread", "Call the harbour office", "Print posters"],
		);
	});

	it("never guesses between day and month", () => {
		expect(dateOrderOf(["03/04/2027", "05/06/2027"])).toBeNull();
		expect(dateOrderOf(["03/04/2027", "25/06/2027"])).toBe("day");
		expect(dateOrderOf(["03/04/2027", "06/25/2027"])).toBe("month");
		expect(readImportDate("03/04/2027", "day")).toBe("2027-04-03");
		expect(readImportDate("03/04/2027", "month")).toBe("2027-03-04");
		expect(readImportDate("31/02/2027", "day")).toBeNull();
		expect(readImportDate("next week", "day")).toBeNull();
		expect(readImportDate("46037", "day")).toBe("2026-01-15");
		expect(readImportDate("May 1, 2027 → May 3, 2027", "day", true)).toBe(
			"2027-05-03",
		);
	});

	it("matches a person only when one member fits", () => {
		const members = [
			{ name: "Anna Berg", email: "anna@harbour.example" },
			{ name: "Tom Li", email: "tom.li@harbour.example" },
			{ name: "Tom Ray", email: "ray@harbour.example" },
		];
		expect(matchMember("ANNA@harbour.example", members)).toBe(members[0]);
		expect(matchMember("Anna", members)).toBe(members[0]);
		expect(matchMember("Tom", members)).toBeUndefined();
	});
});
