import { describe, expect, test } from "bun:test"
import orchestrationRecipes from "../fixtures/protocol/orchestration-recipes.json"
import { parseCli } from "./cli-parser"

const expectUsageError = (args: string[], usage: string) => {
	expect(() => parseCli(args)).toThrow(`Usage: ${usage}`)
}

describe("strict CLI parsing", () => {
	test("returns canonical paths without positional values", () => {
		expect(parseCli(["task", "show", "private-task-id"]).commandPath).toBe(
			"task/show",
		)
		expect(parseCli(["validate", "/private/customer/path"]).commandPath).toBe(
			"validate",
		)
		expect(parseCli(["work", "prepare", "private-task-id"]).commandPath).toBe(
			"work/prepare",
		)
		expect(parseCli(["pr", "view", "private-task-id"]).commandPath).toBe("pr")
		try {
			parseCli(["task", "create", "private-task-id"])
			expect.unreachable()
		} catch (error) {
			expect(error).toMatchObject({ commandPath: "task/create" })
		}
	})

	test("parses act selectors, dry-run, and JSON options", () => {
		expect(parseCli(["."])).toMatchObject({
			commandName: "act",
			commandPath: "act",
			args: ["."],
		})
		expect(
			parseCli([
				"act",
				"--task",
				"example",
				"--phase",
				"build",
				"--dry-run",
				"--auto",
				"--draft",
			]),
		).toMatchObject({
			commandName: "act",
			args: [],
			values: {
				task: "example",
				phase: "build",
				"dry-run": true,
				auto: true,
				draft: true,
			},
		})
		expect(parseCli(["act", "--json"]).values.json).toBe(true)
		expect(parseCli(["act", "task-id"]).args).toEqual(["task-id"])
		expect(parseCli(["act", "."]).args).toEqual(["."])
		expectUsageError(["act", "one", "two"], "agency act")
		expectUsageError(["act", ".", "--task", "example"], "agency act")
		expectUsageError(["act", "--phase", "build"], "agency act")
		expectUsageError(
			["act", "--epic", "roadmap", "--task", "example"],
			"agency act",
		)
		expectUsageError(["act", "--dry-run", "--json"], "agency act")
	})

	test("accepts review creation and refresh while enforcing one source", () => {
		expect(
			parseCli([
				"task",
				"create",
				"review-it",
				"--review",
				"agency",
				"--pull-request",
				"42",
			]).values,
		).toMatchObject({ review: "agency", "pull-request": "42" })
		expect(() =>
			parseCli([
				"task",
				"create",
				"review-it",
				"--review",
				"agency",
				"--ref",
				"feature/review",
			]),
		).not.toThrow()
		expect(() =>
			parseCli([
				"review",
				"refresh",
				"review-it",
				"--if-revision",
				"a".repeat(64),
			]),
		).not.toThrow()
		expect(() =>
			parseCli([
				"review",
				"finish",
				"review-it",
				"--if-revision",
				"a".repeat(64),
			]),
		).not.toThrow()
		expect(() => parseCli(["review", "finish"])).not.toThrow()
		expect(() => parseCli(["review", "finish", "."])).not.toThrow()
		expect(() => parseCli(["review", "refresh"])).not.toThrow()
		expect(() => parseCli(["rebase"])).not.toThrow()
		expect(() => parseCli(["rebase", ".", "--dry-run"])).not.toThrow()
		expect(() =>
			parseCli(["review", "finish", "review-it", "--summary", "done"]),
		).toThrow()
		expect(() =>
			parseCli([
				"task",
				"create",
				"review-it",
				"--review",
				"agency",
				"--pull-request",
				"42",
				"--ref",
				"feature/review",
			]),
		).toThrow("exactly one")
		for (const extra of [
			["--ref", "feature/review", "--repo", "agency"],
			["--ref", "feature/review", "--multi-phase"],
		]) {
			expect(() =>
				parseCli([
					"task",
					"create",
					"review-it",
					"--review",
					"agency",
					...extra,
				]),
			).toThrow("cannot be combined")
		}
	})

	test("accepts every documented orchestration recipe command", () => {
		for (const args of orchestrationRecipes) {
			expect(() => parseCli(args)).not.toThrow()
		}
	})

	test("rejects misspelled and command-inapplicable options", () => {
		expectUsageError(["task", "list", "--josn"], "agency task")
		expectUsageError(
			["task", "list", "--repo", "agency"],
			"agency task list [filters] [--json]",
		)
		expectUsageError(["status", "--draft"], "agency status [filters] [--json]")
	})

	test("rejects duplicate scalar, boolean, and single-value multiple options", () => {
		for (const args of [
			["status", "--json", "--json"],
			["task", "create", "example", "--repo", "one", "--repo", "two"],
			[
				"task",
				"create",
				"example",
				"--repo",
				"one",
				"--base",
				"a",
				"--base",
				"b",
			],
			["status", "-s", "--silent"],
		]) {
			expect(() => parseCli(args)).toThrow("may only be specified once")
		}
	})

	test("preserves explicitly repeatable options", () => {
		expect(
			parseCli([
				"epic",
				"create",
				"delivery",
				"--ticket-url",
				"https://example.com",
				"--repo",
				"one:main",
				"--repo",
				"two:main",
			]).values.repo,
		).toEqual(["one:main", "two:main"])
		expect(
			parseCli([
				"phase",
				"create",
				"task",
				"phase",
				"--repo",
				"one",
				"--branch",
				"feature",
				"--base",
				"main",
				"--reference",
				"two:main",
				"--reference",
				"three:main",
				"--depends-on",
				"first",
				"--depends-on",
				"second",
			]).values,
		).toMatchObject({
			reference: ["two:main", "three:main"],
			"depends-on": ["first", "second"],
		})
		expect(
			parseCli([
				"archive",
				"list",
				"--kind",
				"task",
				"--kind",
				"phase",
				"--status",
				"done",
				"--repository",
				"agency",
			]).values,
		).toMatchObject({
			kind: ["task", "phase"],
			status: ["done"],
			repository: ["agency"],
		})
		expect(
			parseCli(["restore", "task", "example", "--dry-run"]).values,
		).toMatchObject({ "dry-run": true })
	})

	test("parses composable view filters", () => {
		expect(
			parseCli([
				"task",
				"list",
				"--status",
				"open",
				"--status",
				"working",
				"--repository",
				"agency",
				"--ready",
				"--pr",
			]).values,
		).toMatchObject({
			status: ["open", "working"],
			repository: ["agency"],
			ready: true,
			pr: true,
		})
		expect(parseCli(["status", "--no-pr"]).values["no-pr"]).toBe(true)
	})

	test("parses addressable resource maintenance commands", () => {
		for (const args of [
			["doctor", "--json"],
			["repo", "materialize", "--help"],
			["repo", "show", "agency", "--json"],
			["repo", "materialize", "agency", "--json"],
			["repo", "fetch", "agency"],
			["repo", "remove", "agency"],
			["repo", "unlink", "agency"],
			["repo", "rename", "agency", "renamed"],
			["repo", "remote", "agency", "https://example.com/repo.git"],
			["repo", "verify", "agency"],
			["workbase", "show", "primary", "--json"],
			["workbase", "init", "new-workbase", "--json"],
			["workbase", "name", "primary", "renamed"],
			["workbase", "name", "primary", "--clear"],
		]) {
			expect(() => parseCli(args)).not.toThrow()
		}
	})

	test("validates view filter values and conflicts", () => {
		expect(() => parseCli(["epic", "list", "--status", "invalid"])).toThrow(
			"Invalid '--status' value",
		)
		expect(() =>
			parseCli(["phase", "list", "task", "--ready", "--blocked"]),
		).toThrow("cannot be combined")
		expect(() => parseCli(["status", "--pr", "--no-pr"])).toThrow(
			"cannot be combined",
		)
		expect(() => parseCli(["archive", "list", "--status", "invalid"])).toThrow(
			"Invalid '--status' value",
		)
	})

	test("enforces exact maximum positional arity for every leaf command", () => {
		for (const [args, usage] of [
			[["init", "one", "two"], "agency init"],
			[["workbase", "init", "one", "two"], "agency workbase init"],
			[["workbase", "add", "one", "two"], "agency workbase add"],
			[["workbase", "list", "extra"], "agency workbase list"],
			[["integration", "status", "extra"], "agency integration status"],
			[["integration", "sync", "extra"], "agency integration sync"],
			[["repo", "add", "a", "b", "extra"], "agency repo add"],
			[["repo", "link", "a", "b", "extra"], "agency repo link"],
			[["repo", "materialize", "a", "extra"], "agency repo materialize"],
			[["repo", "list", "extra"], "agency repo list"],
			[
				[
					"epic",
					"create",
					"one",
					"two",
					"--ticket-url",
					"url",
					"--repo",
					"repo:main",
				],
				"agency epic create",
			],
			[["epic", "list", "extra"], "agency epic list"],
			[["epic", "show", "one", "two"], "agency epic show"],
			[["task", "new", "one", "two"], "agency task new"],
			[
				["task", "create", "one", "two", "--repo", "repo"],
				"agency task create",
			],
			[["task", "list", "extra"], "agency task list"],
			[["task", "show", "one", "two"], "agency task show"],
			[["task", "status", "one", "open", "extra"], "agency task status"],
			[
				[
					"phase",
					"create",
					"task",
					"phase",
					"extra",
					"--repo",
					"repo",
					"--branch",
					"branch",
					"--base",
					"main",
				],
				"agency phase create",
			],
			[["phase", "list", "one", "two"], "agency phase list"],
			[["phase", "show", "one", "two", "three"], "agency phase show"],
			[
				["phase", "status", "one", "two", "open", "extra"],
				"agency phase status",
			],
			[["archive", "epic", "one", "two"], "agency archive epic"],
			[["archive", "task", "one", "two"], "agency archive task"],
			[["archive", "tasks", "one"], "agency archive tasks"],
			[["archive", "phase", "one", "two", "three"], "agency archive phase"],
			[["archive", "list", "extra"], "agency archive list"],
			[
				["archive", "show", "task", "one", "extra", "more"],
				"agency archive show",
			],
			[["restore", "epic", "one", "two"], "agency restore epic"],
			[["restore", "task", "one", "two"], "agency restore task"],
			[["restore", "phase", "one", "two", "three"], "agency restore phase"],
			[["work", "one", "two"], "agency work"],
			[["status", "extra"], "agency status"],
			[["validate", "one", "two"], "agency validate"],
			[["context", "one", "two"], "agency context"],
			[["graph", "extra"], "agency graph"],
			[["next", "extra"], "agency next"],
			[["sync", "one", "two", "three"], "agency sync"],
		] as const) {
			expectUsageError([...args], usage)
		}
	})

	test("limits the working-dependencies opt-in to explicit work targets", () => {
		for (const args of [
			["work", "example"],
			["work", "."],
			["work", "--task", "example", "--phase", "ship"],
			["work", "prepare", "example", "--dry-run", "--json"],
			["work", "prepare", "--task", "example", "--phase", "ship"],
		]) {
			expect(parseCli([...args, "--allow-working-dependencies"])).toMatchObject(
				{
					commandName: "work",
					values: { "allow-working-dependencies": true },
				},
			)
			expect(() =>
				parseCli([...args, "--allow-working-dependencies", "--force"]),
			).toThrow("cannot be combined")
		}
		for (const args of [
			["work"],
			["work", "prepare"],
			["work", "--epic", "delivery"],
		]) {
			expect(() => parseCli([...args, "--allow-working-dependencies"])).toThrow(
				"explicit execution-unit target",
			)
		}
		for (const args of [
			["worktree", "prepare", "example"],
			["pr", "create", "example"],
		]) {
			expect(() =>
				parseCli([...args, "--allow-working-dependencies"]),
			).toThrow()
		}
	})

	test("parses readiness selection and explicit guard overrides", () => {
		expect(parseCli(["next", "--select", "--json"])).toMatchObject({
			commandName: "next",
			values: { select: true, json: true },
		})
		expect(parseCli(["work", "example", "--force"])).toMatchObject({
			commandName: "work",
			values: { force: true },
		})
		expect(parseCli(["work", "prepare", "example", "--force"])).toMatchObject({
			commandName: "work",
			args: ["prepare", "example"],
			values: { force: true },
		})
	})

	test("preserves every argument after pr without parsing it", () => {
		const args = ["create", "--title", "two words", "--", "--literal"]
		expect(parseCli(["--cwd", "/workbase", "pr", ...args])).toEqual({
			commandName: "pr",
			commandPath: "pr",
			args,
			passthrough: true,
			values: { cwd: "/workbase" },
		})
	})

	test("parses task-aware pr create without routing it to passthrough", () => {
		expect(
			parseCli([
				"pr",
				"create",
				"ship",
				"release",
				"--draft",
				"--force",
				"--force-with-lease",
				"--json",
			]),
		).toEqual({
			commandName: "pr",
			commandPath: "pr/create",
			args: ["create", "ship", "release"],
			values: {
				draft: true,
				force: true,
				"force-with-lease": true,
				json: true,
			},
		})
		const selected = parseCli(["pr", "create", "--task", "ship"])
		expect(selected).toMatchObject({
			args: ["create", "ship"],
		})
		expect(selected.passthrough).toBeUndefined()
		expect(
			parseCli([
				"pr",
				"create",
				"ship",
				"--title",
				"Ship it",
				"--head",
				"task/ship",
				"--base",
				"main",
				"--label",
				"ai-assisted",
				"--label",
				"product-area:platform",
			]),
		).toMatchObject({
			args: ["create", "ship"],
			values: {
				title: "Ship it",
				head: "task/ship",
				base: "main",
				label: ["ai-assisted", "product-area:platform"],
			},
		})
	})

	test("parses explicit dry-run reconciliation", () => {
		expect(parseCli(["sync"])).toMatchObject({
			commandName: "sync",
			values: {},
		})
		expect(parseCli(["sync", "--dry-run", "--json"])).toMatchObject({
			commandName: "sync",
			values: { "dry-run": true, json: true },
		})
		expect(parseCli(["sync", "ship", "release", "--json"])).toMatchObject({
			commandName: "sync",
			args: ["ship", "release"],
			values: { json: true },
		})
		expect(() => parseCli(["sync", "--apply"])).toThrow("Unknown option")
	})

	test("accepts archive dry-run", () => {
		expect(parseCli(["archive", ".", "--dry-run"])).toMatchObject({
			commandName: "archive",
			args: ["."],
			values: { "dry-run": true },
		})
		expect(parseCli(["archive", "task", "example", "--dry-run"])).toMatchObject(
			{
				commandName: "archive",
				values: { "dry-run": true },
			},
		)
		expect(parseCli(["archive", "tasks", "--dry-run", "--json"])).toMatchObject(
			{
				commandName: "archive",
				args: ["tasks"],
				values: { "dry-run": true, json: true },
			},
		)
	})

	test("rejects removed claim protocol commands", () => {
		for (const command of ["claim", "release", "finish"]) {
			expect(() => parseCli([command])).toThrow(`Unknown command '${command}'`)
		}
		expect(() =>
			parseCli([
				"task",
				"status",
				"example",
				"working",
				"--no-pull-request",
				"--summary",
				"Not done",
			]),
		).toThrow("valid only with a done status")
		expect(() =>
			parseCli([
				"phase",
				"status",
				"task",
				"phase",
				"done",
				"--summary",
				"Missing explicit flag",
			]),
		).toThrow("require '--no-pull-request'")
	})

	test("accepts valid mutation revisions and rejects malformed hashes", () => {
		const revision = "a".repeat(64)
		expect(
			parseCli([
				"task",
				"move",
				"example",
				"--no-epic",
				"--if-revision",
				revision,
			]),
		).toMatchObject({ values: { "if-revision": revision } })
		for (const args of [
			["task", "status", "example", "dropped"],
			["phase", "status", "example", "build", "dropped"],
		])
			expect(parseCli([...args, "--if-revision", revision])).toMatchObject({
				values: { "if-revision": revision },
			})
		expect(() =>
			parseCli([
				"phase",
				"rename",
				"task",
				"phase",
				"renamed",
				"--if-revision",
				"stale",
			]),
		).toThrow("64-character SHA-256 hash")
	})

	test("accepts context projections and keeps compact command-local", () => {
		expect(parseCli(["context", ".", "--json", "--compact"])).toMatchObject({
			commandName: "context",
			args: ["."],
			values: { json: true, compact: true },
		})
		expectUsageError(["status", "--compact"], "agency status")
		expect(parseCli(["context", ".", "--json", "--full"])).toMatchObject({
			commandName: "context",
			args: ["."],
			values: { json: true, full: true },
		})
		expectUsageError(["context", ".", "--compact", "--full"], "agency context")
		expectUsageError(["status", "--full"], "agency status")
	})

	test("accepts work preparation options only for the prepare subcommand", () => {
		expect(
			parseCli(["work", "prepare", "tasks/example", "--dry-run", "--json"]),
		).toMatchObject({
			commandName: "work",
			args: ["prepare", "tasks/example"],
			values: { "dry-run": true, json: true },
		})
		expect(() => parseCli(["work", "example", "--dry-run"])).toThrow(
			"only valid with 'agency work prepare'",
		)
		expect(() => parseCli(["work", "prepare", "--opencode"])).toThrow(
			"cannot be combined",
		)
		expect(() => parseCli(["work", "prepare", "first", "second"])).toThrow(
			"Expected 0-2 positional arguments",
		)
		expect(() =>
			parseCli(["work", "prepare", "example", "--task", "other"]),
		).toThrow("Entity selector options cannot be combined")
		expect(() => parseCli(["work", "prepare", "--phase", "build"])).toThrow(
			"requires '--task'",
		)
	})

	test("parses worktree lifecycle commands and selectors", () => {
		expect(parseCli(["worktree", "list", "--json"])).toMatchObject({
			commandName: "worktree",
			args: ["list"],
			values: { json: true },
		})
		expect(
			parseCli([
				"worktree",
				"rebuild",
				"--task",
				"example",
				"--phase",
				"verify",
				"--dry-run",
				"--force",
			]),
		).toMatchObject({
			commandName: "worktree",
			args: ["rebuild", "example", "verify"],
			values: {
				task: "example",
				phase: "verify",
				"dry-run": true,
				force: true,
			},
		})
		expectUsageError(
			["worktree", "inspect", "example", "--dry-run"],
			"agency worktree inspect",
		)
		expect(() => parseCli(["worktree", "repair", "--phase", "verify"])).toThrow(
			"requires '--task'",
		)
	})

	test("allows item selectors to be omitted or supplied as paths", () => {
		for (const args of [
			["task", "show"],
			["task", "status", "done"],
			["task", "update", "--description", "Updated"],
			["task", "rename", "new-id"],
			["task", "move", "--no-epic"],
			["task", "dependency", "add", "other"],
			["task", "handoff", "implementation", "--repo", "agency"],
			["epic", "show"],
			["epic", "rename", "new-id"],
			["phase", "list"],
			["phase", "show"],
			["phase", "status", "working"],
			["phase", "rename", "new-id"],
			["phase", "dependency", "remove", "build"],
			["archive", "task"],
			["archive", "phase"],
			["archive", "show", "task"],
			["restore", "epic"],
			["worktree", "inspect"],
		]) {
			expect(() => parseCli(args)).not.toThrow()
		}
		expect(
			parseCli(["phase", "status", "tasks/multi/phases/build", "done"]).args,
		).toEqual(["status", "tasks/multi/phases/build", "done"])
		expectUsageError(["task", "status"], "agency task status")
		expectUsageError(["phase", "rename"], "agency phase rename")
	})

	test("keeps explicit selector options complete", () => {
		expect(() =>
			parseCli(["phase", "status", "--task", "multi", "working"]),
		).toThrow("Option '--phase' is required with explicit selectors.")
		expect(() => parseCli(["phase", "show", "--task", "multi"])).toThrow(
			"Option '--phase' is required with explicit selectors.",
		)
		expect(
			parseCli(["task", "status", "--task", "single", "working"]).args,
		).toEqual(["status", "single", "working"])
		expect(parseCli(["worktree", "inspect", "--task", "single"]).args).toEqual([
			"inspect",
			"single",
		])
	})

	test("parses push without accepting an alternate target", () => {
		expect(parseCli(["push", "--json"])).toMatchObject({
			commandName: "push",
			args: [],
			values: { json: true },
		})
		expect(parseCli(["push", "--force-with-lease"])).toMatchObject({
			commandName: "push",
			values: { "force-with-lease": true },
		})
		expectUsageError(["push", "example"], "agency push")
		expectUsageError(["push", "--force"], "agency push")
	})

	test("accepts agent selection and command inspection for work", () => {
		expect(
			parseCli([
				"work",
				"example",
				"--agent",
				"custom",
				"--auto",
				"--print-command",
			]),
		).toMatchObject({
			commandName: "work",
			args: ["example"],
			values: { agent: "custom", auto: true, "print-command": true },
		})
		expect(() =>
			parseCli(["work", "example", "--agent", "custom", "--claude"]),
		).toThrow("cannot be combined")
		expect(() => parseCli(["work", "prepare", "--print-command"])).toThrow(
			"cannot be combined",
		)
		expect(() => parseCli(["work", "prepare", "--auto"])).toThrow(
			"cannot be combined",
		)
	})

	test("accepts work launch options on new entities", () => {
		expect(
			parseCli(["task", "new", "example", "--work", "--auto"]),
		).toMatchObject({
			commandName: "task",
			args: ["new", "example"],
			values: { work: true, auto: true },
		})
		expect(
			parseCli([
				"epic",
				"new",
				"delivery",
				"--ticket-url",
				"https://example.com/delivery",
				"--repo",
				"agency:main",
				"--work",
			]),
		).toMatchObject({ commandName: "epic", args: ["new", "delivery"] })
		expect(
			parseCli([
				"phase",
				"new",
				"delivery",
				"implementation",
				"--repo",
				"agency",
				"--branch",
				"task/implementation",
				"--base",
				"main",
				"--work",
			]),
		).toMatchObject({
			commandName: "phase",
			args: ["new", "delivery", "implementation"],
		})
		expect(() => parseCli(["task", "new", "example", "--auto"])).toThrow(
			"Option '--auto' requires '--work'",
		)
		expect(() =>
			parseCli(["task", "new", "example", "--work", "--json"]),
		).toThrow("cannot be combined")
		expectUsageError(
			["task", "create", "example", "--repo", "agency", "--work"],
			"agency task create",
		)
	})

	test("accepts repeatable graph filters and rejects output conflicts", () => {
		expect(
			parseCli([
				"graph",
				"--json",
				"--status",
				"open",
				"--status",
				"working",
				"--repository",
				"agency",
				"--kind",
				"task",
				"--kind",
				"phase",
				"--include",
				"bodies",
				"--include",
				"git",
				"--include",
				"ticket",
			]).values,
		).toMatchObject({
			json: true,
			status: ["open", "working"],
			repository: ["agency"],
			kind: ["task", "phase"],
			include: ["bodies", "git", "ticket"],
		})
		expect(() => parseCli(["graph", "--json", "--jsonl"])).toThrow(
			"cannot be combined",
		)
		expect(() => parseCli(["graph", "--ready", "--blocked"])).toThrow(
			"cannot be combined",
		)
		for (const [option, value] of [
			["status", "started"],
			["kind", "worktree"],
			["include", "secrets"],
		] as const) {
			expect(() => parseCli(["graph", `--${option}`, value])).toThrow(
				`Invalid '--${option}' value`,
			)
		}
	})

	test("accepts only supported include layers for context", () => {
		expect(
			parseCli(["context", "--include", "ticket", "--json"]).values,
		).toMatchObject({ include: ["ticket"], json: true })
		expect(
			parseCli(["context", "--include", "review-source"]).values,
		).toMatchObject({ include: ["review-source"] })
		expect(() => parseCli(["context", "--include", "git"])).toThrow(
			"Invalid '--include' value 'git'",
		)
	})

	test("reports unknown subcommands with parent usage", () => {
		expect(() => parseCli(["task", "crate"])).toThrow(
			"Unknown subcommand 'crate'",
		)
		expectUsageError(
			["task", "crate"],
			"agency task <new|create|handoff|list|show|status|update|rename|move|dependency>",
		)
	})

	test("parses investigation creation and explicit handoff commands", () => {
		expect(
			parseCli([
				"task",
				"create",
				"investigate",
				"--purpose",
				"investigation",
				"--repo",
				"agency",
			]),
		).toMatchObject({
			args: ["create", "investigate"],
			values: { purpose: "investigation", repo: ["agency"] },
		})
		expect(
			parseCli([
				"task",
				"handoff",
				"investigate",
				"implement",
				"--source-phase",
				"evidence",
				"--repo",
				"agency",
				"--json",
			]),
		).toMatchObject({
			args: ["handoff", "investigate", "implement"],
			values: {
				"source-phase": "evidence",
				repo: ["agency"],
				json: true,
			},
		})
		expect(() =>
			parseCli([
				"task",
				"create",
				"investigate",
				"--purpose",
				"unknown",
				"--repo",
				"agency",
			]),
		).toThrow("Invalid '--purpose' value")
	})

	test("parses graph mutation commands and rejects unsafe ambiguity", () => {
		expect(
			parseCli([
				"task",
				"update",
				"example",
				"--description",
				"Revised",
				"--reference",
				"docs:main",
				"--reference",
				"api:main",
				"--clear-pr",
			]),
		).toMatchObject({
			args: ["update", "example"],
			values: {
				description: "Revised",
				reference: ["docs:main", "api:main"],
				"clear-pr": true,
			},
		})
		expect(
			parseCli(["task", "move", "example", "--no-epic"]).values,
		).toMatchObject({
			"no-epic": true,
		})
		expect(parseCli(["phase", "rename", "task", "old", "new"]).args).toEqual([
			"rename",
			"task",
			"old",
			"new",
		])
		expect(() => parseCli(["task", "update", "example"])).toThrow(
			"At least one update option",
		)
		expect(() =>
			parseCli(["task", "move", "example", "--epic", "one", "--no-epic"]),
		).toThrow("cannot be combined")
		expect(() => parseCli(["task", "dependency", "replace", "a", "b"])).toThrow(
			"must be 'add' or 'remove'",
		)
	})

	test("rejects required-option omissions and explicit conflicts", () => {
		expect(() => parseCli(["task", "create", "example"])).toThrow(
			"--repo' or '--context-repo' is required",
		)
		for (const option of ["repo", "reference", "branch", "base"] as const) {
			const value = option === "reference" ? "other:main" : "value"
			expect(() =>
				parseCli([
					"task",
					"create",
					"example",
					"--multi-phase",
					`--${option}`,
					value,
				]),
			).toThrow("cannot be combined")
		}
		expect(() =>
			parseCli(["task", "new", "example", "--multi-phase", "--repo", "repo"]),
		).toThrow("cannot be combined")
		expect(() => parseCli(["work", "--opencode", "--claude"])).toThrow(
			"cannot be combined",
		)
		expect(() => parseCli(["work", "task", "--epic", "epic"])).toThrow(
			"cannot be combined",
		)
		expect(() => parseCli(["status", "--silent", "--verbose"])).toThrow(
			"cannot be combined",
		)
	})

	test("accepts the global interaction control on every command", () => {
		expect(parseCli(["--no-input", "task", "new"]).values["no-input"]).toBe(
			true,
		)
		expect(parseCli(["work", "--no-input"]).values["no-input"]).toBe(true)
		expect(parseCli(["validate", "--no-input"]).values["no-input"]).toBe(true)
		expect(parseCli(["status", "--no-input"]).values["no-input"]).toBe(true)
		expect(
			parseCli(["task", "create", "example", "--repo", "repo", "--no-input"])
				.values["no-input"],
		).toBe(true)
	})

	test("normalizes explicit entity selectors into command targets", () => {
		expect(
			parseCli([
				"phase",
				"status",
				"done",
				"--task",
				"ship",
				"--phase",
				"release",
			]),
		).toMatchObject({
			commandName: "phase",
			args: ["status", "ship", "release", "done"],
		})
		expect(parseCli(["context", "--epic", "delivery"]).values.epic).toBe(
			"delivery",
		)
	})

	test("enforces explicit selector precedence and exclusions", () => {
		expect(() =>
			parseCli(["task", "show", "positional", "--task", "explicit"]),
		).toThrow("cannot be combined with positional target IDs")
		expect(() => parseCli(["context", "--phase", "release"])).toThrow(
			"--phase' requires '--task",
		)
		expect(() =>
			parseCli(["work", "--epic", "delivery", "--task", "ship"]),
		).toThrow("cannot be combined with '--task'")
		expect(() =>
			parseCli(["status", "--workbase", "primary", "--cwd", "/tmp"]),
		).toThrow("--workbase' and '--cwd' cannot be combined")
	})

	test("accepts explicit workbase context before or after commands", () => {
		expect(
			parseCli(["--workbase", "primary", "task", "list", "--no-input"]).values
				.workbase,
		).toBe("primary")
		expect(parseCli(["status", "--cwd", "/tmp"]).values.cwd).toBe("/tmp")
		expect(
			parseCli(["--workbase=primary", "task", "list"]).values.workbase,
		).toBe("primary")
		expect(parseCli(["--cwd=/tmp", "status"]).values.cwd).toBe("/tmp")
	})

	test("rejects empty selectors", () => {
		for (const args of [
			["status", "--workbase="],
			["status", "--cwd="],
			["context", "--task="],
		]) {
			expect(() => parseCli(args)).toThrow("requires a non-empty value")
		}
	})

	test("accepts grouped global short options before a command", () => {
		const parsed = parseCli(["-sh", "task"])
		expect(parsed.values).toMatchObject({ silent: true, help: true })
	})
})
