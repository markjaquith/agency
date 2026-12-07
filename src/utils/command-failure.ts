/** Structured evidence for a failed subprocess, persisted for later diagnosis. */
export interface CommandFailure {
	readonly stage: string
	readonly command: readonly string[]
	readonly exitCode: number | null
	readonly stderr: string
}

const isCommandFailure = (value: unknown): value is CommandFailure =>
	typeof value === "object" &&
	value !== null &&
	"stage" in value &&
	typeof value.stage === "string" &&
	"command" in value &&
	Array.isArray(value.command) &&
	value.command.every((part) => typeof part === "string") &&
	"stderr" in value &&
	typeof value.stderr === "string"

/** Finds the innermost-first `failure` evidence attached to an error chain. */
export const findCommandFailure = (error: unknown): CommandFailure | null => {
	const seen = new Set<object>()
	const visit = (value: unknown, depth: number): CommandFailure | null => {
		if (typeof value !== "object" || value === null || depth > 8) return null
		if (seen.has(value)) return null
		seen.add(value)
		if ("failure" in value && isCommandFailure(value.failure))
			return value.failure
		for (const key of ["cause", "error", "failure"] as const) {
			if (key in value) {
				const nested = visit((value as Record<string, unknown>)[key], depth + 1)
				if (nested) return nested
			}
		}
		return null
	}
	return visit(error, 0)
}
