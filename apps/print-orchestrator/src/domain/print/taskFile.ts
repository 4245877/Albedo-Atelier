import { evaluateExecutableArtifact, executableKindOf } from "./executable";
import type { Artifact, ArtifactAnalysis, PrintTask } from "./types";

export const NO_FILE_MESSAGE = "К заданию не прикреплён файл";

/** A blob storage key is never a printer path. Older tasks predate onDeviceFile. */
export function resolveDispatchFile(task: PrintTask, artifact: Artifact | null): string | null {
  const legacy = task.metadata.file;
  return task.onDeviceFile?.trim() ||
    (typeof legacy === "string" && legacy.trim()) ||
    (artifact?.sha256 === null && artifact.source?.trim()) || null;
}

/** File evidence for the queue, task detail and compatibility. A path alone
 * tells us nothing about the bytes on the printer or permission to start. */
export function taskFileInfo(task: PrintTask, artifact: Artifact | null, analysis: ArtifactAnalysis | null) {
  const path = resolveDispatchFile(task, artifact);
  if (!artifact) return { path, kind: path ? "device" : "missing" } as const;
  const needsSlicing = analysis ? executableKindOf(analysis) === null : artifact.kind !== "gcode";
  if (needsSlicing) return { path, kind: "model" } as const;
  return { path, kind: evaluateExecutableArtifact(artifact, analysis).ok ? "executable" : "unverified" } as const;
}
