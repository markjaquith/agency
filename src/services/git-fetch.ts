import { Effect } from "effect"

interface GitCommandResult {
	readonly exitCode: number
	readonly stderr: string
}

const permanentFailurePatterns = [
	/authentication failed/i,
	/could not read (username|password)/i,
	/permission denied/i,
	/repository not found/i,
	/couldn't find remote ref/i,
	/does not appear to be a git repository/i,
	/invalid refspec/i,
]

const transientLockPatterns = [
	/\.lock\b/i,
	/cannot lock ref/i,
	/could not lock/i,
	/unable to lock/i,
	/but expected/i,
	/unable to create/i,
	/another git process seems to be running/i,
	/unable to update local ref/i,
]

/**
 * Identifies fetch failures caused by another Git process holding a lock in
 * the same repository. Authentication, missing-ref, and other failures are
 * permanent and must not be retried.
 */
export const isTransientGitLockFailure = (stderr: string) =>
	!permanentFailurePatterns.some((pattern) => pattern.test(stderr)) &&
	transientLockPatterns.some((pattern) => pattern.test(stderr))

export interface GitFetchRetryOptions {
	/** Number of retries after the first attempt. */
	readonly retries?: number
	readonly baseDelayMs?: number
	readonly onRetry?: (attempt: number, delayMs: number, stderr: string) => void
}

/**
 * Runs a Git fetch, retrying with exponential backoff and jitter while it fails
 * with a transient lock error. Returns the final result so callers keep their
 * existing failure reporting.
 */
export const retryTransientGitFetch = <E, R>(
	run: Effect.Effect<GitCommandResult & { readonly stdout: string }, E, R>,
	options: GitFetchRetryOptions = {},
) =>
	Effect.gen(function* () {
		const retries = options.retries ?? 3
		const baseDelayMs = options.baseDelayMs ?? 1_000
		let attempt = 0
		while (true) {
			const result = yield* run
			if (
				result.exitCode === 0 ||
				attempt >= retries ||
				!isTransientGitLockFailure(result.stderr)
			)
				return result
			attempt += 1
			const delayMs =
				baseDelayMs * 2 ** (attempt - 1) +
				Math.floor(Math.random() * baseDelayMs)
			options.onRetry?.(attempt, delayMs, result.stderr)
			yield* Effect.sleep(delayMs)
		}
	})
