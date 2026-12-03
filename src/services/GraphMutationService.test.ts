import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { Effect } from "effect"
import { cleanupTempDir, createTempDir, runTestEffect } from "../test-utils"
import { EpicService } from "./EpicService"
import { GraphMutationService } from "./GraphMutationService"
import { PhaseService } from "./PhaseService"
import { TaskService } from "./TaskService"
import {
	formatMarkdownDocument,
	parseFrontmatter,
} from "../workbase/frontmatter"

describe("GraphMutationService", () => {
	let root: string

	beforeEach(async () => {
		root = await createTempDir()
		await Bun.write(join(root, "agency.json"), '{"version":2}\n')
		await mkdir(join(root, "repos/agency"), { recursive: true })
		await mkdir(join(root, "repos/docs"), { recursive: true })
		await runTestEffect(
			Effect.gen(function* () {
				const epics = yield* EpicService
				const tasks = yield* TaskService
				const phases = yield* PhaseService
				yield* epics.create(
					"first-epic",
					"https://example.com/first",
					[{ repo: "agency", ref: "main" }],
					root,
				)
				yield* epics.create(
					"second-epic",
					"https://example.com/second",
					[{ repo: "agency", ref: "main" }],
					root,
				)
				for (const id of ["alpha", "beta", "gamma"]) {
					yield* tasks.create(
						{
							id,
							ticketUrl: null,
							epic: "first-epic",
							repo: "agency",
							branch: `task/${id}`,
							base: "main",
						},
						root,
					)
				}
				yield* tasks.create(
					{
						id: "multi",
						ticketUrl: "https://example.com/multi",
						multiPhase: true,
					},
					root,
				)
				yield* phases.create(
					{
						taskId: "multi",
						id: "build",
						repo: "agency",
						branch: "task/multi-build",
						base: "main",
					},
					root,
				)
				yield* phases.create(
					{
						taskId: "multi",
						id: "ship",
						repo: "agency",
						branch: "task/multi-ship",
						base: "main",
					},
					root,
				)
			}),
		)
	})

	afterEach(async () => cleanupTempDir(root))

	test("updates descriptions, tickets, repositories, and execution metadata", async () => {
		const output = await runTestEffect(
			Effect.gen(function* () {
				const mutations = yield* GraphMutationService
				yield* mutations.updateEpic(
					"first-epic",
					{
						description: "Updated epic",
						ticketUrl: "https://example.com/revised",
						repos: [{ repo: "docs", ref: "trunk" }],
					},
					root,
				)
				yield* mutations.updateTask(
					"alpha",
					{
						description: "Updated task",
						ticketUrl: "https://example.com/alpha",
						repos: [{ repo: "docs", ref: "main" }],
						branch: "feature/alpha",
						base: "develop",
						pr: "https://github.com/example/agency/pull/12",
					},
					root,
				)
				return yield* mutations.updatePhase(
					"multi",
					"build",
					{
						description: "Updated phase",
						repo: "docs",
						branch: "feature/build",
						base: "develop",
					},
					root,
				)
			}),
		)

		expect(output).toMatchObject({
			operation: "phase.update",
			changed: true,
			validation: { valid: true },
		})
		await runTestEffect(
			Effect.gen(function* () {
				const epics = yield* EpicService
				const tasks = yield* TaskService
				const phases = yield* PhaseService
				expect((yield* epics.show("first-epic", root)).data).toMatchObject({
					description: "Updated epic",
					ticketUrl: "https://example.com/revised",
					repos: [{ repo: "docs", ref: "trunk" }],
				})
				expect((yield* tasks.show("alpha", root)).data).toMatchObject({
					description: "Updated task",
					ticketUrl: "https://example.com/alpha",
					repos: [{ repo: "docs", ref: "main" }],
					branch: "feature/alpha",
					base: "develop",
					pr: "https://github.com/example/agency/pull/12",
				})
				expect((yield* phases.show("multi", "build", root)).data).toMatchObject(
					{
						description: "Updated phase",
						repo: "docs",
						branch: "feature/build",
						base: "develop",
					},
				)
			}),
		)
	})

	test("sets and clears pull request metadata with materialized code", async () => {
		await mkdir(join(root, "tasks/alpha/code/agency"), { recursive: true })
		await mkdir(join(root, "tasks/multi/phases/build/code/agency"), {
			recursive: true,
		})
		const taskPr = "https://github.com/example/agency/pull/12"
		const phasePr = "https://github.com/example/agency/pull/13"

		await runTestEffect(
			Effect.gen(function* () {
				const mutations = yield* GraphMutationService
				yield* mutations.updateTask("alpha", { pr: taskPr }, root)
				yield* mutations.updatePhase("multi", "build", { pr: phasePr }, root)
				const tasks = yield* TaskService
				const phases = yield* PhaseService
				expect((yield* tasks.show("alpha", root)).data).toMatchObject({
					pr: taskPr,
				})
				expect((yield* phases.show("multi", "build", root)).data.pr).toBe(
					phasePr,
				)

				yield* mutations.updateTask("alpha", { pr: null }, root)
				yield* mutations.updatePhase("multi", "build", { pr: null }, root)
				expect((yield* tasks.show("alpha", root)).data).toMatchObject({
					pr: null,
				})
				expect((yield* phases.show("multi", "build", root)).data.pr).toBeNull()
			}),
		)
	})

	test("rejects checkout topology updates with materialized code", async () => {
		await mkdir(join(root, "tasks/alpha/code/agency"), { recursive: true })
		await mkdir(join(root, "tasks/multi/phases/build/code/agency"), {
			recursive: true,
		})
		const topologyUpdates = [
			{ repo: "docs" },
			{ repos: [{ repo: "docs", ref: "main" }] },
			{ base: "develop" },
		]

		for (const updates of topologyUpdates) {
			await expect(
				runTestEffect(
					Effect.gen(function* () {
						return yield* (yield* GraphMutationService).updateTask(
							"alpha",
							updates,
							root,
						)
					}),
				),
			).rejects.toThrow("materialized code")
			await expect(
				runTestEffect(
					Effect.gen(function* () {
						return yield* (yield* GraphMutationService).updatePhase(
							"multi",
							"build",
							updates,
							root,
						)
					}),
				),
			).rejects.toThrow("materialized code")
		}
	})

	test("records rebased bases with an appended base history", async () => {
		const record = await runTestEffect(
			Effect.gen(function* () {
				const mutations = yield* GraphMutationService
				const phases = yield* PhaseService
				const first = yield* phases.show("multi", "build", root)
				yield* mutations.recordRebasedBase(
					{ taskId: "multi", phaseId: "build" },
					"develop",
					"first",
					first.revision,
					root,
				)
				const second = yield* phases.show("multi", "build", root)
				yield* mutations.recordRebasedBase(
					{ taskId: "multi", phaseId: "build" },
					"release",
					"second",
					second.revision,
					root,
				)
				return yield* phases.show("multi", "build", root)
			}),
		)
		expect(record.data.base).toBe("release")
		expect(record.content).toContain("## Base History\n\n- first\n- second\n")
		expect(record.content.match(/## Base History/g)).toHaveLength(1)
	})

	describe("base changes with a materialized Git checkout", () => {
		const git = (cwd: string, ...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd,
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.com",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.com",
				},
			})
			if (result.exitCode !== 0)
				throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
			return result.stdout.toString().trim()
		}
		const commit = (cwd: string, file: string) => {
			Bun.spawnSync(["sh", "-c", `echo ${file} > ${file}`], { cwd })
			git(cwd, "add", file)
			git(cwd, "commit", "-q", "-m", file)
		}
		let checkout: string

		beforeEach(async () => {
			checkout = join(root, "tasks/alpha/code/agency")
			await mkdir(checkout, { recursive: true })
			git(checkout, "init", "-q", "-b", "main")
			commit(checkout, "root.txt")
			git(checkout, "checkout", "-q", "-b", "stacked")
			commit(checkout, "stacked.txt")
			git(checkout, "checkout", "-q", "-b", "task/alpha")
			commit(checkout, "alpha.txt")
			git(checkout, "checkout", "-q", "main")
			commit(checkout, "upstream.txt")
			git(checkout, "checkout", "-q", "task/alpha")
			await runTestEffect(
				Effect.gen(function* () {
					yield* (yield* GraphMutationService).updateTask(
						"alpha",
						{ base: "stacked" },
						root,
					)
				}),
			)
		})

		const updateBase = (base: string) =>
			runTestEffect(
				Effect.gen(function* () {
					return yield* (yield* GraphMutationService).updateTask(
						"alpha",
						{ base },
						root,
					)
				}),
			)

		test("rejects a base while HEAD still contains the previous base", async () => {
			await expect(updateBase("main")).rejects.toThrow(
				"HEAD contains 'stacked'",
			)
		})

		test("rejects a base that shares no history with HEAD", async () => {
			git(checkout, "checkout", "-q", "--orphan", "unrelated")
			commit(checkout, "unrelated.txt")
			git(checkout, "checkout", "-q", "main")
			git(checkout, "branch", "-q", "-D", "task/alpha")
			git(checkout, "branch", "-q", "-m", "unrelated", "task/alpha")
			git(checkout, "checkout", "-q", "task/alpha")
			await expect(updateBase("main")).rejects.toThrow(
				"HEAD shares no history with 'main'",
			)
		})

		test("records a base that advanced after the branch was rebased onto it", async () => {
			git(checkout, "rebase", "-q", "--onto", "main", "stacked")
			git(checkout, "checkout", "-q", "main")
			commit(checkout, "later.txt")
			git(checkout, "checkout", "-q", "task/alpha")
			const output = await updateBase("main")
			expect(output).toMatchObject({ operation: "task.update", changed: true })
		})

		test("records a base that HEAD already descends from", async () => {
			git(checkout, "rebase", "-q", "--onto", "main", "stacked")
			const output = await updateBase("main")
			expect(output).toMatchObject({ operation: "task.update", changed: true })
			const task = await runTestEffect(
				Effect.gen(function* () {
					return yield* (yield* TaskService).show("alpha", root)
				}),
			)
			expect(task.data).toMatchObject({ base: "main" })
		})

		test("rejects a dirty checkout", async () => {
			git(checkout, "rebase", "-q", "--onto", "main", "stacked")
			await Bun.write(join(checkout, "alpha.txt"), "changed\n")
			await expect(updateBase("main")).rejects.toThrow("uncommitted changes")
		})

		test("rejects a checkout on another branch", async () => {
			git(checkout, "checkout", "-q", "main")
			await expect(updateBase("main")).rejects.toThrow(
				"not on declared branch 'task/alpha'",
			)
		})

		test("rejects a base that does not resolve", async () => {
			await expect(updateBase("missing")).rejects.toThrow(
				"resolves to a commit",
			)
		})
	})

	describe("branch changes with a materialized Git checkout", () => {
		const git = (cwd: string, ...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd,
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.com",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.com",
				},
			})
			if (result.exitCode !== 0)
				throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
			return result.stdout.toString().trim()
		}
		const branches = (cwd: string) =>
			git(cwd, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
				.split("\n")
				.sort()
		let checkout: string

		const initCheckout = (path: string, branch: string) => {
			git(path, "init", "-q", "-b", "main")
			Bun.spawnSync(["sh", "-c", "echo root > root.txt"], { cwd: path })
			git(path, "add", "root.txt")
			git(path, "commit", "-q", "-m", "root")
			git(path, "checkout", "-q", "-b", branch)
		}

		beforeEach(async () => {
			checkout = join(root, "tasks/alpha/code/agency")
			await mkdir(checkout, { recursive: true })
			initCheckout(checkout, "task/alpha")
		})

		const updateTask = (
			updates: Record<string, unknown>,
			ifRevision?: string,
		) =>
			runTestEffect(
				Effect.gen(function* () {
					return yield* (yield* GraphMutationService).updateTask(
						"alpha",
						updates,
						root,
						ifRevision,
					)
				}),
			)
		const recordedBranch = () =>
			runTestEffect(
				Effect.gen(function* () {
					const data = (yield* (yield* TaskService).show("alpha", root)).data
					return "branch" in data ? data.branch : null
				}),
			)

		test("renames the local branch, retargets its upstream, and records it", async () => {
			git(checkout, "config", "branch.task/alpha.remote", "origin")
			git(
				checkout,
				"config",
				"branch.task/alpha.merge",
				"refs/heads/task/alpha",
			)
			const output = await updateTask({ branch: "feature/alpha" })
			expect(output).toMatchObject({
				operation: "task.update",
				changed: true,
				branchRename: {
					from: "task/alpha",
					to: "feature/alpha",
					mode: "renamed",
					upstream: {
						remote: "origin",
						from: "refs/heads/task/alpha",
						to: "refs/heads/feature/alpha",
					},
				},
			})
			expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(
				"feature/alpha",
			)
			expect(branches(checkout)).toEqual(["feature/alpha", "main"])
			expect(git(checkout, "config", "branch.feature/alpha.merge")).toBe(
				"refs/heads/feature/alpha",
			)
			expect(await recordedBranch()).toBe("feature/alpha")
		})

		test("renames a branch whose name changes only in case", async () => {
			await updateTask({ branch: "feature/Alpha" })
			const output = await updateTask({ branch: "feature/alpha" })
			expect(output.branchRename).toMatchObject({ mode: "renamed" })
			expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(
				"feature/alpha",
			)
			expect(branches(checkout)).toEqual(["feature/alpha", "main"])
			expect(await recordedBranch()).toBe("feature/alpha")
		})

		test("records a branch that was already renamed in the checkout", async () => {
			git(checkout, "branch", "-m", "task/alpha", "renamed/alpha")
			const output = await updateTask({ branch: "renamed/alpha" })
			expect(output.branchRename).toMatchObject({
				from: "task/alpha",
				to: "renamed/alpha",
				mode: "recorded",
				upstream: null,
			})
			expect(await recordedBranch()).toBe("renamed/alpha")
		})

		test("refuses while a pull request is recorded unless it is cleared", async () => {
			await updateTask({ pr: "https://github.com/example/agency/pull/12" })
			await expect(updateTask({ branch: "feature/alpha" })).rejects.toThrow(
				"a pull request is recorded for branch 'task/alpha'",
			)
			expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(
				"task/alpha",
			)
			await updateTask({ branch: "feature/alpha", pr: null })
			expect(await recordedBranch()).toBe("feature/alpha")
		})

		test("refuses an existing target branch, another checked-out branch, or a combined base change", async () => {
			git(checkout, "branch", "taken")
			await expect(updateTask({ branch: "taken" })).rejects.toThrow(
				"branch 'taken' already exists",
			)
			await expect(
				updateTask({ branch: "feature/alpha", base: "develop" }),
			).rejects.toThrow("change its branch and base in separate updates")
			git(checkout, "checkout", "-q", "main")
			await expect(updateTask({ branch: "feature/alpha" })).rejects.toThrow(
				"not on declared branch 'task/alpha' or on 'feature/alpha'",
			)
			expect(await recordedBranch()).toBe("task/alpha")
		})

		test("reverts the Git rename when the document write is rejected", async () => {
			await expect(
				updateTask({ branch: "feature/alpha" }, "0".repeat(64)),
			).rejects.toThrow()
			expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(
				"task/alpha",
			)
			expect(branches(checkout)).toEqual(["main", "task/alpha"])
			expect(await recordedBranch()).toBe("task/alpha")
		})

		test("renames a materialized phase branch", async () => {
			const phaseCheckout = join(root, "tasks/multi/phases/build/code/agency")
			await mkdir(phaseCheckout, { recursive: true })
			initCheckout(phaseCheckout, "task/multi-build")
			const output = await runTestEffect(
				Effect.gen(function* () {
					return yield* (yield* GraphMutationService).updatePhase(
						"multi",
						"build",
						{ branch: "feature/build" },
						root,
					)
				}),
			)
			expect(output.branchRename).toMatchObject({ mode: "renamed" })
			expect(git(phaseCheckout, "symbolic-ref", "--short", "HEAD")).toBe(
				"feature/build",
			)
		})

		test("enforces an opt-in lowercase branch policy", async () => {
			await Bun.write(
				join(root, "agency.json"),
				JSON.stringify({ version: 2, branchPolicy: { lowercase: true } }),
			)
			await expect(updateTask({ branch: "Feature/Alpha" })).rejects.toThrow(
				"branches must be lowercase",
			)
			expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(
				"task/alpha",
			)
		})
	})

	test("preserves dependency order and rejects cycles", async () => {
		await runTestEffect(
			Effect.gen(function* () {
				const mutations = yield* GraphMutationService
				yield* mutations.mutateTaskDependency("add", "beta", "alpha", root)
				yield* mutations.mutateTaskDependency("add", "beta", "gamma", root)
				yield* mutations.mutateTaskDependency("remove", "beta", "alpha", root)
				yield* mutations.mutatePhaseDependency(
					"add",
					"multi",
					"ship",
					"build",
					root,
				)
			}),
		)
		await expect(
			runTestEffect(
				Effect.gen(function* () {
					return yield* (yield* GraphMutationService).mutateTaskDependency(
						"add",
						"gamma",
						"beta",
						root,
					)
				}),
			),
		).rejects.toThrow("dependency cycle")

		await expect(
			runTestEffect(
				Effect.gen(function* () {
					return yield* (yield* GraphMutationService).mutateTaskDependency(
						"add",
						"beta",
						"gamma",
						root,
					)
				}),
			),
		).rejects.toThrow("already depends")

		await runTestEffect(
			Effect.gen(function* () {
				const epics = yield* EpicService
				const tasks = yield* TaskService
				const declarations = (yield* epics.show("first-epic", root)).data.tasks
				expect(
					declarations.find((item) => item.id === "beta")?.dependsOn,
				).toEqual(["gamma"])
				expect((yield* tasks.show("multi", root)).data).toMatchObject({
					phases: [{ id: "build" }, { id: "ship", dependsOn: ["build"] }],
				})
			}),
		)
	})

	test("renames entities and rewrites every structured reference", async () => {
		await runTestEffect(
			Effect.gen(function* () {
				const mutations = yield* GraphMutationService
				yield* mutations.mutateTaskDependency("add", "beta", "alpha", root)
				yield* mutations.mutatePhaseDependency(
					"add",
					"multi",
					"ship",
					"build",
					root,
				)
				yield* mutations.renameTask("alpha", "renamed-alpha", root)
				yield* mutations.renamePhase("multi", "build", "compile", root)
				yield* mutations.renameEpic("first-epic", "renamed-epic", root)
			}),
		)

		await runTestEffect(
			Effect.gen(function* () {
				const epics = yield* EpicService
				const tasks = yield* TaskService
				const phases = yield* PhaseService
				const epic = yield* epics.show("renamed-epic", root)
				expect(
					epic.data.tasks.find((item) => item.id === "beta")?.dependsOn,
				).toEqual(["renamed-alpha"])
				expect((yield* tasks.show("renamed-alpha", root)).data.epic).toBe(
					"renamed-epic",
				)
				expect((yield* tasks.show("multi", root)).data).toMatchObject({
					phases: [{ id: "compile" }, { id: "ship", dependsOn: ["compile"] }],
				})
				expect((yield* phases.show("multi", "compile", root)).id).toBe(
					"compile",
				)
			}),
		)
	})

	test("preserves historical handoff provenance across source and destination renames", async () => {
		await runTestEffect(
			Effect.gen(function* () {
				const tasks = yield* TaskService
				yield* tasks.create(
					{
						id: "investigation",
						ticketUrl: null,
						repo: "agency",
						branch: "task/investigation",
						base: "main",
						purpose: "investigation",
					},
					root,
				)
				yield* tasks.handoff(
					{
						sourceTaskId: "investigation",
						id: "implementation",
						ticketUrl: null,
						repo: "docs",
						branch: "task/implementation",
						base: "main",
					},
					root,
				)
				const before = yield* tasks.show("implementation", root)
				const mutations = yield* GraphMutationService
				yield* mutations.renameTask(
					"investigation",
					"investigation-renamed",
					root,
				)
				yield* mutations.renameTask(
					"implementation",
					"implementation-renamed",
					root,
				)
				const after = yield* tasks.show("implementation-renamed", root)
				expect(after.data.handoff).toEqual(before.data.handoff)
				expect(after.data.handoff?.source).toEqual({
					kind: "task",
					taskId: "investigation",
				})
			}),
		)
	})

	test("moves task membership in both directions", async () => {
		await runTestEffect(
			Effect.gen(function* () {
				yield* (yield* GraphMutationService).moveTask(
					"alpha",
					"second-epic",
					root,
				)
				const epics = yield* EpicService
				const tasks = yield* TaskService
				expect(
					(yield* epics.show("first-epic", root)).data.tasks.map(
						(item) => item.id,
					),
				).not.toContain("alpha")
				expect(
					(yield* epics.show("second-epic", root)).data.tasks.map(
						(item) => item.id,
					),
				).toEqual(["alpha"])
				expect((yield* tasks.show("alpha", root)).data.epic).toBe("second-epic")
			}),
		)
	})

	test("rejects stale guarded moves before changing any document", async () => {
		const paths = [
			join(root, "tasks/alpha/TASK.md"),
			join(root, "epics/first-epic/EPIC.md"),
			join(root, "epics/second-epic/EPIC.md"),
		]
		const before = await Promise.all(paths.map((path) => Bun.file(path).text()))
		let conflict: unknown
		try {
			await runTestEffect(
				Effect.gen(function* () {
					return yield* (yield* GraphMutationService).moveTask(
						"alpha",
						"second-epic",
						root,
						"0".repeat(64),
					)
				}),
			)
		} catch (error) {
			conflict = error
		}

		expect(String(conflict)).toContain(
			"Revision conflict for tasks/alpha/TASK.md",
		)
		expect(
			await Promise.all(paths.map((path) => Bun.file(path).text())),
		).toEqual(before)
	})

	test("refuses a rename that would invalidate a materialized worktree", async () => {
		await mkdir(join(root, "tasks/alpha/code/agency"), { recursive: true })
		await expect(
			runTestEffect(
				Effect.gen(function* () {
					return yield* (yield* GraphMutationService).renameTask(
						"alpha",
						"renamed-alpha",
						root,
					)
				}),
			),
		).rejects.toThrow("materialized worktree")
		expect(await Bun.file(join(root, "tasks/alpha/TASK.md")).exists()).toBe(
			true,
		)
		expect(
			await Bun.file(join(root, "tasks/renamed-alpha/TASK.md")).exists(),
		).toBe(false)
	})

	test("refuses rename when the parent backlink is inconsistent", async () => {
		await runTestEffect(
			Effect.gen(function* () {
				const epic = yield* (yield* EpicService).show("first-epic", root)
				const parsed = yield* parseFrontmatter(epic.content, epic.path)
				yield* Effect.promise(() =>
					Bun.write(
						epic.path,
						formatMarkdownDocument(
							{
								...epic.data,
								tasks: epic.data.tasks.filter((item) => item.id !== "alpha"),
							},
							parsed.body,
						),
					),
				)
			}),
		)

		await expect(
			runTestEffect(
				Effect.gen(function* () {
					return yield* (yield* GraphMutationService).renameTask(
						"alpha",
						"renamed-alpha",
						root,
					)
				}),
			),
		).rejects.toThrow("parent epic 'first-epic' does not list it")
	})
})
