import { Data, Effect } from "effect"
import { randomUUID } from "node:crypto"
import {
	link,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises"
import { hostname } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { FileSystemService } from "./FileSystemService"

export class RepositoryLockError extends Data.TaggedError(
	"RepositoryLockError",
)<{
	readonly message: string
	readonly alias: string
	readonly lockPath: string
	readonly owner?: RepositoryLockOwner | null
	readonly remediation?: string
	readonly cause?: unknown
}> {}

export interface RepositoryLockOwner {
	readonly pid: number
	readonly token: string
	readonly hostname: string
	readonly acquiredAt: string
	readonly command: string
}

export interface RepositoryLockTarget {
	readonly alias: string
	readonly repositoryPath: string
}

export interface RepositoryLockOptions {
	/** Maximum time to wait for another holder before failing. */
	readonly timeoutMs?: number
	/** Age after which a lock is reclaimed even if its owner looks alive. */
	readonly staleAfterMs?: number
	readonly pollIntervalMs?: number
	/** Reports waiting, and reclaimed stale locks, to the caller. */
	readonly onWait?: (message: string) => void
	readonly onAcquired?: (message: string) => void
}

const defaultTimeoutMs = 15 * 60 * 1000
const defaultStaleAfterMs = 30 * 60 * 1000
const defaultPollIntervalMs = 250
const lockFileName = "repo.lock"
const fetchStateFileName = "fetch-state.json"

const isErrorCode = (cause: unknown, code: string) =>
	typeof cause === "object" &&
	cause !== null &&
	"code" in cause &&
	cause.code === code

const quote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`

const parseOwner = (content: string): RepositoryLockOwner | null => {
	try {
		const value = JSON.parse(content) as Partial<RepositoryLockOwner>
		if (
			typeof value.pid === "number" &&
			typeof value.token === "string" &&
			typeof value.hostname === "string" &&
			typeof value.acquiredAt === "string"
		) {
			return {
				pid: value.pid,
				token: value.token,
				hostname: value.hostname,
				acquiredAt: value.acquiredAt,
				command: typeof value.command === "string" ? value.command : "",
			}
		}
	} catch {}
	return null
}

const readOwner = async (
	path: string,
): Promise<{ owner: RepositoryLockOwner | null; mtimeMs: number } | null> => {
	try {
		const [content, stats] = await Promise.all([
			readFile(path, "utf8"),
			stat(path),
		])
		return { owner: parseOwner(content), mtimeMs: stats.mtimeMs }
	} catch (cause) {
		if (isErrorCode(cause, "ENOENT")) return null
		throw cause
	}
}

const processIsAlive = (pid: number) => {
	try {
		process.kill(pid, 0)
		return true
	} catch (cause) {
		return !isErrorCode(cause, "ESRCH")
	}
}

const formatDuration = (ms: number) =>
	ms >= 60_000 && ms % 60_000 === 0
		? `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}`
		: `${Math.round(ms / 100) / 10} seconds`

/** Explains why a lock may be reclaimed, or returns null while it is live. */
const staleLockReason = (
	observed: { owner: RepositoryLockOwner | null; mtimeMs: number },
	staleAfterMs: number,
	now: number = Date.now(),
	isAlive: (pid: number) => boolean = processIsAlive,
): string | null => {
	const { owner } = observed
	const acquiredAt = owner ? Date.parse(owner.acquiredAt) : Number.NaN
	const age =
		now - (Number.isFinite(acquiredAt) ? acquiredAt : observed.mtimeMs)
	if (owner && owner.hostname === hostname() && !isAlive(owner.pid))
		return `its owner process ${owner.pid} is no longer running`
	if (age >= staleAfterMs)
		return `it is older than ${formatDuration(staleAfterMs)}`
	return null
}

const describeOwner = (owner: RepositoryLockOwner | null) =>
	owner
		? `pid ${owner.pid}${owner.hostname === hostname() ? "" : ` on ${owner.hostname}`}${owner.command ? `, ${owner.command}` : ""}, since ${owner.acquiredAt}`
		: "an unidentified owner"

type AcquireAttempt =
	| { readonly acquired: true }
	| {
			readonly acquired: false
			readonly owner: RepositoryLockOwner | null
			readonly reclaimed?: string
	  }

const tryAcquire = async (
	lockPath: string,
	owner: RepositoryLockOwner,
	staleAfterMs: number,
): Promise<AcquireAttempt> => {
	const staging = `${lockPath}.${owner.token}.tmp`
	await writeFile(staging, `${JSON.stringify(owner)}\n`, { mode: 0o644 })
	try {
		// link() publishes a fully written owner record atomically and fails if a
		// lock already exists, so readers never observe a partial file.
		await link(staging, lockPath)
		return { acquired: true }
	} catch (cause) {
		if (!isErrorCode(cause, "EEXIST")) throw cause
	} finally {
		await rm(staging, { force: true })
	}
	const observed = await readOwner(lockPath)
	if (!observed) return { acquired: false, owner: null }
	const reason = staleLockReason(observed, staleAfterMs)
	if (!reason) return { acquired: false, owner: observed.owner }
	// Move the stale lock aside, then confirm it is the one judged stale. If a
	// competitor replaced it in the meantime, put the competitor's lock back.
	const aside = `${lockPath}.${owner.token}.stale`
	try {
		await rename(lockPath, aside)
	} catch (renameCause) {
		if (isErrorCode(renameCause, "ENOENT"))
			return { acquired: false, owner: observed.owner }
		throw renameCause
	}
	const moved = await readOwner(aside)
	if (
		observed.owner &&
		moved?.owner &&
		moved.owner.token !== observed.owner.token
	) {
		await link(aside, lockPath).catch(() => undefined)
		await rm(aside, { force: true })
		return { acquired: false, owner: moved.owner }
	}
	await rm(aside, { force: true })
	return {
		acquired: false,
		owner: observed.owner,
		reclaimed: `Reclaimed a stale repository lock (${describeOwner(observed.owner)}) because ${reason}`,
	}
}

const releaseLock = async (lockPath: string, token: string) => {
	const observed = await readOwner(lockPath).catch(() => null)
	if (observed?.owner?.token === token)
		await rm(lockPath, { force: true }).catch(() => undefined)
}

/** Resolves the directory that holds Agency's per-repository coordination files. */
export const repositoryStateDirectory = (repositoryPath: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystemService
		const result = yield* fs
			.runCommand(
				["git", "-C", repositoryPath, "rev-parse", "--git-common-dir"],
				{
					captureOutput: true,
				},
			)
			.pipe(Effect.orElseSucceed(() => null))
		const commonDir =
			result && result.exitCode === 0 && result.stdout.trim()
				? result.stdout.trim()
				: null
		const base = commonDir
			? isAbsolute(commonDir)
				? commonDir
				: resolve(repositoryPath, commonDir)
			: repositoryPath
		return join(base, "agency")
	})

const acquireRepositoryLock = (
	target: RepositoryLockTarget,
	directory: string,
	options: RepositoryLockOptions,
) =>
	Effect.gen(function* () {
		const lockPath = join(directory, lockFileName)
		const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
		const staleAfterMs = options.staleAfterMs ?? defaultStaleAfterMs
		const pollIntervalMs = options.pollIntervalMs ?? defaultPollIntervalMs
		const owner: RepositoryLockOwner = {
			pid: process.pid,
			token: randomUUID(),
			hostname: hostname(),
			acquiredAt: new Date().toISOString(),
			command: ["agency", ...process.argv.slice(2)].join(" ").slice(0, 200),
		}
		const startedAt = Date.now()
		let reportedOwner: string | undefined
		let waited = false
		while (true) {
			const attempt = yield* Effect.tryPromise({
				try: async () => {
					await mkdir(directory, { recursive: true })
					return tryAcquire(
						lockPath,
						{ ...owner, acquiredAt: new Date().toISOString() },
						staleAfterMs,
					)
				},
				catch: (cause) =>
					new RepositoryLockError({
						message: `Failed to acquire the repository lock for '${target.alias}' at ${lockPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
						alias: target.alias,
						lockPath,
						cause,
					}),
			})
			if (attempt.acquired) {
				if (waited)
					options.onAcquired?.(
						`Acquired the repository lock for '${target.alias}'`,
					)
				return { lockPath, token: owner.token }
			}
			if (attempt.reclaimed) {
				options.onWait?.(`${attempt.reclaimed} for '${target.alias}'`)
				continue
			}
			const ownerKey = attempt.owner?.token ?? "unknown"
			if (ownerKey !== reportedOwner) {
				reportedOwner = ownerKey
				waited = true
				options.onWait?.(
					`Waiting for another Agency operation on '${target.alias}' (${describeOwner(attempt.owner)})...`,
				)
			}
			if (Date.now() - startedAt >= timeoutMs) {
				const remediation = `If no Agency operation is running for '${target.alias}', remove the lock with: rm ${quote(lockPath)}`
				return yield* new RepositoryLockError({
					message: `Timed out after ${formatDuration(timeoutMs)} waiting for the repository lock on '${target.alias}' held by ${describeOwner(attempt.owner)}`,
					alias: target.alias,
					lockPath,
					owner: attempt.owner,
					remediation,
				})
			}
			yield* Effect.sleep(
				pollIntervalMs + Math.floor(Math.random() * pollIntervalMs),
			)
		}
	})

