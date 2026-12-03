import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { chmod, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { cleanupTempDir, createTempDir, runTestEffect } from "../test-utils"
import { PullRequestService } from "./PullRequestService"
import { ReviewService } from "./ReviewService"
import { SyncService } from "./SyncService"
import { PhaseService } from "./PhaseService"
import { TaskService } from "./TaskService"
import { WorktreeService } from "./WorktreeService"
import { WorkbaseService } from "./WorkbaseService"

const git = async (args: string[], cwd?: string) => {
	const process = Bun.spawn(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	})
	await process.exited
	if (process.exitCode !== 0) {
		throw new Error(await new Response(process.stderr).text())
	}
}

describe("SyncService", () => {
	let root: string
	let originalPath: string | undefined

	beforeEach(async () => {
		root = await createTempDir()
		await Bun.write(join(root, "agency.json"), '{"version":2}\n')
		const source = join(root, "source")
		await mkdir(source, { recursive: true })
		await git(["init", "--initial-branch=main"], source)
		await git(["config", "user.email", "test@example.com"], source)
		await git(["config", "user.name", "Test"], source)
		await Bun.write(join(source, "README.md"), "example\n")
		await git(["add", "README.md"], source)
		await git(["-c", "commit.gpgsign=false", "commit", "-m", "initial"], source)
		await mkdir(join(root, "repos"), { recursive: true })
		await git(["clone", "--bare", source, join(root, "repos/agency")])
		await git(["clone", "--bare", source, join(root, "repos/reference")])

		const bin = join(root, "bin")
		await mkdir(bin)
		const gh = join(bin, "gh")
		await Bun.write(
			gh,
			`#!/bin/sh
if [ -n "$GH_CAPTURE" ]; then printf '%s\n' "$@" "GIT_DIR=$GIT_DIR" > "$GH_CAPTURE"; fi
case "$*" in
*mergeable*) ;;
*) echo "mergeable field was not requested" >&2; exit 2 ;;
esac
case "$*" in
*baseRepository*) echo "unsupported baseRepository field was requested" >&2; exit 3 ;;
esac
if [ "$2" = "view" ]; then
cat <<'JSON'
{"number":42,"state":"MERGED","title":"Ship","isDraft":false,"headRefName":"feat/example","baseRefName":"main","headRepository":{"nameWithOwner":"example/agency"},"url":"https://github.com/example/agency/pull/42","mergedAt":"2100-01-01T00:00:00Z","mergeCommit":{"oid":"abc"},"mergeable":"MERGEABLE"}
JSON
exit 0
fi
cat <<'JSON'
[{"number":42,"state":"MERGED","title":"Ship","isDraft":false,"headRefName":"feat/example","baseRefName":"main","headRepository":{"nameWithOwner":"example/agency"},"url":"https://github.com/example/agency/pull/42","mergedAt":"2100-01-01T00:00:00Z","mergeCommit":{"oid":"abc"},"mergeable":"MERGEABLE"}]
JSON
`,
		)
		await chmod(gh, 0o755)
		originalPath = process.env.PATH
		process.env.PATH = `${bin}:${originalPath}`
	})

	afterEach(async () => {
		if (originalPath === undefined) delete process.env.PATH
		else process.env.PATH = originalPath
		delete process.env.GH_CAPTURE
		await cleanupTempDir(root)
	})

	for (const dirty of [false, true])
		test(`auto archives merged work${dirty ? " only after dirty-checkout safety passes" : " after reconciliation"}`, async () => {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{
								id: "example",
								ticketUrl: null,
								repo: "agency",
								branch: "feat/example",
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
			await git(
				["remote", "set-url", "origin", "git@github.com:example/agency.git"],
				join(root, "repos/agency"),
			)
			await Bun.write(
				join(root, "agency.json"),
				'{"version":2,"autoArchive":true}\n',
			)
			if (dirty)
				await Bun.write(join(workspace.writablePath!, "dirty.txt"), "preserve")
			const plan = await runTestEffect(
				SyncService.pipe(
					Effect.flatMap((service) => service.reconcile({ cwd: root })),
				),
			)
			expect(plan.autoArchive).toEqual([])
			expect(await Bun.file(join(root, "tasks/example/TASK.md")).exists()).toBe(
				true,
			)
			const result = await runTestEffect(
				SyncService.pipe(
					Effect.flatMap((service) =>
						service.reconcile({ cwd: root, apply: true }),
					),
				),
			)
			expect(result.autoArchive).toHaveLength(1)
			expect(result.autoArchive[0]?.status).toBe(dirty ? "skipped" : "archived")
			expect(result.executions[0]?.status).toBe("done")
			expect(
				await Bun.file(join(root, "archive/tasks/example/TASK.md")).exists(),
			).toBe(!dirty)
			if (dirty) {
				expect(result.autoArchive[0]?.reason).toMatch(/dirty|uncommitted/i)
				expect(
					await Bun.file(join(root, "tasks/example/TASK.md")).text(),
				).toContain("status: done")
			}
		})

	test("validates before applying repository setup", async () => {
		await rm(join(root, "repos/agency"), { recursive: true, force: true })
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				repositories: {
					agency: { remote: "https://example.com/agency.git" },
				},
			}),
		)
		await mkdir(join(root, "tasks/invalid"), { recursive: true })
		await Bun.write(
			join(root, "tasks/invalid/TASK.md"),
			`---
ticketUrl: null
repo: unknown
branch: task/invalid
base: main
pr: null
---
`,
		)

		await expect(
			runTestEffect(
				SyncService.pipe(
					Effect.flatMap((service) =>
						service.reconcile({ cwd: root, apply: true }),
					),
				),
			),
		).rejects.toThrow("Unknown repository alias 'unknown'")
		expect(await Bun.file(join(root, "repos/agency")).exists()).toBe(false)
	})

	for (const completeLast of [false, true])
		test(`sync ${completeLast ? "defers whole-task archival until its remaining terminal phase has been inspected" : "does not archive a multi-phase task with remaining open work"}`, async () => {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{ id: "multi", ticketUrl: null, multiPhase: true },
							root,
						),
					),
				),
			)
			for (const id of ["first", "last"]) {
				await runTestEffect(
					PhaseService.pipe(
						Effect.flatMap((service) =>
							service.create(
								{
									taskId: "multi",
									id,
									repo: "agency",
									branch: id === "first" ? "feat/example" : "feat/last",
									base: "main",
								},
								root,
							),
						),
					),
				)
				await runTestEffect(
					WorktreeService.pipe(
						Effect.flatMap((service) => service.materialize("multi", id, root)),
					),
				)
			}
			if (completeLast)
				await runTestEffect(
					PhaseService.pipe(
						Effect.flatMap((service) =>
							service.setStatus("multi", "last", "done", root, {
								summary: "Complete",
							}),
						),
					),
				)
			await git(
				["remote", "set-url", "origin", "git@github.com:example/agency.git"],
				join(root, "repos/agency"),
			)
			await Bun.write(
				join(root, "agency.json"),
				'{"version":2,"autoArchive":true}\n',
			)
			const result = await runTestEffect(
				SyncService.pipe(
					Effect.flatMap((service) =>
						service.reconcile({
							cwd: root,
							apply: true,
							taskId: "multi",
							...(completeLast ? {} : { phaseId: "first" }),
						}),
					),
				),
			)
			expect(result.executions).toHaveLength(completeLast ? 2 : 1)
			expect(result.autoArchive).toEqual([
				expect.objectContaining({
					taskId: "multi",
					status: completeLast ? "archived" : "non-terminal",
				}),
			])
			expect(await Bun.file(join(root, "tasks/multi/TASK.md")).exists()).toBe(
				!completeLast,
			)
			expect(
				await Bun.file(join(root, "archive/tasks/multi/TASK.md")).exists(),
			).toBe(completeLast)
		})

	test("observes drift without mutation and applies only safe transitions", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "example",
							ticketUrl: null,
							repo: "agency",
							repos: [{ repo: "reference", ref: "main" }],
							branch: "feat/example",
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
		await git(
			["remote", "set-url", "origin", "git@github.com:example/agency.git"],
			join(root, "repos/agency"),
		)
		await Bun.write(
			join(workspace.codePath, "reference", "LOCAL.md"),
			"dirty\n",
		)

		const taskPath = join(root, "tasks/example/TASK.md")
		const before = await Bun.file(taskPath).text()
		const observed = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) => service.reconcile({ cwd: root })),
			),
		)

		expect(observed.mode).toBe("dry-run")
		expect(observed.warnings).toEqual([])
		expect(observed.changes.map((change) => change.kind)).toEqual([
			"record-pr",
			"mark-done",
		])
		expect(await Bun.file(taskPath).text()).toBe(before)

		const applied = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
			),
		)
		expect(applied.changes.map((change) => change.kind)).toEqual([
			"record-pr",
			"mark-done",
		])
		expect(applied.changes.every((change) => change.status === "applied")).toBe(
			true,
		)
		const task = await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) => service.show("example", root)),
			),
		)
		expect(task.data).toMatchObject({
			status: "done",
			pr: {
				provider: "github",
				repository: "example/agency",
				identifier: "42",
				url: "https://github.com/example/agency/pull/42",
				state: "merged",
				draft: false,
				merged: true,
				headRepository: "example/agency",
				headBranch: "feat/example",
				baseRepository: "example/agency",
				baseBranch: "main",
				mergeable: true,
			},
		})
	})

	test("records a conflicting open PR without changing lifecycle status", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "example",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/example",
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
					service.materialize("example", undefined, root),
				),
			),
		)
		await git(
			["remote", "set-url", "origin", "git@github.com:example/agency.git"],
			join(root, "repos/agency"),
		)
		await runTestEffect(
			PullRequestService.pipe(
				Effect.flatMap((service) =>
					service.setUrl(
						"example",
						undefined,
						"https://github.com/example/agency/pull/42",
						root,
					),
				),
			),
		)
		await Bun.write(
			join(root, "bin", "gh"),
			`#!/bin/sh
cat <<'JSON'
{"number":42,"state":"OPEN","title":"Ship","isDraft":false,"headRefName":"feat/example","baseRefName":"main","headRepository":{"nameWithOwner":"example/agency"},"baseRepository":{"nameWithOwner":"example/agency"},"url":"https://github.com/example/agency/pull/42","mergedAt":null,"mergeCommit":null,"mergeable":"CONFLICTING"}
JSON
`,
		)
		await chmod(join(root, "bin", "gh"), 0o755)

		const applied = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
			),
		)
		expect(applied.changes).toContainEqual(
			expect.objectContaining({ kind: "record-pr", target: "task:example" }),
		)
		expect(applied.changes.some((change) => change.kind === "mark-done")).toBe(
			false,
		)
		const task = await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) => service.show("example", root)),
			),
		)
		expect(task.data).toMatchObject({
			status: "open",
			pr: { state: "open", merged: false, mergeable: false },
		})
	})

	test("rejects a concurrent target change before recording a pull request", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "concurrent",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/example",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await git(
			["remote", "set-url", "origin", "git@github.com:example/agency.git"],
			join(root, "repos/agency"),
		)
		const taskPath = join(root, "tasks/concurrent/TASK.md")
		await Bun.write(
			join(root, "bin", "gh"),
			`#!/bin/sh
printf '\nConcurrent edit.\n' >> ${JSON.stringify(taskPath)}
cat <<'JSON'
[{"number":42,"state":"MERGED","title":"Ship","isDraft":false,"headRefName":"feat/example","baseRefName":"main","headRepository":{"nameWithOwner":"example/agency"},"url":"https://github.com/example/agency/pull/42","mergedAt":"2100-01-01T00:00:00Z","mergeCommit":{"oid":"abc"},"mergeable":"MERGEABLE"}]
JSON
`,
		)
		await chmod(join(root, "bin", "gh"), 0o755)

		const failure = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
				Effect.flip,
			),
		)
		expect(failure).toMatchObject({
			_tag: "RevisionConflictError",
			message: expect.stringContaining("Revision conflict"),
		})
		const content = await Bun.file(taskPath).text()
		expect(content).toContain("Concurrent edit.")
		expect(content).not.toContain("provider: github")

		await Bun.write(join(root, ".agency-graph-mutation.lock"), "busy")
		const transactionFailure = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
				Effect.flip,
			),
		)
		expect(transactionFailure).toMatchObject({
			_tag: "SyncError",
			message: expect.stringContaining("graph mutation is in progress"),
		})
	})

	test("queries and records a configured delivery provider", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "custom",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/custom",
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
					service.materialize("custom", undefined, root),
				),
			),
		)
		await git(
			[
				"remote",
				"set-url",
				"origin",
				"https://forge.example/example/agency.git",
			],
			join(root, "repos/agency"),
		)
		const callPath = join(root, "query-call.json")
		const record = {
			provider: "forge",
			repository: "example/agency",
			identifier: "17",
			url: "https://forge.example/example/agency/pulls/17",
			state: "open",
			draft: false,
			merged: false,
		} as const
		await Bun.write(
			join(root, "bin", "deliver"),
			`#!/usr/bin/env bun
await Bun.write(${JSON.stringify(callPath)}, JSON.stringify({ args: Bun.argv.slice(2), base: process.env.DELIVERY_BASE }))
process.stdout.write(${JSON.stringify(JSON.stringify(record))})
`,
		)
		await chmod(join(root, "bin", "deliver"), 0o755)
		await Bun.write(
			join(root, "agency.json"),
			JSON.stringify({
				version: 2,
				delivery: {
					provider: "forge",
					createCommand: ["deliver", "create"],
					queryCommand: ["deliver", "query", "{repository}", "{branch}"],
					environment: { DELIVERY_BASE: "{base}" },
				},
			}),
		)

		const result = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
			),
		)
		expect(result.changes).toContainEqual(
			expect.objectContaining({ kind: "record-pr", target: "task:custom" }),
		)
		expect(await Bun.file(callPath).json()).toEqual({
			args: ["query", "example/agency", "feat/custom"],
			base: "main",
		})
		const task = await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) => service.show("custom", root)),
			),
		)
		expect("pr" in task.data && task.data.pr).toEqual(record)
	})

	test("marks working execution done after merge", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "working",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/example",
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
					service.materialize("working", undefined, root),
				),
			),
		)
		await git(
			["remote", "set-url", "origin", "git@github.com:example/agency.git"],
			join(root, "repos/agency"),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.setStatus("working", "working", root),
				),
			),
		)

		const synced = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
			),
		)
		expect(synced.changes.map((change) => change.kind)).toContain("mark-done")
		expect(
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) => service.show("working", root)),
				),
			),
		).toMatchObject({
			data: { status: "done" },
		})
	})

	test("materializes missing workspaces but leaves branch conflicts unresolved", async () => {
		await Bun.write(join(root, "bin", "gh"), "#!/bin/sh\nprintf '[]\\n'\n")
		await chmod(join(root, "bin", "gh"), 0o755)
		for (const [id, branch] of [
			["missing", "feat/missing"],
			["conflict", "feat/conflict"],
		] as const) {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{ id, ticketUrl: null, repo: "agency", branch, base: "main" },
							root,
						),
					),
				),
			)
		}
		const repository = join(root, "repos/agency")
		await git(["branch", "feat/conflict", "main"], repository)
		await git(
			["worktree", "add", join(root, "external-conflict"), "feat/conflict"],
			repository,
		)

		const observed = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) => service.reconcile({ cwd: root })),
			),
		)
		expect(observed.changes).toContainEqual(
			expect.objectContaining({
				kind: "materialize-workspace",
				target: "task:missing",
				status: "planned",
			}),
		)
		expect(observed.unresolved).toContainEqual(
			expect.objectContaining({
				kind: "branch-conflict",
				target: "task:conflict",
			}),
		)
		expect(
			await Bun.file(
				join(root, "tasks/missing/code/agency/README.md"),
			).exists(),
		).toBe(false)

		const applied = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
			),
		)
		expect(applied.changes).toContainEqual(
			expect.objectContaining({
				kind: "materialize-workspace",
				target: "task:missing",
				status: "applied",
			}),
		)
		expect(
			applied.executions.find((item) => item.target === "task:missing")
				?.checkouts[0],
		).toMatchObject({ exists: true, registered: true, dirty: false })
		expect(
			await Bun.file(join(root, "tasks/missing/code/agency/README.md")).text(),
		).toBe("example\n")
		expect(
			await Bun.file(
				join(root, "tasks/conflict/code/agency/README.md"),
			).exists(),
		).toBe(false)
	})

	test("reconciles a recorded merged PR without materializing an absent checkout", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "recorded-merged",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/example",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await git(
			["remote", "set-url", "origin", "git@github.com:example/agency.git"],
			join(root, "repos/agency"),
		)
		await runTestEffect(
			PullRequestService.pipe(
				Effect.flatMap((service) =>
					service.setUrl(
						"recorded-merged",
						undefined,
						"https://github.com/example/agency/pull/42",
						root,
					),
				),
			),
		)

		const applied = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({
						cwd: root,
						apply: true,
						taskId: "recorded-merged",
					}),
				),
			),
		)
		expect(applied.changes.map((change) => change.kind)).toEqual([
			"record-pr",
			"mark-done",
		])
		expect(applied.executions[0]?.checkouts).toEqual([])
		expect(
			await Bun.file(join(root, "tasks/recorded-merged/code/agency")).exists(),
		).toBe(false)
	})

	test("reports malformed successful GitHub responses", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "malformed-detail",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/example",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await runTestEffect(
			PullRequestService.pipe(
				Effect.flatMap((service) =>
					service.setUrl(
						"malformed-detail",
						undefined,
						"https://github.com/example/agency/pull/42",
						root,
					),
				),
			),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "malformed-list",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/malformed-list",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await Bun.write(join(root, "bin", "gh"), "#!/bin/sh\nprintf '{}\\n'\n")
		await chmod(join(root, "bin", "gh"), 0o755)

		const result = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, taskId: "malformed-detail" }),
				),
			),
		)
		expect(result.warnings).toContainEqual({
			kind: "pr-provider-invalid-output",
			target: "task:malformed-detail",
			message: expect.stringContaining(
				"GitHub CLI did not return a valid pull request",
			),
		})
		expect(result.executions[0]?.pr).toMatchObject({
			url: "https://github.com/example/agency/pull/42",
			state: "open",
		})

		const listResult = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, taskId: "malformed-list" }),
				),
			),
		)
		expect(listResult.warnings).toContainEqual({
			kind: "pr-provider-invalid-output",
			target: "task:malformed-list",
			message: expect.stringContaining(
				"GitHub CLI did not return a valid pull request list",
			),
		})
	})

	test("reconciles a uniquely discovered merged PR without materializing", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "discovered-merged",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/example",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await git(
			["remote", "set-url", "origin", "git@github.com:example/agency.git"],
			join(root, "repos/agency"),
		)

		const applied = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({
						cwd: root,
						apply: true,
						taskId: "discovered-merged",
					}),
				),
			),
		)
		expect(applied.changes.map((change) => change.kind)).toEqual([
			"record-pr",
			"mark-done",
		])
		expect(applied.executions[0]?.checkouts).toEqual([])
		expect(
			await Bun.file(
				join(root, "tasks/discovered-merged/code/agency"),
			).exists(),
		).toBe(false)
	})

	test("materializes when discovered PR evidence is ambiguous", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "ambiguous",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/example",
							base: "main",
						},
						root,
					),
				),
			),
		)
		const gh = await Bun.file(join(root, "bin", "gh")).text()
		await Bun.write(
			join(root, "bin", "gh"),
			gh
				.replace('[{"number":42', '[{"number":42')
				.replace(
					"]\nJSON\n",
					`,{\"number\":43,\"state\":\"MERGED\",\"title\":\"Ship again\",\"isDraft\":false,\"headRefName\":\"feat/example\",\"baseRefName\":\"main\",\"headRepository\":{\"nameWithOwner\":\"example/agency\"},\"url\":\"https://github.com/example/agency/pull/43\",\"mergedAt\":\"2100-01-01T00:00:00Z\",\"mergeCommit\":{\"oid\":\"def\"},\"mergeable\":\"MERGEABLE\"}]\nJSON\n`,
				),
		)

		const applied = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({
						cwd: root,
						apply: true,
						taskId: "ambiguous",
					}),
				),
			),
		)
		expect(applied.unresolved).toContainEqual(
			expect.objectContaining({ kind: "multiple-prs" }),
		)
		expect(applied.changes).toContainEqual(
			expect.objectContaining({ kind: "materialize-workspace" }),
		)
		expect(
			await Bun.file(
				join(root, "tasks/ambiguous/code/agency/README.md"),
			).text(),
		).toBe("example\n")
	})

	test("leaves a missing checkout registration unresolved", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "stale",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/stale",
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
		await rm(workspace.writablePath!, { recursive: true, force: true })

		const observed = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) => service.reconcile({ cwd: root })),
			),
		)
		expect(observed.changes).toEqual([])
		expect(observed.unresolved).toContainEqual(
			expect.objectContaining({
				kind: "stale-registration",
				target: "task:stale",
			}),
		)

		const applied = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
			),
		)
		expect(applied.changes).toEqual([])
		expect(
			await Bun.file(join(workspace.writablePath!, "README.md")).exists(),
		).toBe(false)
	})

	test("does not trust a recorded PR from another repository", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "example",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/example",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await runTestEffect(
			PullRequestService.pipe(
				Effect.flatMap((service) =>
					service.setUrl(
						"example",
						undefined,
						"https://github.com/other/repository/pull/42",
						root,
					),
				),
			),
		)

		const applied = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
			),
		)
		expect(applied.unresolved).toContainEqual(
			expect.objectContaining({
				kind: "pr-repository-conflict",
				target: "task:example",
			}),
		)
		expect(applied.changes.some((change) => change.kind === "mark-done")).toBe(
			false,
		)
		const task = await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) => service.show("example", root)),
			),
		)
		expect(task.data).toMatchObject({ status: "open" })
	})

	test("reconciles a merged upstream PR whose head is the writable fork", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "forked",
							ticketUrl: null,
							repo: "agency",
							branch: "task/polish-readme",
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
					service.materialize("forked", undefined, root),
				),
			),
		)
		await git(
			["remote", "set-url", "origin", "git@github.com:markjaquith/Pasted.git"],
			join(root, "repos/agency"),
		)
		await runTestEffect(
			PullRequestService.pipe(
				Effect.flatMap((service) =>
					service.setUrl(
						"forked",
						undefined,
						"https://github.com/getpasted/pasted/pull/17",
						root,
					),
				),
			),
		)
		await Bun.write(
			join(root, "bin", "gh"),
			`#!/bin/sh
cat <<'JSON'
{"number":17,"state":"MERGED","title":"Polish README","isDraft":false,"headRefName":"task/polish-readme","baseRefName":"main","headRepository":{"nameWithOwner":"markjaquith/Pasted"},"baseRepository":{"nameWithOwner":"getpasted/pasted"},"url":"https://github.com/getpasted/pasted/pull/17","mergedAt":"2026-08-11T00:00:00Z","mergeCommit":{"oid":"241d45da1115ef685c91a5e6882d118c16801550"},"mergeable":"UNKNOWN"}
JSON
`,
		)
		await chmod(join(root, "bin", "gh"), 0o755)

		const applied = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) =>
					service.reconcile({ cwd: root, apply: true }),
				),
			),
		)
		expect(
			applied.unresolved.filter((notice) => notice.target === "task:forked"),
		).toEqual([])
		expect(applied.changes.map((change) => change.kind)).toEqual([
			"record-pr",
			"mark-done",
		])
		const task = await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) => service.show("forked", root)),
			),
		)
		expect(task.data).toMatchObject({
			status: "done",
			pr: {
				repository: "getpasted/pasted",
				headRepository: "markjaquith/Pasted",
				headBranch: "task/polish-readme",
				baseRepository: "getpasted/pasted",
				baseBranch: "main",
				state: "merged",
				merged: true,
			},
		})
	})

	describe("recorded PR head and base changes", () => {
		const createRecorded = async (
			id: string,
			branch: string,
			base: string,
			options: { readonly materialize?: boolean } = {},
		) => {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{ id, ticketUrl: null, repo: "agency", branch, base },
							root,
						),
					),
				),
			)
			if (options.materialize)
				await runTestEffect(
					WorktreeService.pipe(
						Effect.flatMap((service) =>
							service.materialize(id, undefined, root),
						),
					),
				)
			await git(
				["remote", "set-url", "origin", "git@github.com:example/agency.git"],
				join(root, "repos/agency"),
			)
			await runTestEffect(
				PullRequestService.pipe(
					Effect.flatMap((service) =>
						service.setUrl(
							id,
							undefined,
							"https://github.com/example/agency/pull/42",
							root,
						),
					),
				),
			)
		}
		const stubPullRequest = async (
			head: string,
			base: string,
			state: "OPEN" | "MERGED" = "OPEN",
		) => {
			await Bun.write(
				join(root, "bin", "gh"),
				`#!/bin/sh
cat <<'JSON'
{"number":42,"state":"${state}","title":"Ship","isDraft":false,"headRefName":"${head}","baseRefName":"${base}","headRepository":{"nameWithOwner":"example/agency"},"url":"https://github.com/example/agency/pull/42","mergedAt":${state === "MERGED" ? '"2100-01-01T00:00:00Z"' : "null"},"mergeCommit":null,"mergeable":"MERGEABLE"}
JSON
`,
			)
			await chmod(join(root, "bin", "gh"), 0o755)
		}
		const reconcile = (apply: boolean, taskId: string) =>
			runTestEffect(
				SyncService.pipe(
					Effect.flatMap((service) =>
						service.reconcile({
							cwd: root,
							apply,
							taskId,
						}),
					),
				),
			)
		const show = (id: string) =>
			runTestEffect(
				TaskService.pipe(Effect.flatMap((service) => service.show(id, root))),
			)
		const output = async (args: string[], cwd: string) => {
			const process = Bun.spawn(["git", ...args], {
				cwd,
				stdout: "pipe",
				stderr: "pipe",
			})
			await process.exited
			return (await new Response(process.stdout).text()).trim()
		}

		beforeEach(async () => {
			const repository = join(root, "repos/agency")
			await git(["branch", "task/parent", "main"], repository)
			await git(["branch", "task/parent", "main"], join(root, "source"))
		})

		test("adopts a stacked PR retargeted to its parent's base", async () => {
			await createRecorded("child", "task/child", "task/parent", {
				materialize: true,
			})
			await stubPullRequest("task/child", "main")
			const before = await show("child")

			const planned = await reconcile(false, "child")
			expect(planned.unresolved).toEqual([])
			expect(planned.changes).toContainEqual(
				expect.objectContaining({
					kind: "adopt-pr-base",
					target: "task:child",
					status: "planned",
				}),
			)
			expect((await show("child")).revision).toBe(before.revision)

			const applied = await reconcile(true, "child")
			expect(applied.unresolved).toEqual([])
			expect(applied.changes.map((change) => change.kind)).toEqual([
				"adopt-pr-base",
				"record-pr",
			])
			expect(applied.executions[0]).toMatchObject({
				branch: "task/child",
				base: "main",
			})
			expect((await show("child")).data).toMatchObject({
				branch: "task/child",
				base: "main",
				status: "open",
				pr: { headBranch: "task/child", baseBranch: "main" },
			})

			const repeated = await reconcile(true, "child")
			expect(repeated.changes).toEqual([])
			expect(repeated.unresolved).toEqual([])
		})

		test("marks a merged retargeted PR done", async () => {
			await createRecorded("merged-child", "task/child", "task/parent")
			await stubPullRequest("task/child", "main", "MERGED")

			const applied = await reconcile(true, "merged-child")
			expect(applied.unresolved).toEqual([])
			expect(applied.changes.map((change) => change.kind)).toEqual([
				"adopt-pr-base",
				"record-pr",
				"mark-done",
			])
			expect((await show("merged-child")).data).toMatchObject({
				base: "main",
				status: "done",
			})
		})

		test("adopts a renamed PR head and renames the local branch", async () => {
			await createRecorded("renamed", "task/old-name", "main", {
				materialize: true,
			})
			await stubPullRequest("task/new-name", "main")
			const repository = join(root, "repos/agency")
			const checkout = join(root, "tasks/renamed/code/agency")

			const planned = await reconcile(false, "renamed")
			expect(planned.unresolved).toEqual([])
			expect(planned.changes).toContainEqual(
				expect.objectContaining({ kind: "adopt-pr-branch", status: "planned" }),
			)
			expect(await output(["symbolic-ref", "--short", "HEAD"], checkout)).toBe(
				"task/old-name",
			)

			const applied = await reconcile(true, "renamed")
			expect(applied.unresolved).toEqual([])
			expect(applied.changes.map((change) => change.kind)).toEqual([
				"adopt-pr-branch",
				"record-pr",
			])
			expect(applied.executions[0]?.checkouts[0]).toMatchObject({
				requestedRef: "task/new-name",
				branch: "task/new-name",
			})
			expect((await show("renamed")).data).toMatchObject({
				branch: "task/new-name",
				base: "main",
			})
			expect(await output(["symbolic-ref", "--short", "HEAD"], checkout)).toBe(
				"task/new-name",
			)
			expect(
				await output(["branch", "--list", "task/old-name"], repository),
			).toBe("")

			const repeated = await reconcile(true, "renamed")
			expect(repeated.changes).toEqual([])
			expect(repeated.unresolved).toEqual([])
		})

		test("does not overwrite an existing local branch for a renamed head", async () => {
			await createRecorded("collision", "task/old-name", "main", {
				materialize: true,
			})
			await git(["branch", "task/new-name", "main"], join(root, "repos/agency"))
			await stubPullRequest("task/new-name", "main")

			const applied = await reconcile(true, "collision")
			expect(applied.unresolved).toEqual([
				expect.objectContaining({
					kind: "pr-branch-conflict",
					target: "task:collision",
				}),
			])
			expect(
				applied.changes.some((change) => change.kind === "adopt-pr-branch"),
			).toBe(false)
			expect((await show("collision")).data).toMatchObject({
				branch: "task/old-name",
			})
		})

		test("does not adopt a head owned by other work", async () => {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{
								id: "owner",
								ticketUrl: null,
								repo: "agency",
								branch: "task/taken",
								base: "main",
							},
							root,
						),
					),
				),
			)
			await createRecorded("claimant", "task/mine", "main")
			await stubPullRequest("task/taken", "main", "MERGED")
			const applied = await reconcile(true, "claimant")
			expect(applied.unresolved).toEqual([
				expect.objectContaining({
					kind: "pr-branch-conflict",
					target: "task:claimant",
					message: "Recorded PR head 'task/taken' is declared by 'task:owner'",
				}),
			])
			expect(
				applied.changes.some((change) => change.kind === "mark-done"),
			).toBe(false)
			expect((await show("claimant")).data).toMatchObject({
				branch: "task/mine",
				status: "open",
			})
		})
	})

	test("leaves non-PR completion unchanged when a matching PR is discoverable", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "non-pr",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/example",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.setStatus("non-pr", "done", root, {
						summary: "Investigation completed without changes.",
					}),
				),
			),
		)

		for (let attempt = 0; attempt < 2; attempt += 1) {
			const applied = await runTestEffect(
				SyncService.pipe(
					Effect.flatMap((service) =>
						service.reconcile({ cwd: root, apply: true }),
					),
				),
			)
			expect(
				applied.changes.some(
					(change) =>
						change.kind === "record-pr" ||
						change.kind === "mark-done" ||
						change.kind === "materialize-workspace",
				),
			).toBe(false)
			expect(applied.executions[0]?.checkouts).toEqual([])
		}
		expect(
			await Bun.file(join(root, "tasks/non-pr/code/agency")).exists(),
		).toBe(false)

		const task = await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) => service.show("non-pr", root)),
			),
		)
		expect(task.data).toMatchObject({
			status: "done",
			pr: null,
			completion: {
				mode: "non-pr",
				summary: "Investigation completed without changes.",
			},
		})
		expect(
			await runTestEffect(
				WorkbaseService.pipe(
					Effect.flatMap((service) => service.validate(root)),
				),
			),
		).toMatchObject({ valid: true, issues: [] })
	})

	test("reads each repository workspace inventory once", async () => {
		for (const id of ["first", "second"]) {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{
								id,
								ticketUrl: null,
								repo: "agency",
								branch: `feat/${id}`,
								base: "main",
							},
							root,
						),
					),
				),
			)
			await runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) => service.materialize(id, undefined, root)),
				),
			)
		}

		const callsPath = join(root, "workspace-list-calls")
		const realGit = Bun.which("git")!
		const gitWrapper = join(root, "bin", "git")
		await Bun.write(
			gitWrapper,
			`#!/bin/sh
case "$*" in
*"worktree list --porcelain -z"*) printf 'call\\n' >> ${JSON.stringify(callsPath)} ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`,
		)
		await chmod(gitWrapper, 0o755)

		await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) => service.reconcile({ cwd: root })),
			),
		)
		expect((await Bun.file(callsPath).text()).trim().split("\n")).toHaveLength(
			1,
		)
	})

	test("reuses documents parsed during validation", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "single-read",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/single-read",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.setStatus("single-read", "done", root, {
						summary: "Completed without a pull request",
					}),
				),
			),
		)
		const taskPath = join(root, "tasks/single-read/TASK.md")
		const taskContent = await Bun.file(taskPath).text()
		const originalFile = Bun.file
		let reads = 0
		const fileSpy = spyOn(Bun, "file").mockImplementation(((path: string) => {
			if (path === taskPath) reads += 1
			return path === taskPath ? new Blob([taskContent]) : originalFile(path)
		}) as typeof Bun.file)

		try {
			await runTestEffect(
				SyncService.pipe(
					Effect.flatMap((service) => service.reconcile({ cwd: root })),
				),
			)
		} finally {
			fileSpy.mockRestore()
		}

		expect(reads).toBe(1)
	})

	test("queries pull request providers concurrently", async () => {
		for (const id of ["first", "second", "third"]) {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{
								id,
								ticketUrl: null,
								repo: "agency",
								branch: `feat/${id}`,
								base: "main",
							},
							root,
						),
					),
				),
			)
		}

		const barrier = join(root, "query-barrier")
		await mkdir(barrier)
		await Bun.write(
			join(root, "bin", "gh"),
			`#!/bin/sh
branch=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--head" ]; then branch="$2"; break; fi
  shift
done
id="\${branch##*/}"
touch ${JSON.stringify(barrier)}/"\${id}"
attempt=0
while [ "$attempt" -lt 200 ]; do
  set -- ${JSON.stringify(barrier)}/*
  if [ -e "$1" ] && [ "$#" -ge 3 ]; then printf '[]\\n'; exit 0; fi
  attempt=$((attempt + 1))
  sleep 0.01
done
echo "provider queries were serialized" >&2
exit 9
`,
		)
		await chmod(join(root, "bin", "gh"), 0o755)

		const result = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) => service.reconcile({ cwd: root })),
			),
		)
		expect(
			result.warnings.filter(
				(warning) => warning.kind === "pr-discovery-unavailable",
			),
		).toEqual([])
	})

	test("inspects workspace dirtiness concurrently", async () => {
		for (const id of ["first", "second", "third"]) {
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create(
							{
								id,
								ticketUrl: null,
								repo: "agency",
								branch: `feat/${id}`,
								base: "main",
							},
							root,
						),
					),
				),
			)
			await runTestEffect(
				WorktreeService.pipe(
					Effect.flatMap((service) => service.materialize(id, undefined, root)),
				),
			)
		}

		const barrier = join(root, "status-barrier")
		await mkdir(barrier)
		const realGit = Bun.which("git")!
		await Bun.write(
			join(root, "bin", "git"),
			`#!/bin/sh
case "$*" in
*" status --porcelain"*)
  workspace=""
  previous=""
  for argument in "$@"; do
    if [ "$previous" = "-C" ]; then workspace="$argument"; fi
    previous="$argument"
  done
  id="$(basename "$(dirname "$(dirname "$workspace")")")"
  touch ${JSON.stringify(barrier)}/"$id"
  attempt=0
  while [ "$attempt" -lt 200 ]; do
    set -- ${JSON.stringify(barrier)}/*
    if [ -e "$1" ] && [ "$#" -ge 3 ]; then exec ${JSON.stringify(realGit)} -C "$workspace" status --porcelain; fi
    attempt=$((attempt + 1))
    sleep 0.01
  done
  echo "workspace inspections were serialized" >&2
  exit 9
  ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`,
		)
		await chmod(join(root, "bin", "git"), 0o755)

		const result = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) => service.reconcile({ cwd: root })),
			),
		)
		expect(
			result.warnings.filter(
				(warning) => warning.kind === "status-inspection-failed",
			),
		).toEqual([])
	})

	test("queries review sources with one ls-remote per remote", async () => {
		const source = join(root, "source")
		for (const id of ["first", "second", "third"]) {
			const ref = `review-${id}`
			await git(["branch", ref, "main"], source)
			const review = await runTestEffect(
				ReviewService.pipe(
					Effect.flatMap((service) => service.resolve("agency", { ref }, root)),
				),
			)
			await runTestEffect(
				TaskService.pipe(
					Effect.flatMap((service) =>
						service.create({ id, ticketUrl: null, review }, root),
					),
				),
			)
		}

		const log = join(root, "ls-remote.log")
		const realGit = Bun.which("git")!
		await Bun.write(
			join(root, "bin", "git"),
			`#!/bin/sh
case "$*" in
*"ls-remote"*)
  echo "$*" >> ${JSON.stringify(log)}
  shift 2
  for ref in "$@"; do
    printf '%s\\trefs/heads/x%s\\n' 'ffffffffffffffffffffffffffffffffffffffff' "$ref"
    printf '%s\\trefs/heads/%s\\n' '0123456789012345678901234567890123456789' "$ref"
  done
  printf '%s\\trefs/heads/unrelated\\n' 'ffffffffffffffffffffffffffffffffffffffff'
  ;;
*) exec ${JSON.stringify(realGit)} "$@" ;;
esac
`,
		)
		await chmod(join(root, "bin", "git"), 0o755)

		const result = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) => service.reconcile({ cwd: root })),
			),
		)
		expect(
			result.warnings.filter(
				(warning) => warning.kind === "review-source-unavailable",
			),
		).toEqual([])
		const calls = (await Bun.file(log).text()).trim().split("\n")
		expect(calls).toHaveLength(1)
		expect(calls[0]).toContain("review-first")
		expect(calls[0]).toContain("review-second")
		expect(calls[0]).toContain("review-third")
		expect(
			result.executions
				.filter((execution) => execution.review)
				.map((execution) => execution.review?.sourceCommit),
		).toEqual(Array(3).fill("0123456789012345678901234567890123456789"))
	})

	test("keeps pull request query failures concise", async () => {
		await runTestEffect(
			TaskService.pipe(
				Effect.flatMap((service) =>
					service.create(
						{
							id: "unavailable",
							ticketUrl: null,
							repo: "agency",
							branch: "feat/unavailable",
							base: "main",
						},
						root,
					),
				),
			),
		)
		await Bun.write(
			join(root, "bin", "gh"),
			`#!/bin/sh
echo "Unknown JSON field: unsupported" >&2
echo "Available fields:" >&2
echo "  additions" >&2
exit 1
`,
		)
		await chmod(join(root, "bin", "gh"), 0o755)

		const result = await runTestEffect(
			SyncService.pipe(
				Effect.flatMap((service) => service.reconcile({ cwd: root })),
			),
		)
		expect(result.warnings).toContainEqual({
			kind: "pr-discovery-unavailable",
			target: "task:unavailable",
			message: "Unknown JSON field: unsupported",
		})
	})
})
