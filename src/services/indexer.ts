/**
 * Angular Indexer Service
 * Coordinates source reading, project and library indexing, persistence, and watching.
 * @module
 */

import * as path from "node:path";
import { Project } from "ts-morph";

import type { CacheStore } from "../core/cache";
import { type CancellationSignal, neverCancelled } from "../core/cancellation";
import type { BundleEntry } from "../core/element-index";
import { AngularElementIndex, type ModuleExportEntries, type ModuleImportOrigin } from "../core/element-index";
import type { Disposable } from "../core/events";
import { Emitter, type EventSource } from "../core/events";
import type { FileSystem } from "../core/file-system";
import type { FileChange, FileWatcherFactory } from "../core/file-watching";
import type { InstrumentedLogger } from "../core/logging";
import type { ProgressHost, ProgressReporter } from "../core/progress";
import { type ProjectBoundaries, type ProjectScope, projectSourceQueries, rootOnlyScope } from "../core/source-files";
import type { AngularElementData } from "../types";
import { debounce } from "../utils/debounce";
import { IndexerCache, type TemplateOwner } from "./indexer-cache";
import { generateHash, logMemoryUsage, removeAllSourceFiles } from "./indexer-utils";
import { LibraryIndexer } from "./library-indexer";
import { indexProjectModules } from "./ngmodule-index";
import { ProjectFileIndexer } from "./project-file-indexer";
import { AngularSourceReader } from "./source-reader";

/**
 * Glob (relative to the project root) matching dependency manifests and lock files.
 * A change to any of these means installed packages may have changed, so the
 * external library index must be refreshed. The glob is intentionally
 * non-recursive so nested `node_modules/**\/package.json` files are ignored.
 */
const DEPENDENCY_MANIFEST_NAMES = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;

/** Installs touch dependency manifests several times; coalesce each burst. */
const DEPENDENCY_REINDEX_DEBOUNCE_MS = 2000;

/** Maximum number of project source files read at the same time. */
const FILE_FILTER_CONCURRENCY = 8;

/** Ports one indexer reads and writes through. */
export interface AngularIndexerOptions {
  /** Where this project's index is persisted between sessions. */
  cacheStore: CacheStore;
  /** Where this indexer reports progress, timings, and failures. */
  logger: InstrumentedLogger;
  /** How this indexer reaches the disk. */
  fileSystem: FileSystem;
  /** Where long operations report their progress. */
  progressHost: ProgressHost;
  /** How this indexer learns that a watched file changed. */
  fileWatchers: FileWatcherFactory;
  /**
   * Recognizes the packages nested inside this project, which its index must not
   * reach into. Without one the scan indexes everything below the root, which is what
   * it did before nested packages were told apart.
   */
  boundaries?: ProjectBoundaries;
}

/** Coordinates the project's Angular index and exposes its read-side API. */
export class AngularIndexer {
  /** The ts-morph project instance. */
  project: Project;
  /** Selectors, per-file element records, and module maps. */
  private readonly index = new AngularElementIndex();
  /** External template path to the component source that declares it. */
  private readonly templateOwners = new Map<string, TemplateOwner>();
  /** The source-file subscription for the project, or `null` while it is not watching. */
  public fileWatcher: Disposable | null = null;
  /** Watches dependency manifests and lock files. */
  private dependencyWatcher: Disposable | null = null;
  private isReindexingDependencies: boolean = false;
  private readonly _onDidIndexNodeModules = new Emitter<void>();
  private readonly _onDidChangeIndex = new Emitter<void>();
  /** Fires after `node_modules` are re-indexed because a dependency manifest changed. */
  public readonly onDidIndexNodeModules: EventSource<void> = this._onDidIndexNodeModules.event;
  /** Fires whenever the selector index changes. */
  public readonly onDidChangeIndex: EventSource<void> = this._onDidChangeIndex.event;
  private projectRootPath: string = "";
  /** The root together with the directories its `paths` aliases map in. */
  private scope: ProjectScope = rootOnlyScope("");
  private isIndexing: boolean = false;

