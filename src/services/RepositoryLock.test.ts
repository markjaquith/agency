import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"
import { cleanupTempDir, createTempDir, runTestEffect } from "../test-utils"
import {
	recentFetch,
	recordFetch,
	repositoryStateDirectory,
	withRepositoryLocks,
} from "./RepositoryLock"

const git = async (args: string[], cwd?: string) => {
	const process = Bun.spawn(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	})
	if ((await process.exited) !== 0)
		throw new Error(await new Response(process.stderr).text())
}

const deadPid = () => {
	const child = Bun.spawnSync(["sh", "-c", "echo $$"])
	return Number(new TextDecoder().decode(child.stdout).trim())
}

describe("withRepositoryLocks", () => {
	const tempDirs: string[] = []

	afterEach(() => Promise.all(tempDirs.splice(0).map(cleanupTempDir)))

	const createRepository = async () => {
		const root = await createTempDir()
		tempDirs.push(root)
		const repositoryPath = join(root, "repo")
		await git(["init", "--bare", repositoryPath])
		return repositoryPath
	}

	test("stores locks in the repository's Git common directory", async () => {
		const repositoryPath = await createRepository()
		expect(await runTestEffect(repositoryStateDirectory(repositoryPath))).toBe(
			join(repositoryPath, "agency"),
		)
	})

	test("waits for another holder instead of failing", async () => {
		const repositoryPath = await createRepository()
		const target = { alias: "agency", repositoryPath }
		const order: string[] = []
		const messages: string[] = []
		let release!: () => void
		const released = new Promise<void>((resolve) => {
			release = resolve
		})
		let entered!: () => void
		const enteredPromise = new Promise<void>((resolve) => {
			entered = resolve
		})
		const first = runTestEffect(
			withRepositoryLocks(
				[target],
				Effect.promise(async () => {
					order.push("first:start")
					entered()
					await released
					order.push("first:end")
				}),
			),
		)
		await enteredPromise
		const second = runTestEffect(
			withRepositoryLocks(
				[target],
				Effect.sync(() => order.push("second")),
				{
					pollIntervalMs: 10,
					onWait: (message) => messages.push(message),
					onAcquired: (message) => messages.push(message),
				},
			),
		)
		await Bun.sleep(100)
		expect(order).toEqual(["first:start"])
		release()
		await Promise.all([first, second])
		expect(order).toEqual(["first:start", "first:end", "second"])
		expect(messages[0]).toStartWith(
			"Waiting for another Agency operation on 'agency' (pid ",
		)
		expect(messages.at(-1)).toBe("Acquired the repository lock for 'agency'")
		expect(await readdir(join(repositoryPath, "agency"))).toEqual([])
	})

	test("reports the holder and a remediation when waiting times out", async () => {
		const repositoryPath = await createRepository()
		const target = { alias: "agency", repositoryPath }
		let release!: () => void
		const released = new Promise<void>((resolve) => {
			release = resolve
		})
		let entered!: () => void
		const enteredPromise = new Promise<void>((resolve) => {
			entered = resolve
		})
		const holder = runTestEffect(
			withRepositoryLocks(
				[target],
				Effect.promise(async () => {
					entered()
					await released
				}),
			),
		)
		await enteredPromise
		const result = await runTestEffect(
			Effect.result(
				withRepositoryLocks([target], Effect.void, {
					timeoutMs: 50,
					pollIntervalMs: 10,
				}),
			),
		)
		release()
		await holder
		const lockPath = join(repositoryPath, "agency", "repo.lock")
		expect(result).toMatchObject({
			_tag: "Failure",
			failure: {
				_tag: "RepositoryLockError",
				alias: "agency",
				lockPath,
				owner: { pid: process.pid },
				remediation: `If no Agency operation is running for 'agency', remove the lock with: rm '${lockPath}'`,
			},
		})
		expect(
			(result as { failure: { message: string } }).failure.message,
		).toMatch(
			/^Timed out after 0\.1 seconds waiting for the repository lock on 'agency' held by pid \d+/,
		)
	})

	test("reclaims a lock whose owner process is dead", async () => {
		const repositoryPath = await createRepository()
		const directory = join(repositoryPath, "agency")
		await mkdir(directory, { recursive: true })
		const pid = deadPid()
		await writeFile(
			join(directory, "repo.lock"),
			JSON.stringify({
				pid,
				token: "stale-token",
				hostname: hostname(),
				acquiredAt: new Date().toISOString(),
				command: "agency work",
			}),
		)
		const messages: string[] = []
		let observed = ""
		await runTestEffect(
			withRepositoryLocks(
				[{ alias: "agency", repositoryPath }],
				Effect.promise(async () => {
					observed = await readFile(join(directory, "repo.lock"), "utf8")
				}),
				{ onWait: (message) => messages.push(message), timeoutMs: 1_000 },
			),
		)
		expect(JSON.parse(observed)).toMatchObject({ pid: process.pid })
		expect(messages).toEqual([
			expect.stringContaining(
				`Reclaimed a stale repository lock (pid ${pid}, agency work`,
			),
		])
		expect(messages[0]).toContain(
			`because its owner process ${pid} is no longer running for 'agency'`,
		)
		expect(await readdir(directory)).toEqual([])
	})

	test("reclaims an old lock even when its owner pid is alive", async () => {
		const repositoryPath = await createRepository()
		const directory = join(repositoryPath, "agency")
		await mkdir(directory, { recursive: true })
		const lock = {
			pid: process.pid,
			token: "old-token",
			hostname: hostname(),
			acquiredAt: new Date(Date.now() - 10_000).toISOString(),
			command: "",
		}
		await writeFile(join(directory, "repo.lock"), JSON.stringify(lock))
		const messages: string[] = []
		await runTestEffect(
			withRepositoryLocks([{ alias: "agency", repositoryPath }], Effect.void, {
				staleAfterMs: 5_000,
				onWait: (message) => messages.push(message),
			}),
		)
		expect(messages).toEqual([
			expect.stringContaining(
				"because it is older than 5 seconds for 'agency'",
			),
		])

		await writeFile(
			join(directory, "repo.lock"),
			JSON.stringify({ ...lock, hostname: "another-host", pid: deadPid() }),
		)
		const result = await runTestEffect(
			Effect.result(
				withRepositoryLocks(
					[{ alias: "agency", repositoryPath }],
					Effect.void,
					{ staleAfterMs: 60_000, timeoutMs: 30, pollIntervalMs: 10 },
				),
			),
		)
		expect(result).toMatchObject({
			_tag: "Failure",
			failure: { _tag: "RepositoryLockError" },
		})
	})

	test("acquires several repositories in sorted alias order", async () => {
		const first = await createRepository()
		const second = await createRepository()
		const seen: string[] = []
		await runTestEffect(
			withRepositoryLocks(
				[
					{ alias: "zeta", repositoryPath: second },
					{ alias: "alpha", repositoryPath: first },
				],
				Effect.promise(async () => {
					for (const path of [first, second])
						seen.push(...(await readdir(join(path, "agency"))))
				}),
			),
		)
		expect(seen).toEqual(["repo.lock", "repo.lock"])
	})

	test("remembers recent fetches only within the window", async () => {
		const repositoryPath = await createRepository()
		const directory = join(repositoryPath, "agency")
		const commit = "a".repeat(40)
		await runTestEffect(recordFetch(directory, "origin", "main", commit, 1_000))
		expect(
			await runTestEffect(
				recentFetch(directory, "origin", "main", 60_000, 30_000),
			),
		).toEqual({ fetchedAt: 1_000, commit, ageMs: 29_000 })
		expect(
			await runTestEffect(
				recentFetch(directory, "origin", "main", 60_000, 62_000),
			),
		).toBeNull()
		expect(
			await runTestEffect(
				recentFetch(directory, "origin", "other", 60_000, 30_000),
			),
		).toBeNull()
	})
})
