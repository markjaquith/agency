import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdir, realpath, rename, rm, symlink } from "node:fs/promises"
import { hostname } from "node:os"
import { dirname, join, resolve } from "node:path"
import { findCommandFailure } from "../utils/command-failure"
import {
	captureErrors,
	cleanupTempDir,
	createTempDir,
	runTestEffect,
} from "../test-utils"
import { TaskService } from "./TaskService"
import { PhaseService } from "./PhaseService"
import { WorktreeService } from "./WorktreeService"

const git = async (args: string[], cwd?: string) => {
	const process = Bun.spawn(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	})
	await process.exited
	if (process.exitCode !== 0)
		throw new Error(await new Response(process.stderr).text())
}

const gitOutput = async (args: string[], cwd?: string) => {
	const process = Bun.spawn(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	})
	const [exitCode, stdout, stderr] = await Promise.all([
		process.exited,
		new Response(process.stdout).text(),
		new Response(process.stderr).text(),
	])
	if (exitCode !== 0) throw new Error(stderr)
	return stdout.trim()
}

describe("WorktreeService", () => {
	let root: string
	let source: string
	let effectRepositoryInitialized: boolean

	const ensureEffectRepository = async () => {
		if (effectRepositoryInitialized) return
		await git(["clone", "--bare", source, join(root, "repos/effect")])
		effectRepositoryInitialized = true
	}

	beforeEach(async () => {
		effectRepositoryInitialized = false
		root = await createTempDir()
		await Bun.write(join(root, "agency.json"), '{"version":2}\n')
		source = join(root, "source")
		await mkdir(source, { recursive: true })
		await git(["init", "--initial-branch=main"], source)
		await git(["config", "user.email", "test@example.com"], source)
		await git(["config", "user.name", "Test"], source)
		await Bun.write(join(source, "README.md"), "example\n")
		await git(["add", "README.md"], source)
		await git(["-c", "commit.gpgsign=false", "commit", "-m", "initial"], source)
		await mkdir(join(root, "repos"), { recursive: true })
		await git(["clone", "--bare", source, join(root, "repos/agency")])
	})

	afterEach(async () => cleanupTempDir(root))

	test("materializes writable and reference worktrees", async () => {
		await ensureEffectRepository()
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "example",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							repos: [{ repo: "effect", ref: "main" }],
							branch: "task/example",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("example", undefined, root),
				),
			),
		)

		expect(
			await Bun.file(join(workspace.writablePath!, "README.md")).text(),
		).toBe("example\n")
		expect(
			await Bun.file(join(workspace.codePath, "effect/README.md")).text(),
		).toBe("example\n")
		const branch = Bun.spawnSync(
			["git", "-C", workspace.writablePath!, "branch", "--show-current"],
			{ stdout: "pipe" },
		)
		expect(new TextDecoder().decode(branch.stdout).trim()).toBe("task/example")
		for (const checkout of [
			workspace.writablePath!,
			join(workspace.codePath, "effect"),
		]) {
			await Bun.write(join(checkout, ".worktree.lock"), "")
			await Bun.write(join(checkout, ".DS_Store"), "metadata")
			await mkdir(join(checkout, "nested"), { recursive: true })
			await Bun.write(join(checkout, "nested/.DS_Store"), "metadata")
			expect(await gitOutput(["status", "--porcelain"], checkout)).toBe("")
		}
	})

	test("reconciles local worktree excludes without overwriting user entries", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "existing-ignore",
							ticketUrl: null,
							repo: "agency",
							branch: "task/existing-ignore",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const first = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("existing-ignore", undefined, root),
				),
			),
		)
		const checkout = first.writablePath!
		const excludePath = resolve(
			checkout,
			await gitOutput(["rev-parse", "--git-path", "info/exclude"], checkout),
		)
		await Bun.write(excludePath, "user-entry")

		await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("existing-ignore", undefined, root),
				),
			),
		)
		await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("existing-ignore", undefined, root),
				),
			),
		)
		const excludes = await Bun.file(excludePath).text()
		expect(excludes).toBe("user-entry\n/.worktree.lock\n.DS_Store\n")
		expect(excludes.match(/^\/\.worktree\.lock$/gm)).toHaveLength(1)
		expect(excludes.match(/^\.DS_Store$/gm)).toHaveLength(1)
	})

	test("does not report legacy checkouts dirty for untracked .DS_Store files", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "ds-store-only",
							ticketUrl: null,
							repo: "agency",
							branch: "task/ds-store-only",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("ds-store-only", undefined, root),
				),
			),
		)
		const checkout = workspace.writablePath!
		const excludePath = resolve(
			checkout,
			await gitOutput(["rev-parse", "--git-path", "info/exclude"], checkout),
		)
		const excludes = await Bun.file(excludePath).text()
		await Bun.write(
			excludePath,
			excludes
				.split("\n")
				.filter((line) => line !== ".DS_Store")
				.join("\n"),
		)
		await Bun.write(join(checkout, ".DS_Store"), "metadata")
		await mkdir(join(checkout, "folder with spaces"), { recursive: true })
		await Bun.write(join(checkout, "folder with spaces/.DS_Store"), "metadata")

		const inspection = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.inspect("ds-store-only", undefined, root),
				),
			),
		)
		expect(inspection.checkouts[0]?.dirty).toBe(false)

		await Bun.write(join(checkout, "meaningful.txt"), "keep")
		const dirtyInspection = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.inspect("ds-store-only", undefined, root),
				),
			),
		)
		expect(dirtyInspection.checkouts[0]?.dirty).toBe(true)
	})

	test("runs repository hooks for new writable and reference checkouts", async () => {
		await ensureEffectRepository()
		const hook = [
			"sh",
			"-c",
			'printf "%s\\n" "$@" > post-checkout-argv; env | grep "^AGENCY_" | sort > post-checkout-env; printf x >> post-checkout-count',
			"post-checkout",
			"{repoAlias}",
			"{repositoryPath}",
			"{checkoutPath}",
			"{checkoutKind}",
			"{requestedRef}",
			"{base}",
			"{vcs}",
			"{workbaseRoot}",
			"{taskId}",
			"{phaseId}",
		]
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				repositories: {
					agency: {
						remote: "https://example.com/agency.git",
						postCheckoutCommand: hook,
					},
					effect: {
						remote: "https://example.com/effect.git",
						postCheckoutCommand: hook,
					},
				},
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "hooked",
							ticketUrl: null,
							repo: "agency",
							repos: [{ repo: "effect", ref: "main" }],
							branch: "task/hooked",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("hooked", undefined, root),
				),
			),
		)
		const writable = workspace.writablePath!
		const reference = join(workspace.codePath, "effect")
		expect(await Bun.file(join(writable, "post-checkout-argv")).text()).toBe(
			[
				"agency",
				join(root, "repos/agency"),
				writable,
				"writable",
				"task/hooked",
				"main",
				"git",
				root,
				"hooked",
				"",
				"",
			].join("\n"),
		)
		expect(
			await Bun.file(join(reference, "post-checkout-argv")).text(),
		).toContain("reference\nmain\nmain\ngit")
		const environment = await Bun.file(
			join(writable, "post-checkout-env"),
		).text()
		expect(environment).toContain(`AGENCY_CHECKOUT_PATH=${writable}\n`)
		expect(environment).toContain("AGENCY_CHECKOUT_KIND=writable\n")
		expect(environment).toContain("AGENCY_PHASE_ID=\n")
		expect(workspace.operations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action: "post-checkout",
					repo: "agency",
					status: "completed",
				}),
				expect.objectContaining({
					action: "post-checkout",
					repo: "effect",
					status: "completed",
				}),
			]),
		)

		const reused = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("hooked", undefined, root),
				),
			),
		)
		expect(
			reused.operations.filter(
				(operation) => operation.action === "post-checkout",
			),
		).toEqual([])
		expect(await Bun.file(join(writable, "post-checkout-count")).text()).toBe(
			"x",
		)
		expect(await Bun.file(join(reference, "post-checkout-count")).text()).toBe(
			"x",
		)
	})

	test("does not fetch the origin for an existing writable worktree", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "existing",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/existing",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("existing", undefined, root),
				),
			),
		)
		await git(
			["remote", "set-url", "origin", join(root, "missing")],
			join(root, "repos/agency"),
		)
		const reused = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("existing", undefined, root),
				),
			),
		)
		expect(reused.checkouts).toEqual([
			expect.objectContaining({ repo: "agency", action: "reused" }),
		])
		expect(reused.operations).toEqual([])
	})

	const createTasks = (ids: readonly string[]) =>
		runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					Effect.forEach(ids, (id) =>
						service.create(
							{
								id,
								ticketUrl: "https://example.com/task",
								repo: "agency",
								branch: `task/${id}`,
								base: "main",
							},
							root,
						),
					),
				),
			),
		)

	test("serializes concurrent prepares that share a repository and reuses the fresh fetch", async () => {
		await createTasks(["alpha", "beta"])
		const lockPath = join(root, "repos/agency/agency/repo.lock")
		// Hold the repository lock briefly, as a concurrent Agency process would.
		await mkdir(dirname(lockPath), { recursive: true })
		await Bun.write(
			lockPath,
			JSON.stringify({
				pid: process.pid,
				token: "other-process",
				hostname: hostname(),
				acquiredAt: new Date().toISOString(),
				command: "agency work",
			}),
		)
		const startedAt = Date.now()
		let workspaces: Effect.Success<
			ReturnType<WorktreeService["Service"]["materialize"]>
		>[] = []
		const messages = await captureErrors(async () => {
			const prepares = Promise.all(
				["alpha", "beta"].map((id) =>
					runTestEffect(
						WorktreeService.pipe(
							Effect.flatMap((service) =>
								service.materialize(id, undefined, root),
							),
						),
					),
				),
			)
			await Bun.sleep(400)
			await rm(lockPath)
			workspaces = await prepares
		})
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(400)
		expect(workspaces.map(({ checkouts }) => checkouts[0]?.action)).toEqual([
			"created",
			"created",
		])
		const fetches = workspaces.map(
			({ operations }) =>
				operations.filter((operation) => operation.action === "fetch").length,
		)
		expect(fetches.sort()).toEqual([0, 1])
		expect(
			messages.some((message) =>
				message.startsWith(
					"Waiting for another Agency operation on 'agency' (pid ",
				),
			),
		).toBe(true)
		expect(await Bun.file(lockPath).exists()).toBe(false)
	})

	test("retries a base fetch that hits a concurrent Git ref lock", async () => {
		await createTasks(["locked"])
		const repository = join(root, "repos/agency")
		await git(
			["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
			repository,
		)
		const refLock = join(repository, "refs/remotes/origin/main.lock")
		await mkdir(dirname(refLock), { recursive: true })
		await Bun.write(refLock, "")
		setTimeout(() => void rm(refLock, { force: true }), 800)
		let workspace!: Effect.Success<
			ReturnType<WorktreeService["Service"]["materialize"]>
		>
		const messages = await captureErrors(async () => {
			workspace = await runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("locked", undefined, root, { verbose: true }),
					),
				),
			)
		})
		expect(messages).toContainEqual(
			expect.stringMatching(
				/^Fetching 'main' for 'agency' hit a Git lock; retrying \(1\) in /,
			),
		)
		expect(workspace.operations).toContainEqual(
			expect.objectContaining({ action: "fetch", status: "completed" }),
		)
		expect(
			await gitOutput(["rev-parse", "refs/remotes/origin/main"], repository),
		).toBe(await gitOutput(["rev-parse", "main"], source))
	})

	test("records the failing fetch command and stderr", async () => {
		await createTasks(["unreachable"])
		await git(
			["remote", "set-url", "origin", join(root, "missing")],
			join(root, "repos/agency"),
		)
		const failure = await runTestEffect(
			Effect.flip(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("unreachable", undefined, root),
					),
				),
			),
		)
		expect(findCommandFailure(failure)).toEqual({
			stage: "fetch",
			command: [
				"git",
				"-C",
				join(root, "repos/agency"),
				"fetch",
				"origin",
				"main",
			],
			exitCode: 128,
			stderr: expect.stringContaining("does not appear to be a git repository"),
		})
	})

	test("reuses an immutable reference checkout without fetching", async () => {
		await ensureEffectRepository()
		const commit = new TextDecoder()
			.decode(
				Bun.spawnSync(
					["git", "-C", join(root, "repos/effect"), "rev-parse", "main"],
					{ stdout: "pipe" },
				).stdout,
			)
			.trim()
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "immutable-reference",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							repos: [{ repo: "effect", ref: commit }],
							branch: "task/immutable-reference",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("immutable-reference", undefined, root),
				),
			),
		)
		await git(
			["remote", "set-url", "origin", join(root, "missing")],
			join(root, "repos/effect"),
		)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("immutable-reference", undefined, root),
					),
				),
			),
		).resolves.toMatchObject({ repos: [{ repo: "effect", ref: commit }] })
	})

	test("stops before materializing when workbase validation fails", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "valid-target",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/valid-target",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await mkdir(join(root, "tasks", "missing-document"), { recursive: true })

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("valid-target", undefined, root),
					),
				),
			),
		).rejects.toThrow("Required document is missing")
		expect(
			await Bun.file(join(root, "tasks", "valid-target", "code")).exists(),
		).toBe(false)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("valid-target", undefined, root, {
							force: true,
						}),
					),
				),
			),
		).resolves.toMatchObject({ repo: "agency" })
	})

	test("uses a configured worktree creation command", async () => {
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				worktreeCreateCommand: [
					"git",
					"-C",
					"{repo}",
					"worktree",
					"add",
					"-b",
					"{branch}",
					"{worktree}",
					"{base}",
				],
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "configured",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/configured",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("configured", undefined, root),
				),
			),
		)
		expect(
			await Bun.file(join(workspace.writablePath!, "README.md")).text(),
		).toBe("example\n")
	})

	test("logs the expanded configured command in verbose mode", async () => {
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				worktreeCreateCommand: [
					"sh",
					"-c",
					'git -C "$1" worktree add -b "$3" "$2" "$4" >/dev/null 2>&1',
					"agency-worktree",
					"{repo}",
					"{worktree}",
					"{branch}",
					"{base}",
				],
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "verbose-command",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/verbose-command",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const logs = await captureErrors(() =>
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("verbose-command", undefined, root, {
							verbose: true,
						}),
					),
				),
			),
		)

		expect(logs).toHaveLength(1)
		expect(logs[0]).toStartWith("Running worktree command: sh -c ")
		expect(logs[0]).toContain(join(root, "repos", "agency"))
		expect(logs[0]).toContain(
			join(root, "tasks", "verbose-command", "code", "agency"),
		)
	})

	test("selects phases and rejects missing or unexpected phase IDs", async () => {
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				repositories: {
					agency: {
						remote: "https://example.com/agency.git",
						postCheckoutCommand: [
							"sh",
							"-c",
							'printf "%s:%s" "$AGENCY_TASK_ID" "$AGENCY_PHASE_ID" > post-checkout-owner',
						],
					},
				},
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "multi",
							ticketUrl: "https://example.com/task",
							multiPhase: true,
						},
						root,
					),
				),
			),
		)
		await runTestEffect(
			PhaseService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							taskId: "multi",
							id: "selected",
							repo: "agency",
							branch: "task/selected",
							base: "main",
						},
						root,
					),
				),
			),
		)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("multi", undefined, root),
					),
				),
			),
		).rejects.toThrow("phase ID is required")
		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("multi", "missing", root),
					),
				),
			),
		).rejects.toThrow("Phase 'missing' does not exist on task 'multi'")

		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("multi", "selected", root),
				),
			),
		)
		expect(workspace.phasePath).toBe(
			join(root, "tasks/multi/phases/selected/PHASE.md"),
		)
		expect(workspace.writablePath).toBe(
			join(root, "tasks/multi/phases/selected/code/agency"),
		)
		expect(
			await Bun.file(
				join(workspace.writablePath!, "post-checkout-owner"),
			).text(),
		).toBe("multi:selected")

		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "single",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/single",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("single", "unexpected", root),
					),
				),
			),
		).rejects.toThrow("does not accept a phase ID")
	})

	test("reports meaningful worktree creation failures", async () => {
		const cases = [
			{
				id: "missing-repo",
				repo: "missing",
				base: "main",
				config: { version: 2 },
				expected: "Unknown repository alias 'missing'",
			},
			{
				id: "bad-base",
				repo: "agency",
				base: "absent-base",
				config: { version: 2 },
				expected:
					"Base 'absent-base' for repository 'agency' does not resolve to a commit",
			},
			{
				id: "failed-command",
				repo: "agency",
				base: "main",
				config: {
					version: 2,
					worktreeCreateCommand: [
						"sh",
						"-c",
						"echo command-failed >&2; exit 7",
						"{repo}",
						"{worktree}",
					],
				},
				expected: "Failed to create worktree for 'agency': command-failed",
			},
			{
				id: "missing-destination",
				repo: "agency",
				base: "main",
				config: {
					version: 2,
					worktreeCreateCommand: ["sh", "-c", "exit 0", "{repo}", "{worktree}"],
				},
				expected: "Worktree command did not create",
			},
		] as const

		for (const fixture of cases) {
			await Bun.write(join(root, "agency.json"), JSON.stringify(fixture.config))
			const taskDirectory = join(root, "tasks", fixture.id)
			await mkdir(taskDirectory, { recursive: true })
			await Bun.write(
				join(taskDirectory, "TASK.md"),
				`---
ticketUrl: https://example.com/tasks/${fixture.id}
repo: ${fixture.repo}
branch: task/${fixture.id}
base: ${fixture.base}
pr: null
---
`,
			)

			await expect(
				runTestEffect(
					WorktreeService.pipe(
						Effect.flatMap((service) =>
							service.materialize(fixture.id, undefined, root),
						),
					),
				),
			).rejects.toThrow(fixture.expected)
			await rm(taskDirectory, { recursive: true, force: true })
		}
	})

	test("compensates a custom command that fails after creating Git state", async () => {
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				worktreeCreateCommand: [
					"sh",
					"-c",
					'git -C "$1" worktree add -b "$3" "$2" "$4" >/dev/null 2>&1; exit 7',
					"agency-worktree",
					"{repo}",
					"{worktree}",
					"{branch}",
					"{base}",
				],
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "compensated",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/compensated",
							base: "main",
						},
						root,
					),
				),
			),
		)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("compensated", undefined, root),
					),
				),
			),
		).rejects.toThrow("Failed to create worktree for 'agency'")
		expect(
			await Bun.file(join(root, "tasks/compensated/code/agency")).exists(),
		).toBe(false)
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				join(root, "repos/agency"),
				"show-ref",
				"--verify",
				"refs/heads/task/compensated",
			]).exitCode,
		).not.toBe(0)
	})

	test("reports a planned hook in dry runs without executing it", async () => {
		const marker = join(root, "dry-run-hook")
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				repositories: {
					agency: {
						remote: "https://example.com/agency.git",
						postCheckoutCommand: ["sh", "-c", 'touch "$1"', "hook", marker],
					},
				},
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "dry-hook",
							ticketUrl: null,
							repo: "agency",
							branch: "task/dry-hook",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const materializeDry = () =>
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("dry-hook", undefined, root, {
							dryRun: true,
							verbose: true,
						}),
					),
				),
			)
		let workspace!: Awaited<ReturnType<typeof materializeDry>>
		const logs = await captureErrors(async () => {
			workspace = await materializeDry()
		})
		expect(workspace.operations).toContainEqual({
			action: "post-checkout",
			repo: "agency",
			command: ["sh", "-c", 'touch "$1"', "hook", marker],
			status: "planned",
		})
		expect(await Bun.file(marker).exists()).toBe(false)
		expect(await Bun.file(workspace.writablePath!).exists()).toBe(false)
		expect(logs).toEqual([
			expect.stringContaining("Planning post-checkout command for 'agency':"),
		])
	})

	test("rolls back a failed hook and runs it again on retry", async () => {
		const retryMarker = join(root, "retry-hook")
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				repositories: {
					agency: {
						remote: "https://example.com/agency.git",
						postCheckoutCommand: [
							"sh",
							"-c",
							'if [ ! -f "$1" ]; then touch partial-bootstrap "$1"; echo bootstrap-failed >&2; exit 7; fi',
							"hook",
							retryMarker,
						],
					},
				},
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "retry-hook",
							ticketUrl: null,
							repo: "agency",
							branch: "task/retry-hook",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const checkoutPath = join(root, "tasks/retry-hook/code/agency")

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("retry-hook", undefined, root),
					),
				),
			),
		).rejects.toThrow("bootstrap-failed")
		expect(await Bun.file(checkoutPath).exists()).toBe(false)
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				join(root, "repos/agency"),
				"show-ref",
				"--verify",
				"refs/heads/task/retry-hook",
			]).exitCode,
		).not.toBe(0)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("retry-hook", undefined, root),
					),
				),
			),
		).resolves.toMatchObject({ writablePath: checkoutPath })
	})

	test("does not run a hook when checkout validation fails", async () => {
		const marker = join(root, "invalid-checkout-hook")
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				worktreeCreateCommand: [
					"git",
					"-C",
					"{repo}",
					"worktree",
					"add",
					"--detach",
					"{worktree}",
					"{base}",
				],
				repositories: {
					agency: {
						remote: "https://example.com/agency.git",
						postCheckoutCommand: ["sh", "-c", 'touch "$1"', "hook", marker],
					},
				},
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "invalid-hook-order",
							ticketUrl: null,
							repo: "agency",
							branch: "task/invalid-hook-order",
							base: "main",
						},
						root,
					),
				),
			),
		)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("invalid-hook-order", undefined, root),
					),
				),
			),
		).rejects.toThrow("failed validation")
		expect(await Bun.file(marker).exists()).toBe(false)
	})

	test("rolls back when a hook executable cannot be started", async () => {
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				repositories: {
					agency: {
						remote: "https://example.com/agency.git",
						postCheckoutCommand: ["agency-missing-hook-executable"],
					},
				},
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "missing-hook-command",
							ticketUrl: null,
							repo: "agency",
							branch: "task/missing-hook-command",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const checkoutPath = join(root, "tasks/missing-hook-command/code/agency")

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("missing-hook-command", undefined, root),
					),
				),
			),
		).rejects.toThrow("Failed to start post-checkout command for 'agency'")
		expect(await Bun.file(checkoutPath).exists()).toBe(false)
	})

	test("moves and repairs an existing worktree when converting a task", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "promoted",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/promoted",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const originalWorkspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("promoted", undefined, root),
				),
			),
		)

		await runTestEffect(
			PhaseService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							taskId: "promoted",
							id: "follow-up",
							firstPhase: "implementation",
							repo: "agency",
							branch: "task/follow-up",
							base: "main",
						},
						root,
					),
				),
			),
		)

		expect(
			await Bun.file(
				join(originalWorkspace.writablePath!, "README.md"),
			).exists(),
		).toBe(false)
		const movedWorkspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("promoted", "implementation", root),
				),
			),
		)
		expect(movedWorkspace.writablePath).toBe(
			join(root, "tasks/promoted/phases/implementation/code/agency"),
		)
		expect(
			await Bun.file(join(movedWorkspace.writablePath!, "README.md")).text(),
		).toBe("example\n")
		const status = Bun.spawnSync(
			["git", "-C", movedWorkspace.writablePath!, "status", "--porcelain"],
			{ stdout: "pipe", stderr: "pipe" },
		)
		expect(status.exitCode).toBe(0)
	})

	test("preflights worktree registration before converting a task", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "unregistered",
							ticketUrl: null,
							repo: "agency",
							branch: "task/unregistered",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const checkout = join(root, "tasks/unregistered/code/agency")
		await mkdir(checkout, { recursive: true })
		await Bun.write(join(checkout, "keep.txt"), "keep\n")

		await expect(
			runTestEffect(
				PhaseService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{
								taskId: "unregistered",
								id: "follow-up",
								firstPhase: "implementation",
								repo: "agency",
								branch: "task/follow-up-unregistered",
								base: "main",
							},
							root,
						),
					),
				),
			),
		).rejects.toThrow("is not registered as a Git worktree")
		expect(await Bun.file(join(checkout, "keep.txt")).text()).toBe("keep\n")
		expect(
			await Bun.file(
				join(root, "tasks/unregistered/phases/implementation/PHASE.md"),
			).exists(),
		).toBe(false)
	})

	test("rejects a writable branch checked out in another worktree", async () => {
		const repository = join(root, "repos/agency")
		await git(["-C", repository, "branch", "task/shared", "main"])
		const outside = join(root, "outside")
		await git(["-C", repository, "worktree", "add", outside, "task/shared"])
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "conflict",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/shared",
							base: "main",
						},
						root,
					),
				),
			),
		)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("conflict", undefined, root),
					),
				),
			),
		).rejects.toThrow("already checked out at")
	})

	test("rejects duplicate Agency ownership before materializing", async () => {
		for (const id of ["first-owner", "second-owner"]) {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{
								id,
								ticketUrl: `https://example.com/${id}`,
								repo: "agency",
								branch: "task/shared-owner",
								base: "main",
							},
							root,
						),
					),
				),
			)
		}

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("first-owner", undefined, root),
					),
				),
			),
		).rejects.toThrow("also owned by tasks/first-owner/TASK.md")
	})

	test("rejects an existing Agency checkout on the wrong branch", async () => {
		const repository = join(root, "repos/agency")
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "wrong",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/expected",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await git(["-C", repository, "branch", "task/wrong", "main"])
		const checkout = join(root, "tasks/wrong/code/agency")
		await mkdir(join(root, "tasks/wrong/code"), { recursive: true })
		await git(["-C", repository, "worktree", "add", checkout, "task/wrong"])

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("wrong", undefined, root),
					),
				),
			),
		).rejects.toThrow("is not registered to branch 'task/expected'")
	})

	test("fetches a moving ref before checking a reused reference checkout", async () => {
		await ensureEffectRepository()
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "pinned-reference",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							repos: [{ repo: "effect", ref: "origin/main" }],
							branch: "task/pinned-reference",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("pinned-reference", undefined, root),
				),
			),
		)

		await Bun.write(join(source, "README.md"), "updated\n")
		await git(["add", "README.md"], source)
		await git(["-c", "commit.gpgsign=false", "commit", "-m", "update"], source)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("pinned-reference", undefined, root),
					),
				),
			),
		).rejects.toThrow("does not match reference 'origin/main'")
	})

	test("rejects a reference checkout attached to a branch", async () => {
		await ensureEffectRepository()
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "attached-reference",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							repos: [{ repo: "effect", ref: "main" }],
							branch: "task/attached-reference",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const checkout = join(root, "tasks/attached-reference/code/effect")
		await mkdir(join(root, "tasks/attached-reference/code"), {
			recursive: true,
		})
		await git([
			"-C",
			join(root, "repos/effect"),
			"worktree",
			"add",
			checkout,
			"main",
		])

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize("attached-reference", undefined, root),
					),
				),
			),
		).rejects.toThrow("is attached to branch 'main'")
		expect(
			await Bun.file(
				join(root, "tasks/attached-reference/code/agency"),
			).exists(),
		).toBe(false)
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				join(root, "repos/agency"),
				"show-ref",
				"--verify",
				"refs/heads/task/attached-reference",
			]).exitCode,
		).not.toBe(0)
	})

	test("removes worktrees without deleting branches", async () => {
		await ensureEffectRepository()
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "removable",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							repos: [{ repo: "effect", ref: "main" }],
							branch: "task/removable",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("removable", undefined, root),
				),
			),
		)

		const removed = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.remove("removable", undefined, root),
				),
			),
		)

		expect(removed.sort()).toEqual(
			[
				join(workspace.codePath, "agency"),
				join(workspace.codePath, "effect"),
			].sort(),
		)
		expect(await Bun.file(workspace.codePath).exists()).toBe(false)
		const branch = Bun.spawnSync([
			"git",
			"-C",
			join(root, "repos/agency"),
			"show-ref",
			"--verify",
			"refs/heads/task/removable",
		])
		expect(branch.exitCode).toBe(0)
		expect(workspace.checkouts).toEqual([
			expect.objectContaining({
				repo: "agency",
				kind: "writable",
				action: "created",
				resolvedCommit: expect.stringMatching(/^[0-9a-f]{40}$/),
			}),
			expect.objectContaining({
				repo: "effect",
				kind: "reference",
				action: "created",
				resolvedCommit: expect.stringMatching(/^[0-9a-f]{40}$/),
			}),
		])
	})

	test("uses a configured worktree remove command for the writable checkout", async () => {
		await ensureEffectRepository()
		const marker = join(root, "remove-command")
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				worktreeRemoveCommand: [
					"sh",
					"-c",
					'printf "%s\\n" "$@" "$AGENCY_REPO" "$AGENCY_WORKTREE" "$AGENCY_BRANCH" "$AGENCY_BASE" >> "$0"; git -C "$1" worktree remove "$2"',
					marker,
					"{repo}",
					"{worktree}",
					"{branch}",
					"{base}",
				],
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "custom-remove",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							repos: [{ repo: "effect", ref: "main" }],
							branch: "task/custom-remove",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("custom-remove", undefined, root),
				),
			),
		)

		const removed = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.remove("custom-remove", undefined, root),
				),
			),
		)

		expect(removed.sort()).toEqual(
			[
				join(workspace.codePath, "agency"),
				join(workspace.codePath, "effect"),
			].sort(),
		)
		expect(await Bun.file(workspace.codePath).exists()).toBe(false)
		const repositoryPath = join(root, "repos/agency")
		const checkoutPath = join(workspace.codePath, "agency")
		expect((await Bun.file(marker).text()).trim().split("\n")).toEqual([
			repositoryPath,
			checkoutPath,
			"task/custom-remove",
			"main",
			repositoryPath,
			checkoutPath,
			"task/custom-remove",
			"main",
		])
		expect(
			await gitOutput(["worktree", "list", "--porcelain"], repositoryPath),
		).not.toContain("custom-remove")
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				repositoryPath,
				"show-ref",
				"--verify",
				"refs/heads/task/custom-remove",
			]).exitCode,
		).toBe(0)
	})

	test("reports incomplete configured remove commands", async () => {
		const fixtures = [
			{
				id: "remove-noop",
				command: ["sh", "-c", "exit 0", "{repo}", "{worktree}"],
				expected: "Worktree remove command did not remove",
				restored: true,
			},
			{
				id: "remove-registered",
				command: ["sh", "-c", 'rm -rf "$1"', "{repo}", "{worktree}"],
				expected: "registered as a Git worktree",
				restored: false,
			},
			{
				id: "remove-branch",
				command: [
					"sh",
					"-c",
					'git -C "$0" worktree remove "$1" && git -C "$0" branch -D "$2"',
					"{repo}",
					"{worktree}",
					"{branch}",
				],
				expected: "must preserve the branch",
				restored: false,
			},
			{
				id: "remove-failure",
				command: ["sh", "-c", "echo nope >&2; exit 3", "{repo}", "{worktree}"],
				expected: "Failed to remove worktree for 'agency'",
				restored: true,
			},
		]
		for (const fixture of fixtures) {
			await Bun.write(join(root, "agency.json"), '{"version":2}\n')
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{
								id: fixture.id,
								ticketUrl: "https://example.com/task",
								repo: "agency",
								branch: `task/${fixture.id}`,
								base: "main",
							},
							root,
						),
					),
				),
			)
			const workspace = await runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.materialize(fixture.id, undefined, root),
					),
				),
			)
			await Bun.write(
				join(root, "agency.json"),
				JSON.stringify({ version: 2, worktreeRemoveCommand: fixture.command }),
			)

			const failure = await runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.remove(fixture.id, undefined, root),
					),
					Effect.flip,
				),
			)
			const message = String((failure as Error).message)
			expect(message).toContain(fixture.expected)
			expect(message).toEndWith(
				fixture.restored
					? "no worktrees were removed"
					: "Worktree removal requires manual recovery",
			)
			if (fixture.restored) {
				expect(
					await Bun.file(join(workspace.codePath, "agency/README.md")).text(),
				).toBe("example\n")
			}
		}
	})

	test("rolls back a failed materialization with the configured remove command", async () => {
		const marker = join(root, "rollback-remove")
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				repositories: {
					agency: {
						remote: "https://example.com/agency.git",
						postCheckoutCommand: ["sh", "-c", "echo hook-failed >&2; exit 9"],
					},
				},
				worktreeRemoveCommand: [
					"sh",
					"-c",
					'printf "%s\\n" "$2" >> "$0"; git -C "$1" worktree remove --force "$2" && git -C "$1" branch -D "$3"',
					marker,
					"{repo}",
					"{worktree}",
					"{branch}",
				],
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "rollback-remove",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/rollback-remove",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const failure = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("rollback-remove", undefined, root),
				),
				Effect.flip,
			),
		)
		expect(failure).toMatchObject({
			rolledBack: ["create-worktree agency", "create-branch agency"],
			manualRecovery: ["Review fetched refs for repository 'agency'"],
		})
		const checkoutPath = join(root, "tasks/rollback-remove/code/agency")
		expect(await Bun.file(checkoutPath).exists()).toBe(false)
		expect((await Bun.file(marker).text()).trim()).toBe(checkoutPath)
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				join(root, "repos/agency"),
				"show-ref",
				"--verify",
				"refs/heads/task/rollback-remove",
			]).exitCode,
		).not.toBe(0)
	})

	test("reports dry-run fetch and worktree changes without mutating", async () => {
		await ensureEffectRepository()
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "planned",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							repos: [{ repo: "effect", ref: "main" }],
							branch: "task/planned",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("planned", undefined, root, { dryRun: true }),
				),
			),
		)

		expect(workspace.dryRun).toBe(true)
		expect(
			workspace.checkouts.every(({ resolvedCommit }) => resolvedCommit),
		).toBe(true)
		expect(
			workspace.checkouts.map(({ repo, action }) => ({ repo, action })),
		).toEqual([
			{ repo: "agency", action: "created" },
			{ repo: "effect", action: "created" },
		])
		expect(workspace.operations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ action: "fetch", status: "planned" }),
				expect.objectContaining({
					action: "create-worktree",
					status: "planned",
				}),
			]),
		)
		expect(
			workspace.operations.find(
				(operation) =>
					operation.action === "fetch" && operation.repo === "agency",
			),
		).toMatchObject({
			command: [
				"git",
				"-C",
				join(root, "repos/agency"),
				"fetch",
				"origin",
				"main",
			],
		})
		expect(await Bun.file(workspace.codePath).exists()).toBe(false)
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				join(root, "repos/agency"),
				"show-ref",
				"--verify",
				"refs/heads/task/planned",
			]).exitCode,
		).not.toBe(0)
	})

	test("targets a remote base while honoring a custom fetch refspec", async () => {
		await git([
			"-C",
			join(root, "repos/agency"),
			"config",
			"remote.origin.fetch",
			"+refs/heads/*:refs/remotes/origin/*",
		])
		await Bun.write(join(source, "remote-base.txt"), "remote base\n")
		await git(["add", "remote-base.txt"], source)
		await git(
			["-c", "commit.gpgsign=false", "commit", "-m", "advance remote base"],
			source,
		)
		const remoteCommit = await gitOutput(["rev-parse", "HEAD"], source)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "targeted-base",
							ticketUrl: null,
							repo: "agency",
							branch: "task/targeted-base",
							base: "origin/main",
						},
						root,
					),
				),
			),
		)

		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("targeted-base", undefined, root),
				),
			),
		)

		expect(
			await gitOutput(
				["rev-parse", "refs/remotes/origin/main"],
				join(root, "repos/agency"),
			),
		).toBe(remoteCommit)
		expect(
			await gitOutput(["rev-parse", "HEAD"], workspace.writablePath!),
		).toBe(remoteCommit)
		expect(
			workspace.operations.find((operation) => operation.action === "fetch"),
		).toMatchObject({
			command: [
				"git",
				"-C",
				join(root, "repos/agency"),
				"fetch",
				"origin",
				"main",
			],
		})
	})

	test("dry-run resolves a reference that exists only on the remote", async () => {
		await ensureEffectRepository()
		await git(["checkout", "-b", "remote-only"], source)
		await Bun.write(join(source, "remote.txt"), "remote\n")
		await git(["add", "remote.txt"], source)
		await git(
			["-c", "commit.gpgsign=false", "commit", "-m", "remote branch"],
			source,
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "remote-reference",
							ticketUrl: null,
							repo: "agency",
							repos: [{ repo: "effect", ref: "remote-only" }],
							branch: "task/remote-reference",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("remote-reference", undefined, root, {
						dryRun: true,
					}),
				),
			),
		)
		expect(
			workspace.checkouts.find((checkout) => checkout.repo === "effect")
				?.resolvedCommit,
		).toMatch(/^[0-9a-f]{40}$/)
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				join(root, "repos/effect"),
				"show-ref",
				"--verify",
				"refs/heads/remote-only",
			]).exitCode,
		).not.toBe(0)
	})

	test("refuses to remove a worktree with uncommitted changes", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "dirty",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/dirty",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("dirty", undefined, root),
				),
			),
		)
		await Bun.write(
			join(workspace.writablePath!, "uncommitted.txt"),
			"keep me\n",
		)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) => service.remove("dirty", undefined, root)),
				),
			),
		).rejects.toThrow("Failed to remove worktree for 'agency'")
		expect(
			await Bun.file(join(workspace.writablePath!, "uncommitted.txt")).text(),
		).toBe("keep me\n")
	})

	test("refuses to remove worktrees for active work", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "active-removal",
							ticketUrl: null,
							repo: "agency",
							branch: "task/active-removal",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("active-removal", undefined, root),
				),
			),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.setStatus("active-removal", "working", root),
				),
			),
		)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.remove("active-removal", undefined, root),
					),
				),
			),
		).rejects.toThrow("active 'working' ownership")
		expect(
			await Bun.file(join(workspace.writablePath!, "README.md")).exists(),
		).toBe(true)
	})

	test("restores earlier worktrees and preserves the Git failure diagnostic", async () => {
		await ensureEffectRepository()
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "locked-removal",
							ticketUrl: null,
							repo: "agency",
							repos: [{ repo: "effect", ref: "main" }],
							branch: "task/locked-removal",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("locked-removal", undefined, root),
				),
			),
		)
		const referencePath = join(workspace.codePath, "effect")
		await git([
			"-C",
			join(root, "repos/effect"),
			"worktree",
			"lock",
			referencePath,
		])

		const failure = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.remove("locked-removal", undefined, root),
				),
				Effect.flip,
			),
		)

		expect(failure.message).toContain("locked working tree")
		expect(failure).toMatchObject({
			completed: [workspace.writablePath!],
			rolledBack: [workspace.writablePath!],
			manualRecovery: [],
		})
		for (const checkout of [workspace.writablePath!, referencePath]) {
			expect(await Bun.file(join(checkout, "README.md")).exists()).toBe(true)
		}
	})

	test("handles a missing checkout without deleting its branch", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "stale",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/stale",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("stale", undefined, root),
				),
			),
		)
		await rm(workspace.codePath, { recursive: true })

		const removed = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) => service.remove("stale", undefined, root)),
			),
		)

		expect(removed).toHaveLength(1)
		expect(removed[0]).toEndWith("/tasks/stale/code/agency")
		const worktrees = Bun.spawnSync([
			"git",
			"-C",
			join(root, "repos/agency"),
			"worktree",
			"list",
			"--porcelain",
		])
		expect(new TextDecoder().decode(worktrees.stdout)).not.toContain(
			workspace.writablePath!,
		)
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				join(root, "repos/agency"),
				"show-ref",
				"--verify",
				"refs/heads/task/stale",
			]).exitCode,
		).toBe(0)
	})

	test("does not prune unrelated stale worktree registrations", async () => {
		for (const id of ["stale-target", "stale-unrelated"]) {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{
								id,
								ticketUrl: null,
								repo: "agency",
								branch: `task/${id}`,
								base: "main",
							},
							root,
						),
					),
				),
			)
			const workspace = await runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) => service.materialize(id, undefined, root)),
				),
			)
			await rm(workspace.codePath, { recursive: true })
		}

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.remove("stale-target", undefined, root),
					),
				),
			),
		).rejects.toThrow("would also remove unrelated stale registrations")
		const registered = await gitOutput([
			"-C",
			join(root, "repos/agency"),
			"worktree",
			"list",
			"--porcelain",
		])
		expect(registered).toContain("tasks/stale-target/code/agency")
		expect(registered).toContain("tasks/stale-unrelated/code/agency")
	})

	test("lists and inspects ownership, registration, commits, and dirtiness", async () => {
		const repository = join(root, "repos/agency")
		await git(["-C", repository, "branch", "task/inspected", "main"])
		const outside = join(root, "outside-inspected")
		await git(["-C", repository, "worktree", "add", outside, "task/inspected"])
		await Bun.write(join(outside, "dirty.txt"), "keep\n")
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "inspected",
							ticketUrl: null,
							repo: "agency",
							branch: "task/inspected",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const inspections = await runTestEffect(
			WorktreeService.pipe(Effect.flatMap((service) => service.list(root))),
		)
		const inspection = inspections.find(
			({ owner }) => owner.taskId === "inspected",
		)!
		const checkout = inspection.checkouts[0]!
		expect(inspection.owner).toMatchObject({
			kind: "task",
			taskId: "inspected",
			documentPath: join(root, "tasks/inspected/TASK.md"),
		})
		const registeredOutside = await realpath(outside)
		expect(checkout).toMatchObject({
			registeredPath: registeredOutside,
			actualBranch: "task/inspected",
			actualCommit: expect.stringMatching(/^[0-9a-f]{40}$/),
			dirty: true,
		})
		expect(checkout.conflicts).toContainEqual(
			expect.objectContaining({
				kind: "branch-conflict",
				registeredPath: registeredOutside,
				branch: "task/inspected",
				commit: expect.stringMatching(/^[0-9a-f]{40}$/),
				dirty: true,
			}),
		)
	})

	test("refuses to remove a clean checkout owned by the wrong branch", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "remove-wrong",
							ticketUrl: null,
							repo: "agency",
							branch: "task/expected-remove",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const repository = join(root, "repos/agency")
		await git(["-C", repository, "branch", "task/actual-remove", "main"])
		const checkout = join(root, "tasks/remove-wrong/code/agency")
		await mkdir(join(root, "tasks/remove-wrong/code"), { recursive: true })
		await git([
			"-C",
			repository,
			"worktree",
			"add",
			checkout,
			"task/actual-remove",
		])

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.remove("remove-wrong", undefined, root),
					),
				),
			),
		).rejects.toThrow("not branch 'task/expected-remove'")
		expect(await Bun.file(join(checkout, "README.md")).exists()).toBe(true)
	})

	test("does not delete a non-worktree entry named for an expected alias", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "unexpected-file",
							ticketUrl: null,
							repo: "agency",
							branch: "task/unexpected-file",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const codePath = join(root, "tasks/unexpected-file/code")
		const unexpected = join(codePath, "agency")
		await mkdir(codePath, { recursive: true })
		await Bun.write(unexpected, "keep me\n")

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.remove("unexpected-file", undefined, root),
					),
				),
			),
		).rejects.toThrow("is not a directory")
		expect(await Bun.file(unexpected).text()).toBe("keep me\n")
	})

	test("does not follow a symlink named for an expected checkout", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "symlink-removal",
							ticketUrl: null,
							repo: "agency",
							branch: "task/symlink-removal",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const repository = join(root, "repos/agency")
		await git(["-C", repository, "branch", "task/symlink-removal", "main"])
		const outside = join(root, "outside-symlink-removal")
		await git([
			"-C",
			repository,
			"worktree",
			"add",
			outside,
			"task/symlink-removal",
		])
		const codePath = join(root, "tasks/symlink-removal/code")
		await mkdir(codePath, { recursive: true })
		await symlink(outside, join(codePath, "agency"), "dir")

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.remove("symlink-removal", undefined, root),
					),
				),
			),
		).rejects.toThrow("is a symbolic link")
		expect(await Bun.file(join(outside, "README.md")).exists()).toBe(true)
	})

	test("refuses removal when a branch has duplicate Agency owners", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "owned-removal",
							ticketUrl: null,
							repo: "agency",
							branch: "task/owned-removal",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("owned-removal", undefined, root),
				),
			),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "other-owner",
							ticketUrl: null,
							repo: "agency",
							branch: "task/owned-removal",
							base: "main",
						},
						root,
					),
				),
			),
		)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.remove("owned-removal", undefined, root),
					),
				),
			),
		).rejects.toThrow("multiple Agency owners")
		expect(
			await Bun.file(join(workspace.writablePath!, "README.md")).exists(),
		).toBe(true)
	})

	test("dry-runs and rebuilds every clean declared checkout", async () => {
		await ensureEffectRepository()
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "rebuilt",
							ticketUrl: null,
							repo: "agency",
							repos: [{ repo: "effect", ref: "main" }],
							branch: "task/rebuilt",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const original = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("rebuilt", undefined, root),
				),
			),
		)
		const plan = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.rebuild("rebuilt", undefined, root, { dryRun: true }),
				),
			),
		)
		expect(plan.actions).toEqual(
			expect.arrayContaining([
				`remove ${join(original.codePath, "agency")}`,
				`create ${join(original.codePath, "agency")}`,
				`remove ${join(original.codePath, "effect")}`,
				`create ${join(original.codePath, "effect")}`,
			]),
		)
		expect(
			await Bun.file(join(original.writablePath!, "README.md")).exists(),
		).toBe(true)

		const rebuilt = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.rebuild("rebuilt", undefined, root),
				),
			),
		)
		expect(rebuilt.inspection.conflicts).toEqual([])
		expect(
			await Bun.file(join(original.writablePath!, "README.md")).exists(),
		).toBe(true)
	})

	test("restores removed worktrees when rebuild creation fails", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "rebuild-rollback",
							ticketUrl: null,
							repo: "agency",
							branch: "task/rebuild-rollback",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("rebuild-rollback", undefined, root),
				),
			),
		)
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				worktreeCreateCommand: [
					"sh",
					"-c",
					"echo rebuild-failed >&2; exit 7",
					"{repo}",
					"{worktree}",
				],
			}),
		)

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.rebuild("rebuild-rollback", undefined, root),
					),
				),
			),
		).rejects.toThrow("original worktrees were restored")
		expect(
			await Bun.file(join(workspace.writablePath!, "README.md")).exists(),
		).toBe(true)
	})

	test("repairs a stale registration without deleting the writable branch", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "repaired",
							ticketUrl: null,
							repo: "agency",
							branch: "task/repaired",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("repaired", undefined, root),
				),
			),
		)
		await rm(workspace.codePath, { recursive: true })

		const plan = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.repair("repaired", undefined, root, { dryRun: true }),
				),
			),
		)
		expect(plan.actions.join("\n")).toContain("worktree prune --expire now")
		expect(plan.actions).toContain(`prepare ${workspace.writablePath!}`)

		const repaired = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.repair("repaired", undefined, root),
				),
			),
		)
		expect(repaired.inspection.conflicts).toEqual([])
		expect(
			await Bun.file(join(workspace.writablePath!, "README.md")).exists(),
		).toBe(true)
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				join(root, "repos/agency"),
				"show-ref",
				"--verify",
				"refs/heads/task/repaired",
			]).exitCode,
		).toBe(0)
	})

	test("refuses to repair an unregistered checkout on the wrong branch", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "repair-wrong",
							ticketUrl: null,
							repo: "agency",
							branch: "task/repair-expected",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const repository = join(root, "repos/agency")
		await git(["-C", repository, "branch", "task/repair-actual", "main"])
		const oldPath = join(root, "repair-old-path")
		const checkout = join(root, "tasks/repair-wrong/code/agency")
		await git([
			"-C",
			repository,
			"worktree",
			"add",
			oldPath,
			"task/repair-actual",
		])
		await mkdir(join(root, "tasks/repair-wrong/code"), { recursive: true })
		await rename(oldPath, checkout)
		await Bun.write(join(checkout, "uncommitted.txt"), "keep me\n")

		await expect(
			runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) =>
						service.repair("repair-wrong", undefined, root),
					),
				),
			),
		).rejects.toThrow("not branch 'task/repair-expected'")
		expect(await Bun.file(join(checkout, "uncommitted.txt")).text()).toBe(
			"keep me\n",
		)
	})

	test("repairs a moved checkout without changing its branch or dirty files", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "repair-moved",
							ticketUrl: null,
							repo: "agency",
							branch: "task/repair-moved",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const repository = join(root, "repos/agency")
		await git(["-C", repository, "branch", "task/repair-moved", "main"])
		const oldPath = join(root, "repair-moved-old")
		const checkout = join(root, "tasks/repair-moved/code/agency")
		await git([
			"-C",
			repository,
			"worktree",
			"add",
			oldPath,
			"task/repair-moved",
		])
		await mkdir(join(root, "tasks/repair-moved/code"), { recursive: true })
		await rename(oldPath, checkout)
		await Bun.write(join(checkout, "uncommitted.txt"), "keep me\n")

		const repaired = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.repair("repair-moved", undefined, root),
				),
			),
		)
		expect(repaired.inspection.conflicts).toEqual([])
		expect(repaired.inspection.checkouts[0]).toMatchObject({
			actualBranch: "task/repair-moved",
			dirty: true,
			registered: true,
		})
		expect(await Bun.file(join(checkout, "uncommitted.txt")).text()).toBe(
			"keep me\n",
		)
	})

	test("supports Worktrunk as the configured commands", async () => {
		if (Bun.spawnSync(["which", "wt"], { stdout: "ignore" }).exitCode !== 0) {
			return
		}

		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				worktreeCreateCommand: [
					"wt",
					"-C",
					"{repo}",
					"-y",
					"--config-set",
					'worktree-path="{worktree}"',
					"switch",
					"--create",
					"--base",
					"{base}",
					"{branch}",
					"--no-cd",
					"--format",
					"json",
				],
				worktreeRemoveCommand: [
					"wt",
					"-C",
					"{repo}",
					"-y",
					"remove",
					"{worktree}",
					"--no-delete-branch",
					"--foreground",
					"--format",
					"json",
				],
			}),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "worktrunk",
							ticketUrl: "https://example.com/task",
							repo: "agency",
							branch: "task/worktrunk",
							base: "main",
						},
						root,
					),
				),
			),
		)

		const workspace = await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.materialize("worktrunk", undefined, root),
				),
			),
		)
		expect(
			await Bun.file(join(workspace.writablePath!, "README.md")).text(),
		).toBe("example\n")
		expect(
			await gitOutput(["status", "--porcelain"], workspace.writablePath!),
		).toBe("")
		expect(
			await gitOutput(
				["check-ignore", "--no-index", ".worktree.lock"],
				workspace.writablePath!,
			),
		).toBe(".worktree.lock")

		await runTestEffect(
			WorktreeService.pipe(
				Effect.flatMap((service) =>
					service.remove("worktrunk", undefined, root),
				),
			),
		)
		expect(await Bun.file(workspace.codePath).exists()).toBe(false)
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				join(root, "repos/agency"),
				"show-ref",
				"--verify",
				"refs/heads/task/worktrunk",
			]).exitCode,
		).toBe(0)
	})
})
