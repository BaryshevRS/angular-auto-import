import * as path from "node:path";
import { type ClassDeclaration, type Project, type SourceFile, SyntaxKind, type TypeChecker } from "ts-morph";

import { isLibraryExcluded } from "../config/excluded-libraries";
import { bundleMembersOf } from "../core/bundles";
import { type CancellationSignal, neverCancelled } from "../core/cancellation";
import { type AngularElementIndex, moduleEntryKey } from "../core/element-index";
import type { InstrumentedLogger } from "../core/logging";
import type { ProgressHost, ProgressReporter } from "../core/progress";
import { elementIdentityKey } from "../core/selector-trie";
import { AngularElementData } from "../types";
import { parseAngularSelector } from "../utils/angular";
import { findAngularDependencies, getLibraryEntryPoints } from "../utils/package-json";
import { logMemoryUsage } from "./indexer-utils";
import {
  buildComponentToModuleMap,
  collectClassDeclarations,
  type LibraryModuleMap,
  withValidSourceFile,
} from "./ngmodule-index";
import type { AngularSourceReader } from "./source-reader";

interface LibraryIndexerOptions {
  project: Project;
  index: AngularElementIndex;
  sourceReader: AngularSourceReader;
  logger: InstrumentedLogger;
  progressHost: ProgressHost;
  projectRootPath: string;
  save: () => Promise<void>;
  expandModules: () => void;
}

type RescannedLibrary = { modules: Set<string>; elements: Set<string>; bundles: Set<string> };

/** Indexes Angular libraries reached through the project's installed dependencies. */
export class LibraryIndexer {
  private readonly project: Project;
  private readonly index: AngularElementIndex;
  private readonly sourceReader: AngularSourceReader;
  private readonly logger: InstrumentedLogger;
  private readonly progressHost: ProgressHost;
  private readonly projectRootPath: string;
  private readonly save: () => Promise<void>;
  private readonly expandModules: () => void;

  /** What the running scan produced; completed scans retract everything else. */
  private rescanned: RescannedLibrary | undefined;

  constructor(options: LibraryIndexerOptions) {
    this.project = options.project;
    this.index = options.index;
    this.sourceReader = options.sourceReader;
    this.logger = options.logger;
    this.progressHost = options.progressHost;
    this.projectRootPath = options.projectRootPath;
    this.save = options.save;
    this.expandModules = options.expandModules;
  }

  /** Indexes all Angular libraries in `node_modules`. */
  async indexNodeModules(
    progress?: ProgressReporter,
    cancellation: CancellationSignal = neverCancelled
  ): Promise<void> {
    const timerName = `indexNodeModules:${path.basename(this.projectRootPath)}`;
    this.logger.startTimer(timerName);

    const initialMemory = this.logger.getPerformanceMetrics();
    this.logger.info(
      `Starting node_modules index - Memory: ${Math.round(initialMemory.memoryUsage.heapUsed / 1024 / 1024)}MB`
    );

    const indexingLogic = async (progressReporter: ProgressReporter) => {
      try {
        if (!this.projectRootPath) {
          this.logger.error("AngularIndexer.indexNodeModules: projectRootPath not set.");
          return;
        }
        progressReporter.report({ message: "Finding Angular libraries..." });
        const angularDeps = await findAngularDependencies(this.projectRootPath);
        this.logger.debug(`[indexNodeModules] Found ${angularDeps.length} Angular dependencies.`);

        const totalDeps = angularDeps.length;
        let processedCount = 0;
        // What this rescan produces. A library that was uninstalled, or an entry point
        // that disappeared, is never re-added, so its contributions are the ones missing
        // from these sets once the scan finishes.
        const rescanned: RescannedLibrary = {
          modules: new Set<string>(),
          elements: new Set<string>(),
          bundles: new Set<string>(),
        };
        this.rescanned = rescanned;
        // What the index answered for before this scan: a library that is gone is named
        // here and nowhere else, and its entries are what has to go with it.
        const librariesBefore = new Set(this.index.libraryPaths);

        for (const dep of angularDeps) {
          if (cancellation.isCancelled) {
            this.logger.info(`[indexNodeModules] Cancelled after ${processedCount}/${totalDeps} libraries.`);
            return;
          }
          processedCount++;
          progressReporter.report({
            message: `Processing ${dep.name}... (${processedCount}/${totalDeps})`,
            increment: (1 / totalDeps) * 100,
          });

          const entryPoints = await getLibraryEntryPoints(dep);
          if (entryPoints.size === 0) {
            continue;
          }

          this.logger.info(`📚 Indexing library: ${dep.name} (${entryPoints.size} entry points)`);
          await this._indexLibrary(entryPoints);
        }

        // Only a scan that ran to the end knows what is gone; a cancelled one would
        // retract libraries it simply never reached.
        this.index.pruneExternalModuleExports(rescanned.modules);
        this.index.pruneExternalElements(rescanned.elements);
        this.index.pruneBundles(rescanned.bundles, new Set([...librariesBefore, ...this.index.libraryPaths]));
        this.expandModules();
        await this.save();

        logMemoryUsage("Node modules index completed", initialMemory, this.logger);

        this.logger.debug(`[indexNodeModules] Finished indexing ${processedCount} libraries.`);
      } catch (error) {
        this.logger.error("[indexNodeModules] Error during node_modules indexing:", error as Error);
      } finally {
        this.rescanned = undefined;
        this.logger.stopTimer(timerName);
      }
    };

    if (progress) {
      await indexingLogic(progress);
    } else {
      await this.progressHost.withProgress(
        "Angular Auto-Import: Indexing libraries from node_modules...",
        indexingLogic
      );
    }
  }

