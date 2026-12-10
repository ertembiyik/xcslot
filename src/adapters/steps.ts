import { dirname, join } from "node:path";
import type { ProjectConfig } from "../lib/config.ts";
import type { XcslotError } from "../lib/errors.ts";
import { gitList } from "../lib/proc.ts";
import { ok } from "../lib/result.ts";
import type { Result } from "../lib/result.ts";
import type { PrepareStep } from "../slot/prepare.ts";

const TUIST_MANIFEST = /(^|\/)(Project|Tuist|Workspace|Package)\.swift$|\/Tuist\/.*\.swift$|Package\.resolved$/;
const TUIST_PACKAGES = /(^|\/)Tuist\/Package\.(swift|resolved)$/;
const TUIST_BOUNDARIES = ["Tuist.swift", "Project.swift", "Workspace.swift"];

/** mise's Tuist when mise manages it for the directory, else PATH's; resolved only when the step runs. */
export const tuistArgv = (...args: Array<string>): Array<string> => [
  "/bin/sh",
  "-c",
  'if command -v mise >/dev/null && mise which tuist >/dev/null 2>&1; then exec mise exec -- tuist "$@"; fi; exec tuist "$@"',
  "tuist",
  ...args,
];

/** The outermost `Tuist.swift` among repository-relative paths. */
export const tuistManifest = (paths: ReadonlyArray<string>): string | undefined =>
  paths
    .filter((path) => path === "Tuist.swift" || path.endsWith("/Tuist.swift"))
    .sort((a, b) => a.split("/").length - b.split("/").length)[0];

/** Whether `path` is `dir` or lies under it; both are relative to the repository root, which is ".". */
const within = (path: string, dir: string) => dir === "." || path === dir || path.startsWith(`${dir}/`);

/** Find the nearest package or Tuist boundary from the command's directory. */
function inStandalonePackage(tracked: ReadonlyArray<string>, touched: ReadonlyArray<string>): boolean {
  const files = new Set(tracked);
  for (let dir = touched[0] ?? "."; ; dir = dirname(dir)) {
    if (TUIST_BOUNDARIES.some((name) => files.has(join(dir, name)))) return false;
    const manifest = join(dir, "Package.swift");
    if (files.has(manifest) && !TUIST_PACKAGES.test(manifest)) {
      return touched.every((path) => within(path, dir));
    }
    if (dir === ".") return false;
  }
}

/**
 * A Tuist project is generated inside the slot: the generated workspace holds absolute paths, and `tuist
 * install` checkouts do too, so neither can be mirrored from the worktree.
 */
function tuistSteps(
  slotSrc: string,
  tracked: ReadonlyArray<string>,
  touched: ReadonlyArray<string>,
): Array<PrepareStep> {
  const manifest = tuistManifest(tracked);
  if (manifest === undefined) return [];
  const rel = dirname(manifest);
  // INVARIANT: a command run elsewhere in the repo, such as `swift build` in a standalone package, needs no project.
  if (!touched.some((path) => within(path, rel) || within(rel, path))) return [];
  const projectDir = join(slotSrc, rel);
  const inProject = tracked.filter((path) => rel === "." || path.startsWith(`${rel}/`));
  const packages = inProject.filter((path) => TUIST_PACKAGES.test(path));
  const steps: Array<PrepareStep> = [];
  if (packages.length > 0) {
    steps.push({
      name: "tuist install",
      argv: tuistArgv("install"),
      cwd: projectDir,
      inputs: packages.map((path) => join(slotSrc, path)),
      outputs: [],
      requires: [join(projectDir, "Tuist", ".build")],
    });
  }
  steps.push({
    name: "tuist generate",
    argv: tuistArgv("generate", "--no-open"),
    cwd: projectDir,
    inputs: inProject.filter((path) => TUIST_MANIFEST.test(path)).map((path) => join(slotSrc, path)),
    // INVARIANT: manifests glob sources, so a file added or removed changes the project without touching a manifest.
    salt: inProject.join("\0"),
    outputs: ["*.xcodeproj", "*.xcworkspace", "Derived"],
  });
  return steps;
}

/**
 * The steps a slot needs before a command: the project's own from `.xcslot.json`, which replace Tuist's, or
 * else Tuist's when the command touches the Tuist project. `touched` holds the repository-relative directory
 * the command runs in and the paths it names.
 */
export function prepareSteps(
  slotSrc: string,
  config: ProjectConfig,
  touched: ReadonlyArray<string>,
): Result<Array<PrepareStep>, XcslotError> {
  return gitList(slotSrc, "ls-files", "-co", "--exclude-standard").andThen((tracked) => {
    if (config.prepare.length === 0) {
      return ok(inStandalonePackage(tracked, touched) ? [] : tuistSteps(slotSrc, tracked, touched));
    }
    const steps: Array<PrepareStep> = [];
    for (const step of config.prepare) {
      const inputs = gitList(slotSrc, "ls-files", "-co", "--exclude-standard", "--", ...step.inputs);
      if (inputs.isErr()) return inputs.map(() => steps);
      steps.push({
        name: step.name,
        argv: step.run,
        cwd: slotSrc,
        inputs: inputs.value.map((path) => join(slotSrc, path)),
        outputs: step.outputs,
      });
    }
    return ok(steps);
  });
}
