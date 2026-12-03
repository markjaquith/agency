import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { join } from "node:path"
import { cleanupTempDir, createTempDir, runTestEffect } from "../test-utils"
import {
	GitVersionControlService,
	gitStatusDirty,
	VersionControlService,
} from "./VersionControlService"
import { FileSystemService } from "./FileSystemService"

describe("VersionControlService", () => {
	const roots: string[] = []

	afterEach(async () => {
		await Promise.all(roots.splice(0).map(cleanupTempDir))
	})

	test("ignores only untracked .DS_Store files in Git status", async () => {
		const dirty = (output: string) =>
			Effect.runPromise(gitStatusDirty(() => Effect.succeed(output)))
		expect(await dirty("?? .DS_Store\0?? nested/.DS_Store\0")).toBe(false)
		expect(await dirty("?? folder with spaces/.DS_Store\0")).toBe(false)
		expect(await dirty("?? nested/file.txt\n")).toBe(true)
		expect(await dirty(" M .DS_Store\n")).toBe(true)
	})

	test("checks dirtiness without enumerating untracked trees", async () => {
		const root = await createTempDir()
		roots.push(root)
		const git = (...args: string[]) =>
			Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe" }).exited
		await git("init", "-q")
		await git("config", "core.excludesFile", "/dev/null")
		const calls: string[][] = []
		const dirty = () =>
			Effect.runPromise(
				gitStatusDirty((args) => {
					calls.push([...args])
					return Effect.promise(async () => {
						const proc = Bun.spawn(["git", ...args], {
							cwd: root,
							stdout: "pipe",
						})
						const stdout = await new Response(proc.stdout).text()
						return (await proc.exited) === 0 ? stdout : null
					})
				}),
			)

		expect(await dirty()).toBe(false)
		expect(calls).toEqual([
			["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
		])

		await Bun.write(join(root, "metadata", "nested", ".DS_Store"), "")
		await Bun.write(join(root, ".DS_Store"), "")
		calls.length = 0
		expect(await dirty()).toBe(false)
		expect(calls[1]).toEqual([
			"status",
			"--porcelain=v1",
			"-z",
			"--untracked-files=all",
			"--",
			":(literal)metadata/",
		])

		await Bun.write(join(root, "metadata", "notes.txt"), "")
		expect(await dirty()).toBe(true)
		await Bun.write(join(root, "file.txt"), "")
		calls.length = 0
		expect(await dirty()).toBe(true)
		expect(calls).toHaveLength(1)
	})

	test("inspects a Git repository with one subprocess", async () => {
		const commands: readonly string[][] = []
		const fileSystem = {
			...FileSystemService.layer,
			runCommand: (command: readonly string[]) => {
				;(commands as string[][]).push([...command])
				return Effect.succeed({
					exitCode: 0,
					stdout:
						"local\tcore.bare true\nlocal\tremote.origin.url agency:agency.git\nglobal\turl.https://example.com/.insteadof agency:\n",
					stderr: "",
				})
			},
		} as unknown as Effect.Success<typeof FileSystemService>
		const backend = await Effect.runPromise(
			GitVersionControlService.pipe(
				Effect.provide(GitVersionControlService.layer),
			),
		)
		const inspection = await Effect.runPromise(
			backend
				.inspectRepository("/repository")
				.pipe(Effect.provide(Layer.succeed(FileSystemService, fileSystem))),
		)

		expect(commands).toHaveLength(1)
		expect(commands[0]).toContain("--get-regexp")
		expect(inspection).toEqual({
			kind: "bare",
			remote: "https://example.com/agency.git",
		})
	})

	test("selects Git for legacy and explicit Git workbases", async () => {
		const root = await createTempDir()
		roots.push(root)
		await Bun.write(join(root, "agency.json"), JSON.stringify({ version: 2 }))
		const selected = await runTestEffect(
			VersionControlService.pipe(
				Effect.flatMap((service) => service.forWorkbase(root)),
			),
		)
		expect(selected.kind).toBe("git")
	})
})
