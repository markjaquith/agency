import { Schema, Data, Effect, Result, Context, Layer } from "effect"
import { open, rename, rm } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import {
	describeForeignBranches,
	inspectBaseRelationship,
	shortRef,
} from "./base-relationship"
import { EpicService, type EpicRecord } from "./EpicService"
import { FileSystemService } from "./FileSystemService"
import { PhaseService, type PhaseRecord } from "./PhaseService"
import { TaskService } from "./TaskService"
import { gitStatusDirty } from "./VersionControlService"
import { WorkbaseService } from "./WorkbaseService"
import {
	EntityId,
	EpicFrontmatter,
	PhaseFrontmatter,
	TaskFrontmatter,
	type Dependency,
	type EpicFrontmatter as EpicData,
	type PhaseFrontmatter as PhaseData,
	type RepositoryReference,
	type TaskFrontmatter as TaskData,
} from "../workbase/schemas"
import {
	formatMarkdownDocument,
	parseFrontmatter,
} from "../workbase/frontmatter"
import { validateDependencies } from "../workbase/dependency-graph"
import { assertBranchPolicy } from "../workbase/branch-name-command"
import {
	documentRevision,
	RevisionConflictError,
} from "../workbase/document-revision"

class GraphMutationError extends Data.TaggedError("GraphMutationError")<{
	readonly message: string
	readonly cause?: unknown
}> {}

interface MutationResult {
	readonly operation: string
	readonly changed: boolean
	readonly entity: {
		readonly kind: "epic" | "task" | "phase"
		readonly id: string
	}
	readonly previousId?: string
	readonly changedPaths: readonly string[]
	readonly validation: {
		readonly valid: true
		readonly scope: readonly string[]
		readonly checks: readonly string[]
	}
	readonly branchRename?: BranchRenameOutcome
}

interface BranchRenamePlan {
	readonly checkout: string
	readonly from: string
	readonly to: string
	/** `record` when the checkout is already on the new branch. */
	readonly mode: "rename" | "record"
}

interface BranchRenameOutcome {
	readonly from: string
	readonly to: string
	readonly mode: "renamed" | "recorded"
	readonly checkout: string
	readonly upstream: {
		readonly remote: string | null
		readonly from: string
		readonly to: string
	} | null
}

interface WritePlan {
	readonly root: string
	readonly preconditions: readonly {
		readonly path: string
		readonly revision: string
	}[]
	readonly writes: readonly {
		readonly path: string
		readonly content: string
	}[]
	readonly move?: { readonly from: string; readonly to: string }
}

export interface EpicUpdates {
	readonly description?: string | null
	readonly ticketUrl?: string
	readonly repos?: readonly RepositoryReference[]
}

export interface TaskUpdates {
	readonly description?: string | null
	readonly ticketUrl?: string | null
	readonly repo?: string
	readonly repos?: readonly RepositoryReference[] | null
	readonly branch?: string
	readonly base?: string
	readonly pr?: string | null
}

export interface PhaseUpdates {
	readonly description?: string | null
	readonly repo?: string
	readonly repos?: readonly RepositoryReference[] | null
	readonly branch?: string
	readonly base?: string
	readonly pr?: string | null
}

const decode = <S extends Schema.Decoder<unknown>>(
	schema: S,
	input: unknown,
	label: string,
) => {
	const result = Schema.decodeUnknownResult(schema, {
		errors: "all",
		onExcessProperty: "error",
	})(input)
	return Result.isFailure(result)
		? Effect.fail(
				new GraphMutationError({
					message: `Invalid ${label}: ${result.failure.message}`,
				}),
			)
		: Effect.succeed(result.success)
}

const decodeId = (id: string, label: string) => {
	const decoded = Schema.decodeUnknownResult(EntityId)(id)
	return Result.isFailure(decoded)
		? Effect.fail(
				new GraphMutationError({ message: `Invalid ${label} ID '${id}'` }),
			)
		: Effect.succeed(decoded.success)
}

const exists = async (path: string) => {
	try {
		return await Bun.file(path).exists()
	} catch {
		return false
	}
}

const applyWritePlan = ({ root, preconditions, writes, move }: WritePlan) =>
	Effect.tryPromise({
		try: async () => {
			const lockPath = join(root, ".agency-graph-mutation.lock")
			let lock: Awaited<ReturnType<typeof open>> | undefined
			try {
				lock = await open(lockPath, "wx")
			} catch (cause) {
				throw new GraphMutationError({
					message:
						"Another graph mutation is in progress; wait for it to finish and retry",
					cause,
				})
			}

			const token = `${process.pid}-${Date.now()}`
			const staged = writes.map((write) => ({
				...write,
				stage: `${write.path}.${token}.stage`,
				backup: `${write.path}.${token}.backup`,
			}))
			const installed: typeof staged = []
			let moved = false
			let rollbackFailed = false
			try {
				for (const precondition of preconditions) {
					const content = await Bun.file(precondition.path).text()
					const currentRevision = documentRevision(content)
					if (currentRevision !== precondition.revision) {
						throw new RevisionConflictError({
							path: relative(root, precondition.path),
							expectedRevision: precondition.revision,
							currentRevision,
							message: `Revision conflict for ${relative(root, precondition.path)}`,
						})
					}
				}
				for (const write of staged) await Bun.write(write.stage, write.content)
				if (move) {
					await rename(move.from, move.to)
					moved = true
				}
				for (const write of staged) {
					await rename(write.path, write.backup)
					try {
						await rename(write.stage, write.path)
						installed.push(write)
					} catch (cause) {
						await rename(write.backup, write.path)
						throw cause
					}
				}
				await Promise.allSettled(
					installed.map((write) => rm(write.backup, { force: true })),
				)
			} catch (cause) {
				let rollbackCause: unknown
				for (const write of [...installed].reverse()) {
					try {
						await rm(write.path, { force: true })
						if (await exists(write.backup))
							await rename(write.backup, write.path)
					} catch (error) {
						rollbackCause ??= error
					}
				}
				if (moved && move) {
					try {
						await rename(move.to, move.from)
					} catch (error) {
						rollbackCause ??= error
					}
				}
				if (rollbackCause) {
					rollbackFailed = true
					throw new GraphMutationError({
						message: `Graph mutation rollback failed; recovery files with suffix '.${token}.backup' were preserved`,
						cause: new AggregateError([cause, rollbackCause]),
					})
				}
				throw cause
			} finally {
				await Promise.allSettled(
					staged.flatMap((write) => [
						rm(write.stage, { force: true }),
						...(rollbackFailed ? [] : [rm(write.backup, { force: true })]),
					]),
				)
				await lock.close().catch(() => undefined)
				await rm(lockPath, { force: true }).catch(() => undefined)
			}
		},
		catch: (cause) =>
			cause instanceof GraphMutationError ||
			cause instanceof RevisionConflictError
				? cause
				: new GraphMutationError({
						message:
							"Graph mutation failed; all staged changes were rolled back",
						cause,
					}),
	})