const releaseRepositoryLock = (held: {
	readonly lockPath: string
	readonly token: string
}) => Effect.promise(() => releaseLock(held.lockPath, held.token))

/**
 * Serializes operations that mutate shared repository state, such as fetches
 * and worktree registration, across Agency processes. Unlike worktree locks it
 * waits for the current holder, and it reclaims locks left by dead processes.
 * Locks are acquired in sorted alias order so multi-repository holders cannot
 * deadlock. The lock is not reentrant: never nest holders for one repository.
 */
export const withRepositoryLocks = <A, E, R>(
	targets: readonly RepositoryLockTarget[],
	effect: Effect.Effect<A, E, R>,
	options: RepositoryLockOptions = {},
): Effect.Effect<A, E | RepositoryLockError, R | FileSystemService> =>
	Effect.gen(function* () {
		const unique = new Map<string, RepositoryLockTarget>()
		for (const target of [...targets].sort((left, right) =>
			left.alias.localeCompare(right.alias),
		)) {
			const directory = yield* repositoryStateDirectory(target.repositoryPath)
			if (![...unique.keys()].includes(directory)) unique.set(directory, target)
		}
		let current: Effect.Effect<A, E | RepositoryLockError, R> = effect
		for (const [directory, target] of [...unique.entries()].reverse()) {
			const inner = current
			current = Effect.acquireUseRelease(
				acquireRepositoryLock(target, directory, options),
				() => inner,
				releaseRepositoryLock,
			)
		}
		return yield* current
	})

