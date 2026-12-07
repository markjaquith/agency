import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { isTransientGitLockFailure, retryTransientGitFetch } from "./git-fetch"

const result = (exitCode: number, stderr = "") => ({
	exitCode,
	stdout: "",
	stderr,
})

describe("isTransientGitLockFailure", () => {
	test("recognizes concurrent Git lock failures", () => {
		for (const stderr of [
			"error: cannot lock ref 'refs/remotes/origin/main': is at 1111 but expected 2222",
			"fatal: Unable to create '/repo/shallow.lock': File exists.",
			"error: Unable to create '/repo/.git/FETCH_HEAD.lock': File exists.\nAnother git process seems to be running in this repository",
			"error: could not lock config file .git/config: File exists",
			" ! 1111..2222  main -> origin/main  (unable to update local ref)",
		])
			expect(isTransientGitLockFailure(stderr)).toBe(true)
	})

	test("treats authentication, missing refs, and other errors as permanent", () => {
		for (const stderr of [
			"fatal: Authentication failed for 'https://example.com/repo.git/'",
			"fatal: couldn't find remote ref refs/heads/missing",
			"ERROR: Repository not found.\nfatal: Could not read from remote repository.",
			"git@github.com: Permission denied (publickey).",
			"fatal: unable to access 'https://example.com/': Could not resolve host",
			"",
		])
			expect(isTransientGitLockFailure(stderr)).toBe(false)
	})
})

describe("retryTransientGitFetch", () => {
	test("retries transient lock failures with backoff until success", async () => {
		const outcomes = [
			result(1, "error: cannot lock ref 'refs/remotes/origin/main'"),
			result(128, "fatal: Unable to create 'shallow.lock': File exists."),
			result(0),
		]
		const retries: number[] = []
		let calls = 0
		const final = await Effect.runPromise(
			retryTransientGitFetch(
				Effect.sync(() => outcomes[calls++]!),
				{
					baseDelayMs: 1,
					onRetry: (attempt, delayMs) => {
						retries.push(attempt)
						expect(delayMs).toBeGreaterThanOrEqual(2 ** (attempt - 1))
					},
				},
			),
		)
		expect(final.exitCode).toBe(0)
		expect(calls).toBe(3)
		expect(retries).toEqual([1, 2])
	})

	test("returns permanent failures without retrying", async () => {
		let calls = 0
		const final = await Effect.runPromise(
			retryTransientGitFetch(
				Effect.sync(() => {
					calls++
					return result(128, "fatal: couldn't find remote ref missing")
				}),
				{ baseDelayMs: 1 },
			),
		)
		expect(final.exitCode).toBe(128)
		expect(calls).toBe(1)
	})

	test("stops after the configured number of retries", async () => {
		let calls = 0
		const final = await Effect.runPromise(
			retryTransientGitFetch(
				Effect.sync(() => {
					calls++
					return result(1, "error: cannot lock ref 'refs/remotes/origin/main'")
				}),
				{ baseDelayMs: 1, retries: 2 },
			),
		)
		expect(final.exitCode).toBe(1)
		expect(calls).toBe(3)
	})
})