  /** Indexes one library from its entry points, then releases its declaration AST. */
  private async _indexLibrary(entryPoints: Map<string, string>): Promise<void> {
    // Snapshot the files already in the project (project sources + anything indexed
    // by a previous step). Everything ts-morph loads while indexing this library —
    // both the entry-point barrels and the transitively resolved declaration files —
    // will be the delta against this snapshot and can be released afterwards.
    const preExistingPaths = new Set(this.project.getSourceFiles().map((sf) => sf.getFilePath()));

    const libraryFiles = this.loadLibrarySourceFiles(entryPoints);

    if (libraryFiles.length === 0) {
      return;
    }

    try {
      const typeChecker = this.project.getTypeChecker();
      const allLibraryClasses = this.collectAllLibraryClasses(libraryFiles);
      const componentToModuleMap = this.buildLibraryComponentToModuleMap(libraryFiles, allLibraryClasses, typeChecker);

      await this.indexLibraryDeclarations(libraryFiles, componentToModuleMap);
    } finally {
      // Free the AST of every source file loaded for this library once all metadata
      // (selectors, modules) has been extracted into the persistent index. Library
      // files are only read, never modified, and the persisted structures
      // (`selectorTrie`, `externalModuleExportsIndex`) hold plain strings/`AngularElementData`
      // with no AST references, so keeping these SourceFiles in memory only inflates
      // the ts-morph Project. Entry points are re-export barrels, so the bulk of the
      // AST lives in the transitively loaded declaration files — releasing the full
      // delta (not just the entry points) is what actually bounds peak heap, which on
      // large monorepos (e.g. Nx) can otherwise grow by 1-2 GB across all dependencies.
      // Removal must happen here, after all three extraction phases complete, because
      // module mapping resolves symbols across files via the TypeChecker; removing
      // mid-loop would forget nodes still referenced by cross-file resolution.
      // Pre-existing files (project sources) are preserved via the snapshot; shared
      // typings (e.g. @angular/core) are reloaded on demand by the next library.
      this.releaseLibrarySourceFiles(preExistingPaths);
    }
  }

  private releaseLibrarySourceFiles(preExistingPaths: Set<string>): void {
    for (const sourceFile of this.project.getSourceFiles()) {
      try {
        const filePath = sourceFile.getFilePath();
        if (!preExistingPaths.has(filePath)) {
          this.project.removeSourceFile(sourceFile);
        }
      } catch {
        // SourceFile node already forgotten/removed, nothing to release.
      }
    }
  }

  private loadLibrarySourceFiles(
    entryPoints: Map<string, string>
  ): Array<{ importPath: string; sourceFile: SourceFile }> {
    const libraryFiles: { importPath: string; sourceFile: SourceFile }[] = [];

    for (const [importPath, filePath] of entryPoints.entries()) {
      if (isLibraryExcluded(importPath)) {
        this.logger.info(`[Indexer] Skipping excluded library: ${importPath}`);
        continue;
      }

      try {
        const sourceFile = this.project.addSourceFileAtPathIfExists(filePath);
        if (sourceFile) {
          try {
            sourceFile.getFilePath();
            libraryFiles.push({ importPath, sourceFile });
          } catch {
            this.logger.warn(`[Indexer] SourceFile node forgotten for library file ${filePath}, skipping`);
          }
        }
      } catch (error) {
        this.logger.warn(`[Indexer] Could not process library file ${filePath}: ${(error as Error).message}`);
      }
    }

    return libraryFiles;
  }