interface FetchStateEntry {
	readonly fetchedAt: number
	readonly commit: string
}

const fetchStateKey = (remote: string, ref: string) => `${remote} ${ref}`

const readFetchState = async (
	directory: string,
): Promise<Record<string, FetchStateEntry>> => {
	try {
		const parsed = JSON.parse(
			await readFile(join(directory, fetchStateFileName), "utf8"),
		) as { refs?: Record<string, FetchStateEntry> }
		return parsed.refs && typeof parsed.refs === "object" ? parsed.refs : {}
	} catch {
		return {}
	}
}

/**
 * Returns the commit recorded by a successful fetch of the same remote ref
 * within `maxAgeMs`. Callers must hold the repository lock.
 */
export const recentFetch = (
	directory: string,
	remote: string,
	ref: string,
	maxAgeMs: number,
	now: number = Date.now(),
) =>
	Effect.promise(async () => {
		const entry = (await readFetchState(directory))[fetchStateKey(remote, ref)]
		if (
			!entry ||
			typeof entry.fetchedAt !== "number" ||
			typeof entry.commit !== "string" ||
			!/^[0-9a-f]{40,64}$/i.test(entry.commit)
		)
			return null
		const age = now - entry.fetchedAt
		return age >= 0 && age < maxAgeMs ? { ...entry, ageMs: age } : null
	})

/** Records a successful fetch. Callers must hold the repository lock. */
export const recordFetch = (
	directory: string,
	remote: string,
	ref: string,
	commit: string,
	now: number = Date.now(),
) =>
	Effect.promise(async () => {
		try {
			const refs = await readFetchState(directory)
			for (const [key, entry] of Object.entries(refs)) {
				if (now - entry.fetchedAt > 24 * 60 * 60 * 1000) delete refs[key]
			}
			refs[fetchStateKey(remote, ref)] = { fetchedAt: now, commit }
			await mkdir(directory, { recursive: true })
			const path = join(directory, fetchStateFileName)
			const staging = `${path}.${process.pid}.${randomUUID()}.tmp`
			await writeFile(staging, `${JSON.stringify({ version: 1, refs })}\n`)
			await rename(staging, path)
		} catch {
			// The fetch state is an optimization; losing it only costs a fetch.
		}
	})