const contentWith = (
	record: { readonly content: string; readonly path: string },
	data: EpicData | TaskData | PhaseData,
) =>
	parseFrontmatter(record.content, record.path).pipe(
		Effect.map((parsed) => formatMarkdownDocument(data, parsed.body)),
	)

type RevisionedRecord = {
	readonly path: string
	readonly revision: string
}

const precondition = (
	record: RevisionedRecord,
	ifRevision?: string,
): { readonly path: string; readonly revision: string } => ({
	path: record.path,
	revision: ifRevision ?? record.revision,
})

const result = (
	root: string,
	operation: string,
	kind: MutationResult["entity"]["kind"],
	id: string,
	paths: readonly string[],
	previousId?: string,
): MutationResult => {
	const scope = paths.map((path) => relative(root, path))
	return {
		operation,
		changed: paths.length > 0 || previousId !== undefined,
		entity: { kind, id },
		...(previousId ? { previousId } : {}),
		changedPaths: scope,
		validation: {
			valid: true,
			scope,
			checks: ["schema", "references", "dependencies"],
		},
	}
}

const checkoutGit = (fs: FileSystemService["Service"], checkout: string) => {
	return (args: readonly string[]) =>
		fs
			.runCommand(["git", ...args], {
				cwd: checkout,
				captureOutput: true,
				timeoutMs: 10_000,
			})
			.pipe(
				Effect.mapError(
					(cause) =>
						new GraphMutationError({
							message: `Failed to run git ${args[0]} in checkout ${checkout}`,
							cause,
						}),
				),
			)
}

const gitOperationInProgress = (
	fs: FileSystemService["Service"],
	git: ReturnType<typeof checkoutGit>,
) =>
	Effect.gen(function* () {
		const gitDir = yield* git([
			"rev-parse",
			"--path-format=absolute",
			"--git-dir",
		])
		const gitDirPath = gitDir.stdout.trim()
		if (!gitDirPath) return false
		for (const marker of [
			"rebase-merge",
			"rebase-apply",
			"MERGE_HEAD",
			"CHERRY_PICK_HEAD",
		]) {
			if (yield* fs.exists(join(gitDirPath, marker))) return true
		}
		return false
	})

const planBranchRename = (
	label: string,
	checkout: string,
	current: { readonly branch: string; readonly pr?: unknown },
	updates: { readonly branch?: string; readonly pr?: string | null },
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystemService
		const to = updates.branch!
		const from = current.branch
		const refuse = (reason: string) =>
			new GraphMutationError({
				message: `${label} has materialized code; cannot change branch to '${to}': ${reason}`,
			})
		if (current.pr && updates.pr !== null)
			return yield* refuse(
				`a pull request is recorded for branch '${from}' and its head stays on that remote branch; pass --clear-pr with --branch to rename anyway`,
			)
		if (!(yield* fs.isDirectory(checkout)))
			return yield* refuse(`checkout ${checkout} is missing`)
		const git = checkoutGit(fs, checkout)
		const valid = yield* git(["check-ref-format", "--branch", to])
		if (valid.exitCode !== 0)
			return yield* refuse("it is not a valid Git branch name")
		if (yield* gitOperationInProgress(fs, git))
			return yield* refuse("a Git operation is in progress in the checkout")
		const head = yield* git(["symbolic-ref", "--quiet", "HEAD"])
		const headRef = head.exitCode === 0 ? head.stdout.trim() : null
		if (headRef === `refs/heads/${to}`)
			return { checkout, from, to, mode: "record" } as BranchRenamePlan
		if (headRef !== `refs/heads/${from}`)
			return yield* refuse(
				`checkout is not on declared branch '${from}' or on '${to}'`,
			)
		// List refs exactly: on case-insensitive filesystems a lookup of a
		// case-variant name can resolve the old branch's loose ref.
		if (from.toLowerCase() !== to.toLowerCase()) {
			const refs = yield* git([
				"for-each-ref",
				"--format=%(refname)",
				"refs/heads/",
			])
			if (refs.stdout.split("\n").includes(`refs/heads/${to}`))
				return yield* refuse(`branch '${to}' already exists`)
		}
		return { checkout, from, to, mode: "rename" } as BranchRenamePlan
	})