  public workspaceFileCacheKey: string = "";
  public workspaceIndexCacheKey: string = "";
  public workspaceModulesCacheKey: string = "";
  public workspaceExternalModulesExportsCacheKey: string = "";
  public workspaceBundlesCacheKey: string = "";
  public workspaceTemplateOwnersCacheKey: string = "";

  private readonly fileSystem: FileSystem;
  private readonly progressHost: ProgressHost;
  private readonly cacheStore: CacheStore;
  private readonly logger: InstrumentedLogger;
  private readonly fileWatchers: FileWatcherFactory;
  private readonly boundaries: ProjectBoundaries | undefined;

  private readonly cache: IndexerCache;
  private projectFileIndexer!: ProjectFileIndexer;
  private libraryIndexer!: LibraryIndexer;

  /**
   * Every port is injected: the indexer runs under the Extension Host and under the
   * language server, which has neither `workspace.findFiles` nor notification progress
   * nor a workspace memento, and it must not reach for `vscode` on its own.
   */
  constructor(options: AngularIndexerOptions) {
    this.fileSystem = options.fileSystem;
    this.progressHost = options.progressHost;
    this.cacheStore = options.cacheStore;
    this.logger = options.logger;
    this.fileWatchers = options.fileWatchers;
    this.boundaries = options.boundaries;
    this.project = new Project({
      useInMemoryFileSystem: false,
      skipAddingFilesFromTsConfig: true,
    });
    this.cache = new IndexerCache({
      cacheStore: this.cacheStore,
      index: this.index,
      templateOwners: this.templateOwners,
      logger: this.logger,
      projectRootPath: () => this.projectRootPath,
      keys: () => ({
        file: this.workspaceFileCacheKey,
        index: this.workspaceIndexCacheKey,
        modules: this.workspaceModulesCacheKey,
        externalModulesExports: this.workspaceExternalModulesExportsCacheKey,
        bundles: this.workspaceBundlesCacheKey,
        templateOwners: this.workspaceTemplateOwnersCacheKey,
      }),
    });
    this.createIndexingHelpers();
  }

  /** Sets the root path of the project to be indexed. */
  public setProjectRoot(projectPath: string) {
    this.setProjectScope(rootOnlyScope(projectPath));
  }

  /**
   * Sets everything this project indexes: its root, and the directories outside it that
   * its TypeScript configuration maps in.
   *
   * The cache keys are derived from the root alone, which is why {@link ProjectRuntime}
   * puts the alias roots into the cache fingerprint instead: a project whose `paths`
   * changed has the same key and an index that no longer describes it.
   */
  public setProjectScope(scope: ProjectScope, tsConfigFilePath?: string) {
    this.scope = scope;
    const projectPath = scope.rootPath;
    this.projectRootPath = projectPath;

    // Hand TypeScript the config itself: `paths` inherited through `extends` resolve
    // against the config that declared them. Its files are not added — this project
    // indexes what it scans, not what a tsconfig includes.
    this.project = this.createProject(tsConfigFilePath);

    const projectHash = generateHash(projectPath).replace(/[^a-zA-Z0-9_]/g, "");
    this.workspaceFileCacheKey = `angularFileCache_${projectHash}`;
    this.workspaceIndexCacheKey = `angularSelectorToDataIndex_${projectHash}`;
    this.workspaceModulesCacheKey = `angularModulesCache_${projectHash}`;
    this.workspaceExternalModulesExportsCacheKey = `angularExternalModulesExports_${projectHash}`;
    this.workspaceBundlesCacheKey = `angularBundles_${projectHash}`;
    this.workspaceTemplateOwnersCacheKey = `angularTemplateOwners_${projectHash}`;
    this.logger.info(
      `AngularIndexer: Project root set to ${projectPath}. Cache keys: ${this.workspaceFileCacheKey}, ${this.workspaceIndexCacheKey}, ${this.workspaceModulesCacheKey}, ${this.workspaceExternalModulesExportsCacheKey}`
    );
    if (scope.aliasRoots.length > 0) {
      this.logger.info(`AngularIndexer: Also indexing aliased sources under ${scope.aliasRoots.join(", ")}`);
    }
    this.createIndexingHelpers();
  }

