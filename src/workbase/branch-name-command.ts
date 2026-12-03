import { Data, Effect, Result } from "effect"
import { FileSystemService } from "../services/FileSystemService"
import { WorkbaseService } from "../services/WorkbaseService"
import {
	expandBranchNameCommand,
	type BranchNameVariables,
} from "./branch-name-template"
import type { WorkbaseConfig } from "./schemas"

class BranchNameCommandError extends Data.TaggedError(
	"BranchNameCommandError",
)<{
	readonly message: string
	readonly command: readonly string[]
	readonly exitCode?: number
	readonly branch?: string
}> {}

class BranchPolicyError extends Data.TaggedError("BranchPolicyError")<{
	readonly message: string
	readonly branch: string
	readonly policy: "lowercase"
	readonly source: "explicit" | "branchNameCommand"
}> {}

const TIMEOUT_MS = 120_000

const commandEnvironment = (
	variables: BranchNameVariables,
): Record<string, string> =>
	Object.fromEntries(
		Object.entries(variables).map(([name, value]) => [
			`AGENCY_${name.replaceAll(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}`,
			value,
		]),
	)

const checkBranchPolicy = (
	config: WorkbaseConfig,
	branch: string,
	source: BranchPolicyError["source"],
) =>
	config.branchPolicy?.lowercase && branch !== branch.toLowerCase()
		? Effect.fail(
				new BranchPolicyError({
					message:
						source === "explicit"
							? `Branch '${branch}' violates the workbase branchPolicy: branches must be lowercase`
							: `branchNameCommand produced '${branch}', which violates the workbase branchPolicy: branches must be lowercase`,
					branch,
					policy: "lowercase",
					source,
				}),
			)
		: Effect.void

/** Enforce the workbase branch policy on an explicitly chosen branch. */
export const assertBranchPolicy = (branch: string, startPath: string) =>
	Effect.gen(function* () {
		const { config } = yield* (yield* WorkbaseService).loadConfig(startPath)
		yield* checkBranchPolicy(config, branch, "explicit")
	})

interface ResolveBranchNameInput {
	readonly id: string
	readonly taskId: string
	readonly phaseId?: string
	readonly ticketUrl?: string | null
	readonly repo: string
	readonly base: string
	readonly defaultBranch: string
	/** An explicit branch wins over the resolver but still obeys the policy. */
	readonly explicit?: string
	readonly startPath?: string
}

export const resolveBranchName = (input: ResolveBranchNameInput) =>
	Effect.gen(function* () {
		const fs = yield* FileSystemService
		const workbase = yield* WorkbaseService
		const { root, config } = yield* workbase.loadConfig(
			input.startPath ?? process.cwd(),
		)
		if (input.explicit) {
			yield* checkBranchPolicy(config, input.explicit, "explicit")
			return input.explicit
		}
		if (!config.branchNameCommand)
			return config.branchPolicy?.lowercase
				? input.defaultBranch.toLowerCase()
				: input.defaultBranch

		const variables: BranchNameVariables = {
			id: input.id,
			ticket: input.ticketUrl || input.id,
			ticketUrl: input.ticketUrl || "",
			repo: input.repo,
			base: input.base,
			workbaseRoot: root,
			taskId: input.taskId,
			phaseId: input.phaseId ?? "",
		}
		const command = expandBranchNameCommand(config.branchNameCommand, variables)
		const result = yield* fs
			.runCommand(command, {
				cwd: root,
				captureOutput: true,
				env: commandEnvironment(variables),
				timeoutMs: TIMEOUT_MS,
			})
			.pipe(
				Effect.mapError(
					(error) =>
						new BranchNameCommandError({
							message: `branchNameCommand could not run: ${error.cause instanceof Error ? error.cause.message : error.message}`,
							command,
						}),
				),
			)
		if (result.exitCode !== 0) {
			return yield* Effect.fail(
				new BranchNameCommandError({
					message: `branchNameCommand failed with exit code ${result.exitCode}${result.stderr ? `: ${result.stderr}` : ""}`,
					command,
					exitCode: result.exitCode,
				}),
			)
		}
		const branch = result.stdout.trim()
		if (!branch) {
			return yield* Effect.fail(
				new BranchNameCommandError({
					message: "branchNameCommand produced an empty branch name",
					command,
				}),
			)
		}
		const checked = yield* fs.runCommand(
			["git", "check-ref-format", "--branch", branch],
			{ cwd: root, captureOutput: true },
		)
		if (checked.exitCode !== 0) {
			return yield* Effect.fail(
				new BranchNameCommandError({
					message: `branchNameCommand produced invalid Git branch name '${branch}'`,
					command,
					branch,
				}),
			)
		}
		yield* checkBranchPolicy(config, branch, "branchNameCommand")
		return branch
	})

interface TicketChangeInput {
	readonly taskId: string
	readonly repo: string
	readonly base: string
	readonly branch: string
	readonly previousTicketUrl: string | null
	readonly ticketUrl: string | null
	readonly materialized: boolean
	readonly startPath: string
}

interface TicketBranchResolution {
	/** Set when the recorded branch should change with the ticket. */
	readonly branch?: string
	readonly previousBranch: string
	readonly warnings: readonly string[]
}

/**
 * Decide whether a single-phase task's branch follows a ticket change. The
 * branch is re-resolved only when rerunning branchNameCommand with the previous
 * ticket context reproduces the recorded branch, proving the resolver chose it,
 * and the task is not materialized. Otherwise the branch is kept with a warning.
 */
export const resolveTicketChangeBranch = (input: TicketChangeInput) =>
	Effect.gen(function* () {
		const { config } = yield* (yield* WorkbaseService).loadConfig(
			input.startPath,
		)
		const unchanged: TicketBranchResolution = {
			previousBranch: input.branch,
			warnings: [],
		}
		if (!config.branchNameCommand) return unchanged
		const resolve = (ticketUrl: string | null) =>
			resolveBranchName({
				id: input.taskId,
				taskId: input.taskId,
				ticketUrl,
				repo: input.repo,
				base: input.base,
				defaultBranch: `task/${input.taskId}`,
				startPath: input.startPath,
			})
		const previous = yield* Effect.result(resolve(input.previousTicketUrl))
		if (Result.isFailure(previous) || previous.success !== input.branch) {
			return {
				...unchanged,
				warnings: [
					`Branch '${input.branch}' was kept: it is not what branchNameCommand produces for the previous ticket context, so it may have been chosen explicitly. Pass --branch to change it.`,
				],
			}
		}
		const next = yield* resolve(input.ticketUrl)
		if (next === input.branch) return unchanged
		if (input.materialized) {
			return {
				...unchanged,
				warnings: [
					`Branch '${input.branch}' was kept because the task has materialized code; branchNameCommand now resolves '${next}'. Rename it with: agency task update ${input.taskId} --branch ${next}`,
				],
			}
		}
		return { ...unchanged, branch: next }
	})