const moveBranch = (
	git: ReturnType<typeof checkoutGit>,
	from: string,
	to: string,
) =>
	Effect.gen(function* () {
		const run = (args: readonly string[]) =>
			git(args).pipe(
				Effect.flatMap((result) =>
					result.exitCode === 0
						? Effect.succeed(result)
						: Effect.fail(
								new GraphMutationError({
									message: `git ${args.join(" ")} failed: ${result.stderr.trim()}`,
								}),
							),
				),
			)
		if (from.toLowerCase() !== to.toLowerCase()) {
			yield* run(["branch", "-m", from, to])
			return
		}
		// Case-only renames fail on case-insensitive filesystems because the
		// loose ref of the old name satisfies the existence check for the new one.
		const temporary = `${from}-agency-rename-${crypto.randomUUID().slice(0, 8)}`
		yield* run(["branch", "-m", from, temporary])
		yield* run(["branch", "-m", temporary, to]).pipe(
			Effect.tapError(() =>
				run(["branch", "-m", temporary, from]).pipe(Effect.ignore),
			),
		)
	})

const upstreamMerge = (git: ReturnType<typeof checkoutGit>, branch: string) =>
	git(["config", "--get", `branch.${branch}.merge`]).pipe(
		Effect.map((result) =>
			result.exitCode === 0 ? result.stdout.trim() || null : null,
		),
	)

const applyBranchRename = (plan: BranchRenamePlan) =>
	Effect.gen(function* () {
		const base = {
			from: plan.from,
			to: plan.to,
			checkout: plan.checkout,
			upstream: null,
		}
		if (plan.mode === "record")
			return { ...base, mode: "recorded" } as BranchRenameOutcome
		const git = checkoutGit(yield* FileSystemService, plan.checkout)
		yield* moveBranch(git, plan.from, plan.to)
		const merge = yield* upstreamMerge(git, plan.to)
		if (merge !== `refs/heads/${plan.from}`)
			return { ...base, mode: "renamed" } as BranchRenameOutcome
		const remote = yield* git(["config", "--get", `branch.${plan.to}.remote`])
		yield* git(["config", `branch.${plan.to}.merge`, `refs/heads/${plan.to}`])
		return {
			...base,
			mode: "renamed",
			upstream: {
				remote: remote.exitCode === 0 ? remote.stdout.trim() || null : null,
				from: merge,
				to: `refs/heads/${plan.to}`,
			},
		} as BranchRenameOutcome
	})

const revertBranchRename = (outcome: BranchRenameOutcome) =>
	Effect.gen(function* () {
		if (outcome.mode !== "renamed") return
		const git = checkoutGit(yield* FileSystemService, outcome.checkout)
		if (outcome.upstream)
			yield* git([
				"config",
				`branch.${outcome.to}.merge`,
				outcome.upstream.from,
			])
		yield* moveBranch(git, outcome.to, outcome.from)
	}).pipe(Effect.ignore)

/** Write a document after renaming its branch, reverting the rename on failure. */
const writeWithBranchRename = (
	plan: BranchRenamePlan | undefined,
	write: Effect.Effect<void, GraphMutationError | RevisionConflictError>,
) =>
	Effect.gen(function* () {
		if (!plan) {
			yield* write
			return undefined
		}
		const outcome = yield* applyBranchRename(plan)
		yield* write.pipe(Effect.tapError(() => revertBranchRename(outcome)))
		return outcome
	})

const materializedTopologyChange = (
	label: string,
	documentPath: string,
	current: {
		readonly repo: string
		readonly repos?: readonly RepositoryReference[]
		readonly branch: string
		readonly base: string
		readonly pr?: unknown
	},
	updates: {
		readonly repo?: string
		readonly repos?: readonly RepositoryReference[] | null
		readonly branch?: string
		readonly base?: string
		readonly pr?: string | null
	},
	root: string,
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystemService
		const codePath = join(dirname(documentPath), "code")
		if (!(yield* fs.isDirectory(codePath))) return undefined
		const otherTopologyChange =
			(updates.repo !== undefined && updates.repo !== current.repo) ||
			(updates.repos !== undefined &&
				JSON.stringify(updates.repos ?? []) !==
					JSON.stringify(current.repos ?? []))
		if (otherTopologyChange) {
			return yield* new GraphMutationError({
				message: `${label} has materialized code; remove its worktree with Agency before changing execution metadata`,
			})
		}
		const checkout = join(codePath, current.repo)
		const branchChange =
			updates.branch !== undefined && updates.branch !== current.branch
		const baseChange =
			updates.base !== undefined && updates.base !== current.base
		if (branchChange && baseChange)
			return yield* new GraphMutationError({
				message: `${label} has materialized code; change its branch and base in separate updates`,
			})
		if (branchChange)
			return yield* planBranchRename(label, checkout, current, updates)
		if (!baseChange) return undefined
		const base = updates.base!
		const refuse = (reason: string) =>
			new GraphMutationError({
				message: `${label} has materialized code; cannot change base to '${base}': ${reason}`,
			})
		const git = checkoutGit(fs, checkout)
		if (!(yield* fs.isDirectory(checkout)))
			return yield* refuse(`checkout ${checkout} is missing`)
		const head = yield* git(["symbolic-ref", "--quiet", "HEAD"])
		if (
			head.exitCode !== 0 ||
			head.stdout.trim() !== `refs/heads/${current.branch}`
		)
			return yield* refuse(
				`checkout is not on declared branch '${current.branch}'`,
			)
		if (yield* gitOperationInProgress(fs, git))
			return yield* refuse("a Git operation is in progress in the checkout")
		const dirty = yield* gitStatusDirty((args) =>
			git(args).pipe(
				Effect.map((status) => (status.exitCode === 0 ? status.stdout : null)),
			),
		)
		if (dirty !== false)
			return yield* refuse("checkout has uncommitted changes")
		const { config } = yield* (yield* WorkbaseService).loadConfig(root)
		const remote = config.delivery?.remote ?? "origin"
		let baseRef: string | null = null
		for (const candidate of [
			`refs/remotes/${remote}/${base}`,
			`refs/heads/${base}`,
		]) {
			const resolved = yield* git([
				"rev-parse",
				"--verify",
				"--quiet",
				`${candidate}^{commit}`,
			])
			if (resolved.exitCode === 0 && resolved.stdout.trim()) {
				baseRef = candidate
				break
			}
		}
		if (!baseRef)
			return yield* refuse(
				`neither '${remote}/${base}' nor local branch '${base}' resolves to a commit; fetch it first`,
			)
		// Being behind the new base is fine; the branch must be built on it, so
		// leaving a previous base requires dropping that base's commits first.
		const relationship = yield* inspectBaseRelationship(fs, checkout, {
			head: "HEAD",
			baseRevision: baseRef,
			candidates: [`refs/remotes/${remote}/`, `refs/heads/${current.base}`],
			ignore: [
				`refs/remotes/${remote}/${base}`,
				`refs/remotes/${remote}/${current.branch}`,
			],
		}).pipe(
			Effect.mapError((cause) =>
				refuse(
					`failed to inspect its relationship to the base: ${cause.message}`,
				),
			),
		)
		if (relationship.kind === "unrelated")
			return yield* refuse(
				`HEAD shares no history with '${shortRef(baseRef)}'; rebase the branch onto it first`,
			)
		if (relationship.kind === "foreign")
			return yield* refuse(
				`HEAD contains ${describeForeignBranches(relationship.foreign)}, which '${shortRef(baseRef)}' does not contain; rebase the branch onto it first (agency rebase --onto ${base})`,
			)
		return undefined
	})