  /** A broken tsconfig loses specifier resolution, not the entire index. */
  private createProject(tsConfigFilePath: string | undefined): Project {
    if (!tsConfigFilePath) {
      return new Project({ useInMemoryFileSystem: false, skipAddingFilesFromTsConfig: true });
    }

    try {
      return new Project({ useInMemoryFileSystem: false, skipAddingFilesFromTsConfig: true, tsConfigFilePath });
    } catch (error) {
      this.logger.warn(
        `AngularIndexer: Could not read ${tsConfigFilePath} (${(error as Error).message}); module specifiers will resolve without it.`
      );
      return new Project({ useInMemoryFileSystem: false, skipAddingFilesFromTsConfig: true });
    }
  }

  /** Rebinds helpers to the current ts-morph project and project scope. */
  private createIndexingHelpers(): void {
    const sourceReader = new AngularSourceReader(this.project, this.projectRootPath, this.logger);
    const save = () => this.saveIndexToWorkspace();
    const expandModules = () => this.expandAllModuleExports();
    this.projectFileIndexer = new ProjectFileIndexer({
      project: this.project,
      index: this.index,
      templateOwners: this.templateOwners,
      sourceReader,
      logger: this.logger,
      scope: this.scope,
      boundaries: this.boundaries,
      save,
      expandModules,
    });
    this.libraryIndexer = new LibraryIndexer({
      project: this.project,
      index: this.index,
      sourceReader,
      logger: this.logger,
      progressHost: this.progressHost,
      projectRootPath: this.projectRootPath,
      save,
      expandModules,
    });
  }

  /** Starts watching the project's sources and dependency manifests. */
  initializeWatcher(): void {
    if (this.fileWatcher) {
      this.fileWatcher.dispose();
      this.fileWatcher = null;
    }
    if (!this.projectRootPath) {
      this.logger.error("AngularIndexer: Cannot initialize watcher, projectRootPath not set.");
      return;
    }

    // The watch pattern cannot exclude anything, so an install or a build would
    // otherwise push every written .ts through a full parse and index save.
    // One watcher per directory of the scope: an aliased library is edited as often as
    // anything under the root, and an index that only followed the root would go stale
    // exactly where the user cannot see it happening.
    const watchers = [this.projectRootPath, ...this.scope.aliasRoots].map((root) =>
      this.fileWatchers.watch({ root, recursive: true, extensions: [".ts"] }, (change) =>
        this.handleSourceChange(change)
      )
    );
    this.fileWatcher = {
      dispose: () => {
        for (const watcher of watchers) {
          watcher.dispose();
        }
      },
    };

    this.logger.info(
      `AngularIndexer: Source watcher initialized for ${[this.projectRootPath, ...this.scope.aliasRoots].join(", ")}`
    );

    this.initializeDependencyWatcher();
  }

  /** Applies one watched source change to the index. */
  private async handleSourceChange({ filePath, kind }: FileChange): Promise<void> {
    if (!(await this.isIndexableProjectFile(filePath))) {
      return;
    }

    this.logger.info(`Watcher (${path.basename(this.projectRootPath)}): File ${kind}d: ${filePath}`);
    if (kind === "delete") {
      await this.projectFileIndexer.removeFromIndex(filePath);
      const sourceFile = this.project.getSourceFile(filePath);
      if (sourceFile) {
        this.project.removeSourceFile(sourceFile);
      }
    } else {
      await this.updateFileIndex(filePath);
    }
    this._onDidChangeIndex.fire();
  }

  private isIndexableProjectFile(filePath: string): Promise<boolean> {
    return this.projectFileIndexer.isIndexableProjectFile(filePath);
  }

