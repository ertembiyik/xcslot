import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { failure } from "../lib/errors.ts";
import type { XcslotError } from "../lib/errors.ts";
import type { Writer } from "../lib/output.ts";
import { err, ok } from "../lib/result.ts";
import type { Result } from "../lib/result.ts";
import type { SlotState } from "./state.ts";
import { restoreMtimes } from "./sync.ts";

/** A command that must run in the slot before the build when its inputs changed, such as `tuist generate`. */
export interface PrepareStep {
  readonly name: string;
  readonly argv: ReadonlyArray<string>;
  /** Absolute directory in the slot to run in. */
  readonly cwd: string;
  /** Absolute paths whose content decides whether the step runs again. */
  readonly inputs: ReadonlyArray<string>;
  /** Extra text folded into the key, such as the list of source files a generator globs. */
  readonly salt?: string;
  /** Generated directories under `cwd`, as names or paths from `cwd`; a step whose outputs are all missing or empty runs again. */
  readonly outputs: ReadonlyArray<string>;
  /** Paths that must exist for the step to count as done. */
  readonly requires?: ReadonlyArray<string>;
}

const hashFile = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

export function keyOf(step: PrepareStep): string {
  const hash = createHash("sha256")
    .update(step.argv.join("\0"))
    .update(step.salt ?? "");
  for (const path of [...step.inputs].sort()) {
    hash.update(path).update("\0");
    if (existsSync(path)) hash.update(readFileSync(path));
  }
  return hash.digest("hex");
}

/**
 * Generated directories under `cwd`, a few levels down. A pattern with a slash matches the path from `cwd`, one
 * without matches a directory's name. Hidden and `node_modules` trees are entered only when a pattern names them.
 */
export function generatedDirs(cwd: string, outputs: ReadonlyArray<string>): Array<string> {
  const globs = outputs.map((pattern) => ({ glob: new Bun.Glob(pattern), byPath: pattern.includes("/") }));
  const found: Array<string> = [];
  const walk = (dir: string, rel: string, depth: number) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (globs.some(({ glob, byPath }) => glob.match(byPath ? relPath : entry.name))) found.push(path);
      else if (depth < 4 && !entry.name.startsWith(".") && entry.name !== "node_modules")
        walk(path, relPath, depth + 1);
    }
  };
  if (outputs.length > 0 && existsSync(cwd)) walk(cwd, "", 0);
  return found;
}

const filesIn = (dirs: ReadonlyArray<string>) =>
  dirs.flatMap((dir) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile())
      .map((file) => join(file.parentPath, file.name)),
  );

export type RunStep = (argv: ReadonlyArray<string>, cwd: string) => Promise<number>;

/** Runs each step whose inputs changed since it last ran in this slot. */
export async function prepare(
  steps: ReadonlyArray<PrepareStep>,
  state: SlotState,
  run: RunStep,
  log: Writer,
): Promise<Result<Array<string>, XcslotError>> {
  const ran: Array<string> = [];
  for (const step of steps) {
    const dirs = generatedDirs(step.cwd, step.outputs);
    const generated = step.outputs.length === 0 || dirs.some((dir) => readdirSync(dir).length > 0);
    const present = generated && (step.requires ?? []).every(existsSync);
    // A step after one that just ran runs too: what it reads may be what that step produced.
    const given = keyOf(step);
    if (ran.length === 0 && state.prepared[step.name]?.includes(given) && present) continue;
    // Listed only when the step runs: an output such as node_modules holds many files.
    const before = filesIn(dirs);
    const snapshot = new Map(
      before.map((path) => {
        const stats = lstatSync(path);
        return [path, { mtime: stats.mtime, atime: stats.atime, hash: hashFile(path) }];
      }),
    );
    log.write(`xcslot: ${step.name}\n`);
    const code = await run(step.argv, step.cwd);
    if (code !== 0) {
      return err(
        failure("prepare_failed", `${step.name} exited ${code}`, {
          hint: `The step's own output is above; it ran as: ${step.argv.join(" ")}`,
          details: { step: step.name, exitCode: code },
        }),
      );
    }
    const kept = restoreMtimes(snapshot, hashFile);
    if (snapshot.size > 0)
      log.write(`xcslot: ${step.name} left ${kept} of ${snapshot.size} generated files unchanged\n`);
    // A step may rewrite its own inputs, as a resolver does with its lock file. Both versions count as done,
    // so a worktree that still holds the earlier lock file does not run the step again.
    state.prepared[step.name] = [...new Set([given, keyOf(step)])];
    ran.push(step.name);
  }
  return ok(ran);
}