const baseHistoryHeading = "## Base History"

const appendBaseHistory = (body: string, entry: string) => {
	const lines = body.trimEnd().split("\n")
	const heading = lines.findIndex((line) => line.trim() === baseHistoryHeading)
	if (heading === -1)
		return `${body.trimEnd()}\n\n${baseHistoryHeading}\n\n- ${entry}\n`
	let end = lines.length
	for (let index = heading + 1; index < lines.length; index++) {
		if (/^#{1,2} /.test(lines[index]!)) {
			end = index
			break
		}
	}
	while (end > heading + 1 && !lines[end - 1]!.trim()) end--
	const insert = end === heading + 1 ? ["", `- ${entry}`] : [`- ${entry}`]
	lines.splice(end, 0, ...insert)
	return `${lines.join("\n")}\n`
}

const assertDependencies = (nodes: readonly Dependency[], label: string) => {
	const issue = validateDependencies(nodes, label)
	return issue
		? Effect.fail(new GraphMutationError({ message: issue }))
		: Effect.void
}

export class GraphMutationService extends Context.Service<GraphMutationService>()(
	"GraphMutationService",
	{
		make: Effect.sync(() => ({
			updateEpic: (
				id: string,
				updates: EpicUpdates,
				startPath: string = process.cwd(),
				ifRevision?: string,
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const epics = yield* EpicService
					const fs = yield* FileSystemService
					const root = yield* workbase.discover(startPath)
					const record = yield* epics.show(id, root)
					const data: EpicData = yield* decode(
						EpicFrontmatter,
						{
							...record.data,
							...(updates.description === null
								? { description: undefined }
								: updates.description !== undefined
									? { description: updates.description }
									: {}),
							...(updates.ticketUrl !== undefined
								? { ticketUrl: updates.ticketUrl }
								: {}),
							...(updates.repos !== undefined ? { repos: updates.repos } : {}),
						},
						"epic metadata",
					)
					for (const reference of data.repos) {
						if (!(yield* workbase.hasRepositoryAlias(reference.repo, root))) {
							return yield* new GraphMutationError({
								message: `Unknown repository alias '${reference.repo}'`,
							})
						}
					}
					if (
						new Set(data.repos.map((item) => item.repo)).size !==
						data.repos.length
					) {
						return yield* new GraphMutationError({
							message: "Repository references must be unique",
						})
					}
					const content = yield* contentWith(record, data)
					if (content === record.content) {
						if (ifRevision)
							yield* applyWritePlan({
								root,
								preconditions: [precondition(record, ifRevision)],
								writes: [],
							})
						return result(root, "epic.update", "epic", id, [])
					}
					yield* applyWritePlan({
						root,
						preconditions: [precondition(record, ifRevision)],
						writes: [{ path: record.path, content }],
					})
					return result(root, "epic.update", "epic", id, [record.path])
				}),

			updateTask: (
				id: string,
				updates: TaskUpdates,
				startPath: string = process.cwd(),
				ifRevision?: string,
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const tasks = yield* TaskService
					const root = yield* workbase.discover(startPath)
					const record = yield* tasks.show(id, root)
					const executionChange = [
						"repo",
						"repos",
						"branch",
						"base",
						"pr",
					].some((key) => updates[key as keyof TaskUpdates] !== undefined)
					const checkoutTopologyChange = [
						"repo",
						"repos",
						"branch",
						"base",
					].some((key) => updates[key as keyof TaskUpdates] !== undefined)
					if ("review" in record.data && executionChange) {
						return yield* new GraphMutationError({
							message: `Review task '${id}' does not have writable execution metadata`,
						})
					}
					if ("phases" in record.data && executionChange) {
						return yield* new GraphMutationError({
							message: `Task '${id}' has multiple phases; update execution metadata on a phase instead`,
						})
					}
					if (
						updates.pr &&
						"completion" in record.data &&
						record.data.completion
					) {
						return yield* new GraphMutationError({
							message:
								"Reopen non-PR completed work before recording a pull request",
						})
					}
					if (
						updates.branch !== undefined &&
						"branch" in record.data &&
						updates.branch !== record.data.branch
					)
						yield* assertBranchPolicy(updates.branch, root)
					const branchRename =
						checkoutTopologyChange && "repo" in record.data
							? yield* materializedTopologyChange(
									`Task '${id}'`,
									record.path,
									record.data,
									updates,
									root,
								)
							: undefined
					const data: TaskData = yield* decode(
						TaskFrontmatter,
						{
							...record.data,
							...(updates.description === null
								? { description: undefined }
								: updates.description !== undefined
									? { description: updates.description }
									: {}),
							...(updates.ticketUrl !== undefined
								? { ticketUrl: updates.ticketUrl }
								: {}),
							...(updates.repo !== undefined ? { repo: updates.repo } : {}),
							...(updates.repos === null
								? { repos: undefined }
								: updates.repos !== undefined
									? { repos: updates.repos }
									: {}),
							...(updates.branch !== undefined
								? { branch: updates.branch }
								: {}),
							...(updates.base !== undefined ? { base: updates.base } : {}),
							...(updates.pr !== undefined ? { pr: updates.pr } : {}),
						},
						"task metadata",
					)
					if ("repo" in data) {
						const aliases = [
							data.repo,
							...(data.repos ?? []).map((item) => item.repo),
						]
						if (new Set(aliases).size !== aliases.length) {
							return yield* new GraphMutationError({
								message:
									"Repository references must be unique and cannot include the writable repository",
							})
						}
						for (const alias of aliases) {
							if (!(yield* workbase.hasRepositoryAlias(alias, root))) {
								return yield* new GraphMutationError({
									message: `Unknown repository alias '${alias}'`,
								})
							}
						}
						for (const other of yield* tasks.list(root)) {
							if (
								other.id !== id &&
								"repo" in other.data &&
								other.data.repo === data.repo &&
								other.data.branch === data.branch
							) {
								return yield* new GraphMutationError({
									message: `Writable branch '${data.branch}' for repository '${data.repo}' is already owned by task '${other.id}'`,
								})
							}
							if (!("phases" in other.data)) continue
							for (const phase of yield* (yield* PhaseService).list(
								other.id,
								root,
							)) {
								if (
									phase.data.repo === data.repo &&
									phase.data.branch === data.branch
								) {
									return yield* new GraphMutationError({
										message: `Writable branch '${data.branch}' for repository '${data.repo}' is already owned by phase '${other.id}/${phase.id}'`,
									})
								}
							}
						}
					}
					const content = yield* contentWith(record, data)
					if (content === record.content) {
						if (ifRevision)
							yield* applyWritePlan({
								root,
								preconditions: [precondition(record, ifRevision)],
								writes: [],
							})
						return result(root, "task.update", "task", id, [])
					}
					const renamed = yield* writeWithBranchRename(
						branchRename,
						applyWritePlan({
							root,
							preconditions: [precondition(record, ifRevision)],
							writes: [{ path: record.path, content }],
						}),
					)
					return {
						...result(root, "task.update", "task", id, [record.path]),
						...(renamed ? { branchRename: renamed } : {}),
					}
				}),

			updatePhase: (
				taskId: string,
				id: string,
				updates: PhaseUpdates,
				startPath: string = process.cwd(),
				ifRevision?: string,
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const phases = yield* PhaseService
					const root = yield* workbase.discover(startPath)
					const record = yield* phases.show(taskId, id, root)
					const executionChange = [
						"repo",
						"repos",
						"branch",
						"base",
						"pr",
					].some((key) => updates[key as keyof PhaseUpdates] !== undefined)
					const checkoutTopologyChange = [
						"repo",
						"repos",
						"branch",
						"base",
					].some((key) => updates[key as keyof PhaseUpdates] !== undefined)
					if (
						updates.branch !== undefined &&
						updates.branch !== record.data.branch
					)
						yield* assertBranchPolicy(updates.branch, root)
					const branchRename = checkoutTopologyChange
						? yield* materializedTopologyChange(
								`Phase '${id}'`,
								record.path,
								record.data,
								updates,
								root,
							)
						: undefined
					if (updates.pr && record.data.completion) {
						return yield* new GraphMutationError({
							message:
								"Reopen non-PR completed work before recording a pull request",
						})
					}
					const data: PhaseData = yield* decode(
						PhaseFrontmatter,
						{
							...record.data,
							...(updates.description === null
								? { description: undefined }
								: updates.description !== undefined
									? { description: updates.description }
									: {}),
							...(updates.repo !== undefined ? { repo: updates.repo } : {}),
							...(updates.repos === null
								? { repos: undefined }
								: updates.repos !== undefined
									? { repos: updates.repos }
									: {}),
							...(updates.branch !== undefined
								? { branch: updates.branch }
								: {}),
							...(updates.base !== undefined ? { base: updates.base } : {}),
							...(updates.pr !== undefined ? { pr: updates.pr } : {}),
						},
						"phase metadata",
					)
					const aliases = [
						data.repo,
						...(data.repos ?? []).map((item) => item.repo),
					]
					if (new Set(aliases).size !== aliases.length) {
						return yield* new GraphMutationError({
							message:
								"Repository references must be unique and cannot include the writable repository",
						})
					}
					for (const alias of aliases) {
						if (!(yield* workbase.hasRepositoryAlias(alias, root))) {
							return yield* new GraphMutationError({
								message: `Unknown repository alias '${alias}'`,
							})
						}
					}
					for (const task of yield* (yield* TaskService).list(root)) {
						if (
							"repo" in task.data &&
							task.data.repo === data.repo &&
							task.data.branch === data.branch
						) {
							return yield* new GraphMutationError({
								message: `Writable branch '${data.branch}' for repository '${data.repo}' is already owned by task '${task.id}'`,
							})
						}
						if (!("phases" in task.data)) continue
						for (const other of yield* phases.list(task.id, root)) {
							if (
								(task.id !== taskId || other.id !== id) &&
								other.data.repo === data.repo &&
								other.data.branch === data.branch
							) {
								return yield* new GraphMutationError({
									message: `Writable branch '${data.branch}' for repository '${data.repo}' is already owned by phase '${task.id}/${other.id}'`,
								})
							}
						}
					}
					const content = yield* contentWith(record, data)
					if (content === record.content) {
						if (ifRevision)
							yield* applyWritePlan({
								root,
								preconditions: [precondition(record, ifRevision)],
								writes: [],
							})
						return result(root, "phase.update", "phase", id, [])
					}
					const renamed = yield* writeWithBranchRename(
						branchRename,
						applyWritePlan({
							root,
							preconditions: [precondition(record, ifRevision)],
							writes: [{ path: record.path, content }],
						}),
					)
					return {
						...result(root, "phase.update", "phase", id, [record.path]),
						...(renamed ? { branchRename: renamed } : {}),
					}
				}),

			recordRebasedBase: (
				target: { readonly taskId: string; readonly phaseId?: string },
				base: string,
				historyEntry: string,
				revision: string,
				startPath: string = process.cwd(),
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const root = yield* workbase.discover(startPath)
					const record = target.phaseId
						? yield* (yield* PhaseService).show(
								target.taskId,
								target.phaseId,
								root,
							)
						: yield* (yield* TaskService).show(target.taskId, root)
					if (!("base" in record.data)) {
						return yield* new GraphMutationError({
							message: `Task '${target.taskId}' does not have writable execution metadata`,
						})
					}
					const data = target.phaseId
						? yield* decode(
								PhaseFrontmatter,
								{ ...record.data, base },
								"phase metadata",
							)
						: yield* decode(
								TaskFrontmatter,
								{ ...record.data, base },
								"task metadata",
							)
					const parsed = yield* parseFrontmatter(record.content, record.path)
					const content = formatMarkdownDocument(
						data,
						appendBaseHistory(parsed.body, historyEntry),
					)
					yield* applyWritePlan({
						root,
						preconditions: [{ path: record.path, revision }],
						writes: [{ path: record.path, content }],
					})
					return result(
						root,
						target.phaseId ? "phase.rebase" : "task.rebase",
						target.phaseId ? "phase" : "task",
						target.phaseId ?? target.taskId,
						[record.path],
					)
				}),

			mutateTaskDependency: (
				operation: "add" | "remove",
				id: string,
				dependencyId: string,
				startPath: string = process.cwd(),
				ifRevision?: string,
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const tasks = yield* TaskService
					const epics = yield* EpicService
					const root = yield* workbase.discover(startPath)
					const task = yield* tasks.show(id, root)
					if (!task.data.epic)
						return yield* new GraphMutationError({
							message: `Task '${id}' has no parent epic; task dependencies are scoped to an epic`,
						})
					const epic = yield* epics.show(task.data.epic, root)
					const declaration = epic.data.tasks.find((item) => item.id === id)
					if (!declaration)
						return yield* new GraphMutationError({
							message: `Epic '${epic.id}' does not list task '${id}'; run agency validate for repair details`,
						})
					if (operation === "add") {
						const dependency = yield* tasks.show(dependencyId, root)
						if (dependency.data.epic !== epic.id) {
							return yield* new GraphMutationError({
								message: `Task dependency '${dependencyId}' does not belong to epic '${epic.id}'`,
							})
						}
					}
					const current = declaration.dependsOn ?? []
					if (operation === "add" && current.includes(dependencyId))
						return yield* new GraphMutationError({
							message: `Task '${id}' already depends on '${dependencyId}'`,
						})
					if (operation === "remove" && !current.includes(dependencyId))
						return yield* new GraphMutationError({
							message: `Task '${id}' does not depend on '${dependencyId}'`,
						})
					const dependencies =
						operation === "add"
							? [...current, dependencyId]
							: current.filter((item) => item !== dependencyId)
					const data = {
						...epic.data,
						tasks: epic.data.tasks.map((item) =>
							item.id === id
								? {
										id: item.id,
										...(dependencies.length ? { dependsOn: dependencies } : {}),
									}
								: item,
						),
					}
					yield* assertDependencies(data.tasks, "Tasks")
					const content = yield* contentWith(epic, data)
					yield* applyWritePlan({
						root,
						preconditions: [precondition(task, ifRevision), precondition(epic)],
						writes: [{ path: epic.path, content }],
					})
					return result(root, `task.dependency.${operation}`, "task", id, [
						epic.path,
					])
				}),

			mutatePhaseDependency: (
				operation: "add" | "remove",
				taskId: string,
				id: string,
				dependencyId: string,
				startPath: string = process.cwd(),
				ifRevision?: string,
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const tasks = yield* TaskService
					const root = yield* workbase.discover(startPath)
					const task = yield* tasks.show(taskId, root)
					const phase = yield* (yield* PhaseService).show(taskId, id, root)
					if (!("phases" in task.data))
						return yield* new GraphMutationError({
							message: `Task '${taskId}' does not have phases`,
						})
					const declaration = task.data.phases.find((item) => item.id === id)
					if (!declaration)
						return yield* new GraphMutationError({
							message: `Phase '${id}' does not exist on task '${taskId}'`,
						})
					if (operation === "add") {
						yield* (yield* PhaseService).show(taskId, dependencyId, root)
					}
					const current = declaration.dependsOn ?? []
					if (operation === "add" && current.includes(dependencyId))
						return yield* new GraphMutationError({
							message: `Phase '${id}' already depends on '${dependencyId}'`,
						})
					if (operation === "remove" && !current.includes(dependencyId))
						return yield* new GraphMutationError({
							message: `Phase '${id}' does not depend on '${dependencyId}'`,
						})
					const dependencies =
						operation === "add"
							? [...current, dependencyId]
							: current.filter((item) => item !== dependencyId)
					const data = {
						...task.data,
						phases: task.data.phases.map((item) =>
							item.id === id
								? {
										id: item.id,
										...(dependencies.length ? { dependsOn: dependencies } : {}),
									}
								: item,
						),
					}
					yield* assertDependencies(data.phases, "Phases")
					const content = yield* contentWith(task, data)
					yield* applyWritePlan({
						root,
						preconditions: [
							precondition(phase, ifRevision),
							precondition(task),
						],
						writes: [{ path: task.path, content }],
					})
					return result(root, `phase.dependency.${operation}`, "phase", id, [
						task.path,
					])
				}),

			renameEpic: (
				id: string,
				newId: string,
				startPath: string = process.cwd(),
				ifRevision?: string,
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const epics = yield* EpicService
					const tasks = yield* TaskService
					const fs = yield* FileSystemService
					const root = yield* workbase.discover(startPath)
					yield* decodeId(newId, "epic")
					const epic = yield* epics.show(id, root)
					const from = dirname(epic.path)
					const to = join(root, "epics", newId)
					if (yield* fs.exists(to))
						return yield* new GraphMutationError({
							message: `Epic '${newId}' already exists`,
						})
					const allTasks = yield* tasks.list(root)
					const declared = new Set(epic.data.tasks.map((item) => item.id))
					for (const declaration of epic.data.tasks) {
						const child = allTasks.find((item) => item.id === declaration.id)
						if (!child || child.data.epic !== id) {
							return yield* new GraphMutationError({
								message: `Cannot rename epic '${id}': task '${declaration.id}' does not have a matching parent backlink; run agency validate for details`,
							})
						}
					}
					const unlisted = allTasks.find(
						(item) => item.data.epic === id && !declared.has(item.id),
					)
					if (unlisted) {
						return yield* new GraphMutationError({
							message: `Cannot rename epic '${id}': task '${unlisted.id}' is not listed by the epic; run agency validate for details`,
						})
					}
					const writes: { path: string; content: string }[] = []
					for (const task of allTasks) {
						if (task.data.epic !== id) continue
						const data = yield* decode(
							TaskFrontmatter,
							{ ...task.data, epic: newId },
							"task metadata",
						)
						writes.push({
							path: task.path,
							content: yield* contentWith(task, data),
						})
					}
					yield* applyWritePlan({
						root,
						preconditions: [
							precondition(epic, ifRevision),
							...allTasks
								.filter((task) => task.data.epic === id)
								.map((task) => precondition(task)),
						],
						writes,
						move: { from, to },
					})
					return result(
						root,
						"epic.rename",
						"epic",
						newId,
						[join(to, "EPIC.md"), ...writes.map((write) => write.path)],
						id,
					)
				}),

			renameTask: (
				id: string,
				newId: string,
				startPath: string = process.cwd(),
				ifRevision?: string,
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const epics = yield* EpicService
					const tasks = yield* TaskService
					const fs = yield* FileSystemService
					const root = yield* workbase.discover(startPath)
					yield* decodeId(newId, "task")
					const task = yield* tasks.show(id, root)
					const from = dirname(task.path)
					const to = join(root, "tasks", newId)
					if (yield* fs.exists(to))
						return yield* new GraphMutationError({
							message: `Task '${newId}' already exists`,
						})
					if (yield* fs.isDirectory(join(from, "code")))
						return yield* new GraphMutationError({
							message: `Task '${id}' has a materialized worktree; remove it with Agency before renaming`,
						})
					const movedPhases: PhaseRecord[] = []
					if ("phases" in task.data) {
						for (const phase of task.data.phases) {
							const record = yield* (yield* PhaseService).show(
								id,
								phase.id,
								root,
							)
							movedPhases.push(record)
							if (yield* fs.isDirectory(join(dirname(record.path), "code")))
								return yield* new GraphMutationError({
									message: `Phase '${phase.id}' has a materialized worktree; remove it with Agency before renaming task '${id}'`,
								})
						}
					}
					if (task.data.epic) {
						const parent = yield* epics.show(task.data.epic, root)
						if (!parent.data.tasks.some((item) => item.id === id)) {
							return yield* new GraphMutationError({
								message: `Cannot rename task '${id}': parent epic '${parent.id}' does not list it; run agency validate for details`,
							})
						}
					}
					const writes: { path: string; content: string }[] = []
					const affectedEpics: EpicRecord[] = []
					for (const epic of yield* epics.list(root)) {
						if (
							!epic.data.tasks.some(
								(item) => item.id === id || item.dependsOn?.includes(id),
							)
						)
							continue
						affectedEpics.push(epic)
						const data = {
							...epic.data,
							tasks: epic.data.tasks.map((item) => ({
								...item,
								id: item.id === id ? newId : item.id,
								...(item.dependsOn
									? {
											dependsOn: item.dependsOn.map((dependency) =>
												dependency === id ? newId : dependency,
											),
										}
									: {}),
							})),
						}
						yield* assertDependencies(data.tasks, "Tasks")
						writes.push({
							path: epic.path,
							content: yield* contentWith(epic, data),
						})
					}
					yield* applyWritePlan({
						root,
						preconditions: [
							precondition(task, ifRevision),
							...movedPhases.map((phase) => precondition(phase)),
							...affectedEpics.map((epic) => precondition(epic)),
						],
						writes,
						move: { from, to },
					})
					return result(
						root,
						"task.rename",
						"task",
						newId,
						[join(to, "TASK.md"), ...writes.map((write) => write.path)],
						id,
					)
				}),

			renamePhase: (
				taskId: string,
				id: string,
				newId: string,
				startPath: string = process.cwd(),
				ifRevision?: string,
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const tasks = yield* TaskService
					const phases = yield* PhaseService
					const fs = yield* FileSystemService
					const root = yield* workbase.discover(startPath)
					yield* decodeId(newId, "phase")
					const task = yield* tasks.show(taskId, root)
					if (!("phases" in task.data))
						return yield* new GraphMutationError({
							message: `Task '${taskId}' does not have phases`,
						})
					if (!task.data.phases.some((item) => item.id === id)) {
						return yield* new GraphMutationError({
							message: `Cannot rename phase '${id}': task '${taskId}' does not list it; run agency validate for details`,
						})
					}
					const phase = yield* phases.show(taskId, id, root)
					const from = dirname(phase.path)
					const to = join(dirname(from), newId)
					if (yield* fs.exists(to))
						return yield* new GraphMutationError({
							message: `Phase '${newId}' already exists on task '${taskId}'`,
						})
					if (yield* fs.isDirectory(join(from, "code")))
						return yield* new GraphMutationError({
							message: `Phase '${id}' has a materialized worktree; remove it with Agency before renaming`,
						})
					const data = {
						...task.data,
						phases: task.data.phases.map((item) => ({
							...item,
							id: item.id === id ? newId : item.id,
							...(item.dependsOn
								? {
										dependsOn: item.dependsOn.map((dependency) =>
											dependency === id ? newId : dependency,
										),
									}
								: {}),
						})),
					}
					yield* assertDependencies(data.phases, "Phases")
					const content = yield* contentWith(task, data)
					yield* applyWritePlan({
						root,
						preconditions: [
							precondition(phase, ifRevision),
							precondition(task),
						],
						writes: [{ path: task.path, content }],
						move: { from, to },
					})
					return result(
						root,
						"phase.rename",
						"phase",
						newId,
						[join(to, "PHASE.md"), task.path],
						id,
					)
				}),

			moveTask: (
				id: string,
				epicId: string | null,
				startPath: string = process.cwd(),
				ifRevision?: string,
			) =>
				Effect.gen(function* () {
					const workbase = yield* WorkbaseService
					const tasks = yield* TaskService
					const epics = yield* EpicService
					const root = yield* workbase.discover(startPath)
					const task = yield* tasks.show(id, root)
					const sourceId = task.data.epic
					if (sourceId === epicId) {
						if (ifRevision)
							yield* applyWritePlan({
								root,
								preconditions: [precondition(task, ifRevision)],
								writes: [],
							})
						return result(root, "task.move", "task", id, [])
					}
					const source = sourceId
						? yield* epics.show(sourceId, root)
						: undefined
					const target = epicId ? yield* epics.show(epicId, root) : undefined
					const declaration = source?.data.tasks.find((item) => item.id === id)
					if (source && !declaration)
						return yield* new GraphMutationError({
							message: `Epic '${source.id}' does not list task '${id}'; run agency validate for repair details`,
						})
					const dependent = source?.data.tasks.find((item) =>
						item.dependsOn?.includes(id),
					)
					if ((declaration?.dependsOn?.length ?? 0) > 0 || dependent) {
						return yield* new GraphMutationError({
							message: `Cannot move task '${id}' while scoped dependencies exist; remove ${dependent ? `dependency from '${dependent.id}'` : `its dependencies (${declaration!.dependsOn!.join(", ")})`} first`,
						})
					}
					if (target?.data.tasks.some((item) => item.id === id))
						return yield* new GraphMutationError({
							message: `Epic '${target.id}' already lists task '${id}'`,
						})
					const writes: { path: string; content: string }[] = []
					if (source) {
						const data = {
							...source.data,
							tasks: source.data.tasks.filter((item) => item.id !== id),
						}
						yield* assertDependencies(data.tasks, "Tasks")
						writes.push({
							path: source.path,
							content: yield* contentWith(source, data),
						})
					}
					if (target) {
						const data = {
							...target.data,
							tasks: [...target.data.tasks, { id }],
						}
						yield* assertDependencies(data.tasks, "Tasks")
						writes.push({
							path: target.path,
							content: yield* contentWith(target, data),
						})
					}
					const taskData = yield* decode(
						TaskFrontmatter,
						epicId
							? { ...task.data, epic: epicId }
							: { ...task.data, epic: undefined },
						"task metadata",
					)
					writes.push({
						path: task.path,
						content: yield* contentWith(task, taskData),
					})
					yield* applyWritePlan({
						root,
						preconditions: [
							precondition(task, ifRevision),
							...(source ? [precondition(source)] : []),
							...(target ? [precondition(target)] : []),
						],
						writes,
					})
					return result(
						root,
						"task.move",
						"task",
						id,
						writes.map((write) => write.path),
					)
				}),
		})),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