  private async updateFileIndex(
    filePath: string,
    options: { force?: boolean; save?: boolean; modules?: boolean; deferAliasExpansion?: boolean } = {}
  ): Promise<void> {
    await this.projectFileIndexer.updateFileIndex(filePath, options);
  }

  /** Refreshes external libraries after installed packages change. */
  private initializeDependencyWatcher(): void {
    if (this.dependencyWatcher) {
      this.dependencyWatcher.dispose();
      this.dependencyWatcher = null;
    }

    const handler = debounce(() => {
      void this.reindexNodeModulesAfterDependencyChange();
    }, DEPENDENCY_REINDEX_DEBOUNCE_MS);

    this.dependencyWatcher = this.fileWatchers.watch(
      { root: this.projectRootPath, recursive: false, fileNames: DEPENDENCY_MANIFEST_NAMES },
      handler
    );

    this.logger.info(`AngularIndexer: Dependency watcher initialized for ${this.projectRootPath}`);
  }

  /** Re-indexes libraries, unless a full index or another dependency scan is running. */
  private async reindexNodeModulesAfterDependencyChange(): Promise<void> {
    if (this.isIndexing || this.isReindexingDependencies) {
      this.logger.debug(
        `[DependencyWatcher] Skipping reindex for ${path.basename(this.projectRootPath)}: indexing already in progress.`
      );
      return;
    }

    this.isReindexingDependencies = true;
    try {
      this.logger.info(`🔄 Dependencies changed for ${path.basename(this.projectRootPath)}, re-indexing libraries...`);
      await this.indexNodeModules();
      this._onDidIndexNodeModules.fire();
      this._onDidChangeIndex.fire();
    } catch (error) {
      this.logger.error("[DependencyWatcher] Error re-indexing libraries after dependency change:", error as Error);
    } finally {
      this.isReindexingDependencies = false;
    }
  }

  /** Generates a full index of the project. */
  async generateFullIndex(
    progress?: ProgressReporter,
    cancellation: CancellationSignal = neverCancelled
  ): Promise<Map<string, AngularElementData>> {
    if (this.isIndexing) {
      this.logger.info(`AngularIndexer (${path.basename(this.projectRootPath)}): Already indexing, skipping...`);
      return new Map(this.index.selectors.getAllElements().map((e) => [e.originalSelector, e]));
    }

    const timerName = `generateFullIndex:${path.basename(this.projectRootPath)}`;
    this.logger.startTimer(timerName);

    const initialMemory = this.logger.getPerformanceMetrics();
    this.logger.info(`Starting full index - Memory: ${Math.round(initialMemory.memoryUsage.heapUsed / 1024 / 1024)}MB`);

    this.isIndexing = true;
    try {
      this.logger.info(`AngularIndexer (${path.basename(this.projectRootPath)}): Starting full index generation...`);
      if (!this.projectRootPath) {
        this.logger.error("AngularIndexer.generateFullIndex: projectRootPath not set. Aborting.");
        return new Map();
      }

      removeAllSourceFiles(this.project, "full index", this.logger);
      this.index.clear();
      this.templateOwners.clear();

      progress?.report({ message: "Discovering project files..." });
      const searches = await Promise.all(
        projectSourceQueries(this.scope, this.boundaries).map((query) => this.fileSystem.findFiles(query))
      );
      const projectTsFiles = Array.from(new Set(searches.flat()));
      this.logger.info(
        `AngularIndexer (${path.basename(this.projectRootPath)}): Found ${projectTsFiles.length} project files.`
      );

      progress?.report({ message: "Filtering project files..." });
      const candidateFiles = await this._filterRelevantFiles(projectTsFiles);

      const moduleFiles = candidateFiles.filter((filePath) => filePath.endsWith(".module.ts"));
      const componentFiles = candidateFiles.filter((filePath) => !filePath.endsWith(".module.ts"));

      this.logger.info(
        `AngularIndexer (${path.basename(this.projectRootPath)}): Found ${
          candidateFiles.length
        } potential Angular files (${moduleFiles.length} modules, ${componentFiles.length} components/directives/pipes).`
      );

      progress?.report({ message: "Indexing project modules..." });
      await indexProjectModules(
        { project: this.project, index: this.index, logger: this.logger, projectRootPath: this.projectRootPath },
        moduleFiles
      );

      progress?.report({ message: "Indexing project components..." });
      const batchSize = 20;
      for (let i = 0; i < componentFiles.length; i += batchSize) {
        if (cancellation.isCancelled) {
          return this.abandonIndexing();
        }
        const batch = componentFiles.slice(i, i + batchSize);
        // Sequentially process files in a batch to avoid overwhelming ts-morph or fs.
        for (const filePath of batch) {
          await this.updateFileIndex(filePath, { deferAliasExpansion: true });
        }
        this.logger.info(
          `AngularIndexer (${path.basename(this.projectRootPath)}): Indexed component batch ${
            Math.floor(i / batchSize) + 1
          }/${Math.ceil(componentFiles.length / batchSize)}`
        );
      }

      const totalElements = this.index.selectors.getAllElements().length;
      this.logger.info(`AngularIndexer (${path.basename(this.projectRootPath)}): Indexed ${totalElements} elements.`);

      if (cancellation.isCancelled) {
        return this.abandonIndexing();
      }

      await this.indexNodeModules(progress, cancellation);

      if (cancellation.isCancelled) {
        return this.abandonIndexing();
      }

      // Expansion must happen after all project and library modules are indexed.
      progress?.report({ message: "Expanding module exports..." });
      this.expandAllModuleExports();

      await this.saveIndexToWorkspace();

      this._onDidChangeIndex.fire();

      logMemoryUsage("Full index completed", initialMemory, this.logger);

      return new Map(this.index.selectors.getAllElements().map((e) => [e.originalSelector, e]));
    } finally {
      this.isIndexing = false;
      this.logger.stopTimer(timerName);
    }
  }