  private collectAllLibraryClasses(
    libraryFiles: Array<{ importPath: string; sourceFile: SourceFile }>
  ): Map<string, ClassDeclaration> {
    const allLibraryClasses = new Map<string, ClassDeclaration>();

    for (const { sourceFile } of libraryFiles) {
      withValidSourceFile(
        sourceFile,
        () => this.collectClassesFromSourceFile(sourceFile, allLibraryClasses),
        "class collection",
        this.logger
      );
    }

    return allLibraryClasses;
  }

  private collectClassesFromSourceFile(sourceFile: SourceFile, allLibraryClasses: Map<string, ClassDeclaration>): void {
    const exportedDeclarations = sourceFile.getExportedDeclarations();
    for (const declarations of exportedDeclarations.values()) {
      for (const declaration of declarations) {
        if (declaration.isKind(SyntaxKind.ClassDeclaration)) {
          const name = declaration.getName();
          if (name && !allLibraryClasses.has(name)) {
            allLibraryClasses.set(name, declaration);
          }
        }
      }
    }

    for (const classDecl of sourceFile.getClasses()) {
      const name = classDecl.getName();
      if (name && !allLibraryClasses.has(name)) {
        allLibraryClasses.set(name, classDecl);
      }
    }
  }

  private buildLibraryComponentToModuleMap(
    libraryFiles: Array<{ importPath: string; sourceFile: SourceFile }>,
    allLibraryClasses: Map<string, ClassDeclaration>,
    typeChecker: TypeChecker
  ): LibraryModuleMap {
    const componentToModuleMap: LibraryModuleMap = new Map();

    for (const { importPath, sourceFile } of libraryFiles) {
      withValidSourceFile(
        sourceFile,
        () =>
          buildComponentToModuleMap(
            { index: this.index, logger: this.logger, rescanned: this.rescanned },
            sourceFile,
            importPath,
            componentToModuleMap,
            allLibraryClasses,
            typeChecker
          ),
        `module mapping for ${importPath}`,
        this.logger
      );
    }

    return componentToModuleMap;
  }

  private async indexLibraryDeclarations(
    libraryFiles: Array<{ importPath: string; sourceFile: SourceFile }>,
    componentToModuleMap: LibraryModuleMap
  ): Promise<void> {
    for (const { importPath, sourceFile } of libraryFiles) {
      await withValidSourceFile(
        sourceFile,
        async () => await this._indexDeclarationsInFile(sourceFile, importPath, componentToModuleMap),
        `declarations indexing for ${importPath}`,
        this.logger
      ).result;
    }
  }

  /** Creates and indexes one Angular element read from a library declaration. */
  private async _createAndIndexElementData(request: {
    className: string;
    elementType: "component" | "directive" | "pipe";
    selector: string;
    isStandalone: boolean;
    /** The specifier the element is imported from. */
    importPath: string;
    componentToModuleMap: Map<string, { moduleName: string; importPath: string; exportCount: number }>;
    /** The file the class is declared in, which is not the entry point it is reached through. */
    absoluteFilePath: string;
    /** What a template may write on it, as its own declaration gives it. */
    api: import("../core/element-api").ElementApi;
  }): Promise<void> {
    const { className, elementType, selector, isStandalone, importPath, componentToModuleMap, absoluteFilePath, api } =
      request;
    const exportingModule = componentToModuleMap.get(className);
    const individualSelectors = await parseAngularSelector(selector);

    let finalImportPath = importPath;
    let finalImportName = className;

    if (exportingModule) {
      finalImportPath = exportingModule.importPath;
      finalImportName = isStandalone ? className : exportingModule.moduleName;
    }

    // For standalone external components, ensure we only store the one with the shortest import path.
    if (isStandalone) {
      const bestPath = this._handleStandaloneExternalComponent(
        className,
        elementType,
        finalImportPath,
        individualSelectors
      );
      if (bestPath === null) {
        return;
      }
      finalImportPath = bestPath;
    }

    const elementData = new AngularElementData({
      path: finalImportPath,
      name: finalImportName,
      type: elementType,
      originalSelector: selector,
      selectors: individualSelectors,
      isStandalone,
      isExternal: true,
      exportingModuleName: !isStandalone && exportingModule ? exportingModule.moduleName : undefined,
      absolutePath: absoluteFilePath,
      inputs: api.inputs,
      outputs: api.outputs,
      contentSelectors: api.contentSelectors,
      hostDirectives: api.hostDirectives,
    });

    for (const sel of individualSelectors) {
      this.index.selectors.insert(sel, elementData);
    }
    this.rescanned?.elements.add(elementIdentityKey(elementData));

    const via = exportingModule ? `via ${exportingModule.moduleName}` : "directly";
    const standaloneTag = isStandalone ? "standalone" : "non-standalone";
    this.logger.info(
      `[NodeModulesIndexer] Indexed ${standaloneTag} ${elementType}: ${className} (${selector}) ${via} from ${finalImportPath}. Import target: ${finalImportName}`
    );
  }

