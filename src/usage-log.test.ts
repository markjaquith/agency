import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { cleanupTempDir, createTempDir } from "./test-utils"
import {
	buildFailureRecord,
	exportUsageEvents,
	recordFailure,
	recordUsageEvent,
	usageOutcomeCode,
} from "./usage-log"

describe("usage logging", () => {
	const tempDirs: string[] = []

	afterEach(() => Promise.all(tempDirs.splice(0).map(cleanupTempDir)))

	test("maps only reviewed failure categories", () => {
		expect(usageOutcomeCode({ _tag: "WorkbaseNotFoundError" })).toBe(
			"WORKBASE_NOT_FOUND",
		)
		expect(usageOutcomeCode({ _tag: "private-customer-id" })).toBe(
			"COMMAND_FAILED",
		)
		expect(usageOutcomeCode({ _tag: "WorktreeError" })).toBe("WORKTREE_ERROR")
		expect(
			usageOutcomeCode({
				_tag: "PushError",
				protocolCode: "PUSH_PRECONDITION",
			}),
		).toBe("PUSH_PRECONDITION")
		expect(
			usageOutcomeCode({ _tag: "PushError", protocolCode: "customer data" }),
		).toBe("COMMAND_FAILED")
	})

	test("stores versioned privacy-safe events in session order", async () => {
		const state = await createTempDir()
		tempDirs.push(state)
		const env = {
			XDG_STATE_HOME: state,
			AGENCY_SESSION_ID: "session-1",
			AGENCY_INVOCATION_SOURCE: "automation",
			AGENCY_USAGE_TEST: "1",
		} as NodeJS.ProcessEnv
		for (const commandPath of ["worktree/prepare", "context"]) {
			await recordUsageEvent(
				{
					commandPath,
					flagNames: ["json", "task", "json"],
					durationMs: 12.4,
					outcome: "success",
					outcomeCode: "SUCCESS",
					exitStatus: 0,
					...(commandPath === "context"
						? {
								vcs: "git" as const,
								terminalStage: "publish",
								category: "success",
							}
						: {}),
				},
				"1.2.3",
				env,
			)
		}

		expect(await Bun.file(join(state, "agency/usage.sqlite3")).exists()).toBe(
			true,
		)
		const events = await exportUsageEvents(env)
		expect(events).toEqual([
			expect.objectContaining({
				version: 2,
				journeyId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
				journeySequence: 1,
				invocationSource: "automation",
				isTest: true,
				agencyVersion: "1.2.3",
				commandPath: "worktree/prepare",
				flagNames: ["json", "task"],
				durationMs: 12,
				outcome: "success",
				outcomeCode: "SUCCESS",
				exitStatus: 0,
			}),
			expect.objectContaining({
				journeySequence: 2,
				commandPath: "context",
				vcs: "git",
				terminalStage: "publish",
				category: "success",
			}),
		])
		expect(JSON.stringify(events)).not.toContain("session-1")
	})

	test("supports opt-out and ignores unavailable storage", async () => {
		const state = await createTempDir()
		tempDirs.push(state)
		const disabled = {
			XDG_STATE_HOME: state,
			AGENCY_NO_USAGE_LOG: "true",
		} as NodeJS.ProcessEnv
		await recordUsageEvent(
			{
				commandPath: "status",
				flagNames: [],
				durationMs: 1,
				outcome: "failure",
				outcomeCode: "COMMAND_FAILED",
				exitStatus: 1,
			},
			"1.2.3",
			disabled,
		)
		expect(await Bun.file(join(state, "agency/usage.sqlite3")).exists()).toBe(
			false,
		)

		const blocked = join(state, "blocked")
		await Bun.write(blocked, "not a directory")
		await expect(
			recordUsageEvent(
				{
					commandPath: "status",
					flagNames: [],
					durationMs: 1,
					outcome: "failure",
					outcomeCode: "COMMAND_FAILED",
					exitStatus: 1,
				},
				"1.2.3",
				{ AGENCY_USAGE_DB: join(blocked, "usage.sqlite3") },
			),
		).resolves.toBeUndefined()
		await rm(blocked)
	})

	test("prunes expired events on every database access", async () => {
		const state = await createTempDir()
		tempDirs.push(state)
		const env = {
			XDG_STATE_HOME: state,
			AGENCY_USAGE_RETENTION_DAYS: "30",
		} as NodeJS.ProcessEnv
		await recordUsageEvent(
			{
				commandPath: "status",
				flagNames: [],
				durationMs: 1,
				outcome: "success",
				outcomeCode: "SUCCESS",
				exitStatus: 0,
			},
			"1.2.3",
			env,
		)
		const database = new Database(join(state, "agency/usage.sqlite3"))
		database.run(
			"UPDATE usage_events SET occurred_at = datetime('now', '-31 days')",
		)
		database.close()

		expect(await exportUsageEvents(env)).toEqual([])
	})

	test("removes legacy events that may contain positional values", async () => {
		const state = await createTempDir()
		tempDirs.push(state)
		const path = join(state, "usage.sqlite3")
		const database = new Database(path, { create: true })
		database.run(
			"CREATE TABLE usage_events (id INTEGER PRIMARY KEY, command_path TEXT NOT NULL)",
		)
		database.run("INSERT INTO usage_events (command_path) VALUES (?)", [
			"task/private-customer-id",
		])
		database.close()
		const env = { AGENCY_USAGE_DB: path } as NodeJS.ProcessEnv

		await recordUsageEvent(
			{
				commandPath: "task/show",
				flagNames: [],
				durationMs: 1,
				outcome: "success",
				outcomeCode: "SUCCESS",
				exitStatus: 0,
			},
			"1.2.3",
			env,
		)

		expect(await exportUsageEvents(env)).toEqual([
			expect.objectContaining({ commandPath: "task/show", version: 2 }),
		])
	})

	test("adds the failure link column to existing version 2 databases", async () => {
		const state = await createTempDir()
		tempDirs.push(state)
		const path = join(state, "usage.sqlite3")
		const database = new Database(path, { create: true })
		database.run(`
			CREATE TABLE usage_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				event_version INTEGER NOT NULL,
				journey_id TEXT,
				journey_sequence INTEGER,
				invocation_source TEXT NOT NULL,
				is_test INTEGER NOT NULL,
				occurred_at TEXT NOT NULL,
				agency_version TEXT NOT NULL,
				command_path TEXT NOT NULL,
				flag_names TEXT NOT NULL,
				duration_ms INTEGER NOT NULL,
				outcome TEXT NOT NULL,
				outcome_code TEXT NOT NULL,
				exit_status INTEGER NOT NULL,
				vcs TEXT,
				terminal_stage TEXT,
				category TEXT
			)
		`)
		database.run(
			`INSERT INTO usage_events (event_version, invocation_source, is_test,
				occurred_at, agency_version, command_path, flag_names, duration_ms,
				outcome, outcome_code, exit_status)
			VALUES (2, 'human', 0, ?, '1.0.0', 'status', '[]', 1, 'success', 'SUCCESS', 0)`,
			[new Date().toISOString()],
		)
		database.close()
		const env = { AGENCY_USAGE_DB: path } as NodeJS.ProcessEnv

		await recordUsageEvent(
			{
				commandPath: "work",
				flagNames: ["auto"],
				durationMs: 1,
				outcome: "failure",
				outcomeCode: "COMMAND_FAILED",
				exitStatus: 1,
				failureId: "failure-1",
			},
			"1.2.3",
			env,
		)

		const events = await exportUsageEvents(env)
		expect(events).toEqual([
			expect.objectContaining({ commandPath: "status" }),
			expect.objectContaining({ commandPath: "work", failureId: "failure-1" }),
		])
		expect(events[0]).not.toHaveProperty("failureId")
	})

	test("saves redacted, size-limited failure details", async () => {
		const state = await createTempDir()
		tempDirs.push(state)
		const env = { XDG_STATE_HOME: state } as NodeJS.ProcessEnv
		const error = {
			_tag: "WorktreeError",
			message:
				"Failed to fetch 'agency'. Created worktrees and branches were rolled back",
			cause: {
				_tag: "WorktreeError",
				message: "Failed to fetch 'agency'",
				failure: {
					stage: "fetch",
					command: [
						"git",
						"fetch",
						"https://user:ghp_abcdefghijklmnopqrstuvwxyz0123@example.com/repo.git",
						"main",
					],
					exitCode: 128,
					stderr: `${"x".repeat(9_000)}\nfatal: Authentication failed; password=hunter2`,
				},
			},
		}
		const record = buildFailureRecord(error, {
			commandPath: "work",
			agencyVersion: "1.2.3",
			id: "failure-1",
			now: new Date("2026-12-07T17:45:49.000Z"),
		})
		const path = await recordFailure(record, env)

		expect(path).toBe(join(state, "agency/failures/failure-1.json"))
		const saved = JSON.parse(await Bun.file(path!).text())
		expect(saved).toMatchObject({
			version: 1,
			id: "failure-1",
			occurredAt: "2026-12-07T17:45:49.000Z",
			agencyVersion: "1.2.3",
			commandPath: "work",
			outcomeCode: "COMMAND_FAILED",
			errorTag: "WorktreeError",
			stage: "fetch",
			command: [
				"git",
				"fetch",
				"https://<redacted>@example.com/repo.git",
				"main",
			],
			exitCode: 128,
		})
		expect(saved.stderr.length).toBeLessThanOrEqual(8_001)
		expect(saved.stderr).toEndWith(
			"fatal: Authentication failed; password=<redacted>",
		)
		expect(JSON.stringify(saved)).not.toContain("ghp_")
		expect(JSON.stringify(saved)).not.toContain("hunter2")

		expect(
			await recordFailure(record, { ...env, AGENCY_NO_USAGE_LOG: "1" }),
		).toBeNull()
	})
})