  /** Drops the half-built index of a cancelled scan. */
  private abandonIndexing(): Map<string, AngularElementData> {
    this.logger.info(`AngularIndexer (${path.basename(this.projectRootPath)}): Full index cancelled.`);
    this.index.clear();
    this.templateOwners.clear();
    removeAllSourceFiles(this.project, "cancelled index", this.logger);
    return new Map();
  }

  /** Quickly filters files before the full Angular source read. */
  private async _filterRelevantFiles(
    filePaths: string[],
    readFile: (filePath: string) => Promise<string> = (filePath) => this.fileSystem.readFile(filePath)
  ): Promise<string[]> {
    // A cheap gate before ts-morph, not a parse: what survives it is read properly. The
    // second pattern is for a file that declares no Angular element at all and exports
    // only `[FooDirective, FooComponent] as const`, which `imports: [...]` may name.
    const angularDecoratorRegex = /@(Component|Directive|Pipe|NgModule)\s*\(/;
    const bundleRegex = /export\s+const\s+\w+\s*(?::[^=]+)?=\s*\[/;
    const { default: pLimit } = await import("p-limit");
    const limit = pLimit(FILE_FILTER_CONCURRENCY);
    const results = await limit.map(filePaths, async (filePath) => {
      try {
        const content = await readFile(filePath);
        if (angularDecoratorRegex.test(content) || bundleRegex.test(content)) {
          return filePath;
        }
      } catch (error) {
        this.logger.error(`Could not read file ${filePath} during filtering:`, error as Error);
      }
      return null;
    });

    return results.filter((filePath): filePath is string => filePath !== null);
  }

  /** Loads the index from the persisted cache. */
  async loadFromWorkspace(): Promise<boolean> {
    return this.cache.load(() => this.expandAllModuleExports());
  }

  /** Saves the index to the persisted cache. */
  private async saveIndexToWorkspace(): Promise<void> {
    await this.cache.save(() => this.projectFileIndexer.refreshLoadedTemplateOwners());
  }

  /** Gets all elements for a given selector. */
  getElements(selector: string): AngularElementData[] {
    return this.index.getElements(selector);
  }

  /** Gets all exported entities from an external module. */
  getExternalModuleExports(moduleName: string, origin?: ModuleImportOrigin): Set<string> | undefined {
    return this.index.getModuleExports(moduleName, origin);
  }

  /** Every declaration indexed under a module name. */
  getModuleEntries(moduleName: string): ModuleExportEntries | undefined {
    return this.index.getModuleEntries(moduleName);
  }

  /** The bundles that hold one of these classes. */
  bundlesHolding(names: Iterable<string>, absolutePath?: string): Map<string, BundleEntry[]> {
    return this.index.bundlesHolding(names, absolutePath);
  }

  /** Resolves a specifier through TypeScript when module identity requires it. */
  private resolveModuleSpecifier(fromFile: string, specifier: string): string | undefined {
    try {
      const sourceFile = this.project.getSourceFile(fromFile) ?? this.project.addSourceFileAtPath(fromFile);
      const declaration = sourceFile
        .getImportDeclarations()
        .find((candidate) => candidate.getModuleSpecifierValue() === specifier);
      return declaration?.getModuleSpecifierSourceFile()?.getFilePath();
    } catch {
      return undefined;
    }
  }

  /** Expands all direct module exports into their transitive export surface. */
  private expandAllModuleExports(): void {
    this.logger.info(`[AngularIndexer] Starting module export expansion for ${this.index.moduleExports.size} modules`);

    const aliasNames = new Set(
      [...this.index.files.values()].flatMap(({ elements }) =>
        elements.flatMap((element) => element.exportAliases ?? [])
      )
    );

    // Expansion reads direct exports and writes `expanded`, never the other way round,
    // so running it again after a module changes produces the current answer.
    for (const [moduleName, entries] of this.index.moduleExports) {
      for (const [importPath, entry] of entries) {
        const aliases = aliasNames.size ? { names: aliasNames, exports: new Set<string>() } : undefined;
        const expandedExports = this.index.expandModuleExports(
          moduleName,
          entry,
          new Set<string>(),
          (fromFile, spec) => this.resolveModuleSpecifier(fromFile, spec),
          aliases
        );

        this.logger.debug(
          `[AngularIndexer] Expanded ${moduleName} (${importPath}): [${Array.from(entry.exports).join(", ")}] -> [${Array.from(expandedExports).join(", ")}]`
        );

        entry.expanded = expandedExports;
        entry.expandedAliasExports = aliases?.exports.size ? aliases.exports : undefined;
      }
    }

    this.logger.info(
      `[AngularIndexer] Expanded ${this.index.moduleExports.size} module exports to include transitive dependencies`
    );
  }

  /** Indexes all Angular libraries in `node_modules`. */
  public async indexNodeModules(
    progress?: ProgressReporter,
    cancellation: CancellationSignal = neverCancelled
  ): Promise<void> {
    await this.libraryIndexer.indexNodeModules(progress, cancellation);
  }

  /** Gets all indexed selectors. */
  getAllSelectors(): string[] {
    return this.index.getAllSelectors();
  }

  /** Returns the component source that declares an external template. */
  getTemplateOwner(templateFilePath: string): string | undefined {
    return this.templateOwners.get(path.resolve(templateFilePath))?.componentFilePath;
  }

  /** Searches for selectors with a given prefix. */
  searchWithSelectors(prefix: string): { selector: string; element: AngularElementData }[] {
    return this.index.searchWithSelectors(prefix);
  }

  /** Disposes the file watchers and clears the in-memory index. */
  dispose() {
    if (this.fileWatcher) {
      this.fileWatcher.dispose();
      this.fileWatcher = null;
    }
    if (this.dependencyWatcher) {
      this.dependencyWatcher.dispose();
      this.dependencyWatcher = null;
    }
    this._onDidIndexNodeModules.dispose();
    this._onDidChangeIndex.dispose();
    this.index.clear();
    this.templateOwners.clear();
    removeAllSourceFiles(this.project, "dispose", this.logger);
  }
}