  /** Records the bundles an entry point exports. */
  private indexBundles(sourceFile: SourceFile, importPath: string): void {
    this.index.addLibraryPath(importPath);

    for (const [name, declarations] of sourceFile.getExportedDeclarations()) {
      if (name.startsWith("ɵ")) {
        continue;
      }

      for (const declared of declarations) {
        const members = bundleMembersOf(declared);
        if (members.length > 0) {
          this.index.addBundle(name, { importPath, absolutePath: sourceFile.getFilePath(), members });
          this.rescanned?.bundles.add(moduleEntryKey(name, importPath));
          this.logger.debug(`[ExternalBundles] ${importPath} exports ${name} holding ${members.join(", ")}`);
          break;
        }
      }
    }
  }

  /** Keeps the shortest public import path for a standalone library element. */
  private _handleStandaloneExternalComponent(
    className: string,
    elementType: "component" | "directive" | "pipe",
    currentImportPath: string,
    selectors: string[]
  ): string | null {
    // Use a representative selector to find existing candidates to avoid iterating over all selectors.
    const representativeSelector = selectors.length > 0 ? selectors[0] : "";
    if (!representativeSelector) {
      return currentImportPath;
    }

    const existingCandidates = this.index.selectors.findAll(representativeSelector);
    const existingElement = existingCandidates.find((c) => c.name === className);

    if (existingElement) {
      if (currentImportPath.length >= existingElement.path.length) {
        this.logger.debug(
          `[NodeModulesIndexer] Skipping standalone ${elementType} ${className} from ${currentImportPath} because a better candidate from ${existingElement.path} already exists.`
        );
        return null;
      }

      this.logger.debug(
        `[NodeModulesIndexer] Found better path for standalone ${elementType} ${className}. Replacing ${existingElement.path} with ${currentImportPath}.`
      );
      for (const sel of existingElement.selectors) {
        this.index.selectors.remove(sel, existingElement.path, existingElement.name);
      }
    }

    return currentImportPath;
  }

  private async _indexDeclarationsInFile(
    sourceFile: SourceFile,
    importPath: string,
    componentToModuleMap: LibraryModuleMap
  ) {
    try {
      this.indexBundles(sourceFile, importPath);
      const classDeclarations = collectClassDeclarations(sourceFile);

      for (const classDecl of classDeclarations.values()) {
        const className = classDecl.getName();
        if (!className || className.startsWith("ɵ")) {
          continue;
        }

        const elementInfo = this.sourceReader.analyzeAngularElement(classDecl);
        if (elementInfo) {
          // For re-exported classes, use the actual declaration rather than the barrel.
          const actualSourceFile = classDecl.getSourceFile();
          const actualAbsoluteFilePath = actualSourceFile.getFilePath();

          await this._createAndIndexElementData({
            className,
            elementType: elementInfo.elementType,
            selector: elementInfo.selector,
            isStandalone: elementInfo.isStandalone,
            importPath,
            componentToModuleMap,
            absoluteFilePath: actualAbsoluteFilePath,
            api: elementInfo.api,
          });
        }
      }
    } catch (error) {
      try {
        this.logger.error(
          `Error indexing declarations in file ${sourceFile.getFilePath()}: ${(error as Error).message}`
        );
      } catch {
        this.logger.error(`Error indexing declarations in forgotten SourceFile node: ${(error as Error).message}`);
      }
    }
  }
}
