import type { Project } from "ts-morph";

import type { CoreLogger, InstrumentedLogger, PerformanceMetrics } from "../core/logging";

/** Generates the stable, small hash used for source text and cache keys. */
export function generateHash(content: string): string {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return hash.toString();
}

/** Removes source files whose ts-morph nodes may already have been forgotten. */
export function removeAllSourceFiles(project: Project, context: string, logger: CoreLogger): void {
  project.getSourceFiles().forEach((sf) => {
    try {
      sf.getFilePath();
      project.removeSourceFile(sf);
    } catch {
      logger.debug(`SourceFile node already forgotten during ${context}, skipping removal`);
    }
  });
}

/** Logs heap usage and its delta since the beginning of an indexing operation. */
export function logMemoryUsage(message: string, initialMemory: PerformanceMetrics, logger: InstrumentedLogger): void {
  const finalMemory = logger.getPerformanceMetrics();
  const memoryDelta = finalMemory.memoryUsage.heapUsed - initialMemory.memoryUsage.heapUsed;
  logger.info(
    `${message} - Memory: ${Math.round(finalMemory.memoryUsage.heapUsed / 1024 / 1024)}MB (Δ${memoryDelta > 0 ? "+" : ""}${Math.round(memoryDelta / 1024 / 1024)}MB)`
  );
}
