import * as fs from "node:fs";
import * as path from "node:path";

import type { CacheStore } from "../core/cache";
import type {
  AngularElementIndex,
  BundleEntry,
  ModuleExportEntry,
  ModuleExportInfo,
  ModuleExportOrigin,
} from "../core/element-index";
import type { InstrumentedLogger } from "../core/logging";
import { elementIdentityKey } from "../core/selector-trie";
import { AngularElementData, type ComponentInfo, type FileElementsInfo } from "../types";
import { parseAngularSelector } from "../utils/angular";
import { isPathInside } from "../utils/path";
import { generateHash } from "./indexer-utils";

/** Persisted evidence that an external template belongs to one component source. */
export interface TemplateOwner {
  componentFilePath: string;
  sourceHash: string;
}

type StoredModuleExports = Array<{
  importPath: string;
  absolutePath?: string;
  declarationPath?: string;
  exports: string[];
  origins?: [string, ModuleExportOrigin[]][];
  external?: boolean;
}>;

export interface WorkspaceCacheKeys {
  file: string;
  index: string;
  modules: string;
  externalModulesExports: string;
  bundles: string;
  templateOwners: string;
}

interface IndexerCacheOptions {
  cacheStore: CacheStore;
  index: AngularElementIndex;
  templateOwners: Map<string, TemplateOwner>;
  logger: InstrumentedLogger;
  projectRootPath: () => string;
  keys: () => WorkspaceCacheKeys;
}

/** Loads and saves the index without owning scanning or query behaviour. */
export class IndexerCache {
  constructor(private readonly options: IndexerCacheOptions) {}

  /** Loads the index from the persisted cache. */
  async load(expandModules: () => void): Promise<boolean> {
    const { cacheStore, index, templateOwners, logger } = this.options;
    const projectRootPath = this.options.projectRootPath();
    const keys = this.options.keys();
    if (!projectRootPath || !keys.file || !keys.index || !keys.templateOwners) {
      logger.error("AngularIndexer.loadFromWorkspace: projectRootPath or cache keys not set. Cannot load.");
      return false;
    }

    templateOwners.clear();
    try {
      const workspaceData = this.retrieveWorkspaceData(cacheStore, keys);
      if (!workspaceData.storedCache || !workspaceData.storedIndex || !workspaceData.storedTemplateOwners) {
        this.logNoCacheFound(projectRootPath);
        return false;
      }
      if (!this.loadTemplateOwners(workspaceData)) {
        this.logNoCacheFound(projectRootPath);
        return false;
      }

      await this.loadCacheData(workspaceData);
      this.loadModuleData(workspaceData);
      this.loadExternalModuleExports(workspaceData);
      this.loadBundles(workspaceData);

      // Expansion is redone on load because only direct exports are persisted.
      expandModules();

      // A file moved or deleted while no watcher was running makes the cached import
      // paths untrustworthy; the caller must rebuild from the current filesystem.
      const staleFile = this.findStaleCachedProjectFile();
      if (staleFile) {
        logger.warn(
          `AngularIndexer (${path.basename(
            projectRootPath
          )}): Cache references a changed or missing file (${staleFile}). Discarding cache and forcing a full reindex.`
        );
        index.clear();
        templateOwners.clear();
        return false;
      }

      logger.info(
        `AngularIndexer (${path.basename(projectRootPath)}): Loaded ${index.selectors.size} elements from workspace cache.`
      );
      return true;
    } catch (error) {
      templateOwners.clear();
      logger.error(
        `AngularIndexer (${path.basename(projectRootPath)}): Error loading index from workspace:`,
        error as Error
      );
      this.logNoCacheFound(projectRootPath);
      return false;
    }
  }

  private findStaleCachedProjectFile(): string | null {
    return (
      this.missingModuleFile() ??
      this.missingBundleFile() ??
      this.missingElementFile() ??
      this.missingTemplateOwnerFile()
    );
  }

  private missingModuleFile(): string | null {
    for (const entries of this.options.index.moduleExports.values()) {
      for (const entry of entries.values()) {
        if (!entry.external && entry.absolutePath && !fs.existsSync(entry.absolutePath)) {
          return entry.absolutePath;
        }
      }
    }
    return null;
  }

  private missingBundleFile(): string | null {
    const nodeModulesPath = path.join(this.options.projectRootPath(), "node_modules");
    for (const byPath of this.options.index.bundles.values()) {
      for (const entry of byPath.values()) {
        if (!entry.absolutePath || isPathInside(nodeModulesPath, entry.absolutePath)) {
          continue;
        }
        if (!fs.existsSync(entry.absolutePath)) {
          return entry.absolutePath;
        }
      }
    }
    return null;
  }

  private missingElementFile(): string | null {
    const nodeModulesPath = path.join(this.options.projectRootPath(), "node_modules");
    for (const [filePath, cachedFile] of this.options.index.files) {
      if (isPathInside(nodeModulesPath, filePath)) {
        continue;
      }
      try {
        const currentHash = generateHash(fs.readFileSync(filePath, "utf8"));
        if (currentHash !== cachedFile.hash) {
          return filePath;
        }
      } catch {
        return filePath;
      }
    }
    return null;
  }

  private missingTemplateOwnerFile(): string | null {
    const nodeModulesPath = path.join(this.options.projectRootPath(), "node_modules");
    for (const owner of this.options.templateOwners.values()) {
      if (isPathInside(nodeModulesPath, owner.componentFilePath)) {
        continue;
      }
      try {
        const currentHash = generateHash(fs.readFileSync(owner.componentFilePath, "utf8"));
        if (currentHash !== owner.sourceHash) {
          return owner.componentFilePath;
        }
      } catch {
        return owner.componentFilePath;
      }
    }
    return null;
  }

  private retrieveWorkspaceData(cacheStore: CacheStore, keys: WorkspaceCacheKeys) {
    return {
      storedCache: cacheStore.get<Record<string, FileElementsInfo | ComponentInfo>>(keys.file),
      storedIndex: cacheStore.get<AngularElementData[]>(keys.index),
      storedModules: cacheStore.get<Record<string, ModuleExportInfo[]>>(keys.modules),
      storedExternalModulesExports: cacheStore.get<Record<string, StoredModuleExports>>(keys.externalModulesExports),
      storedBundles: cacheStore.get<{ bundles: Record<string, BundleEntry[]>; libraries: string[] }>(keys.bundles),
      storedTemplateOwners: cacheStore.get<Record<string, TemplateOwner | string>>(keys.templateOwners),
    };
  }

  private loadTemplateOwners(workspaceData: {
    storedTemplateOwners?: Record<string, TemplateOwner | string>;
  }): boolean {
    const templateOwners = this.options.templateOwners;
    templateOwners.clear();
    for (const [templateFilePath, owner] of Object.entries(workspaceData.storedTemplateOwners ?? {})) {
      if (
        typeof owner === "string" ||
        typeof owner.componentFilePath !== "string" ||
        typeof owner.sourceHash !== "string"
      ) {
        templateOwners.clear();
        return false;
      }
      templateOwners.set(path.resolve(templateFilePath), {
        componentFilePath: path.resolve(owner.componentFilePath),
        sourceHash: owner.sourceHash,
      });
    }
    return true;
  }

  private async loadCacheData(workspaceData: {
    storedCache: Record<string, FileElementsInfo | ComponentInfo> | undefined;
    storedIndex: AngularElementData[] | undefined;
  }): Promise<void> {
    if (!workspaceData.storedCache || !workspaceData.storedIndex) {
      return;
    }

    this.options.index.replaceFiles(this.convertCacheFormat(workspaceData.storedCache));

    this.options.index.selectors.clear();
    this.options.index.moduleExports.clear();

    for (const value of workspaceData.storedIndex) {
      await this.loadIndexElement(value);
    }
  }

  private convertCacheFormat(
    storedCache: Record<string, FileElementsInfo | ComponentInfo>
  ): Map<string, FileElementsInfo> {
    const convertedCache = new Map<string, FileElementsInfo>();

    for (const [filePath, cacheEntry] of Object.entries(storedCache)) {
      if ("elements" in cacheEntry) {
        convertedCache.set(filePath, cacheEntry as FileElementsInfo);
      } else {
        const componentInfo = cacheEntry as ComponentInfo;
        convertedCache.set(filePath, {
          filePath: filePath,
          lastModified: componentInfo.lastModified,
          hash: componentInfo.hash,
          elements: [componentInfo],
        });
      }
    }

    return convertedCache;
  }

  private async loadIndexElement(value: AngularElementData): Promise<void> {
    const elementData = new AngularElementData({
      path: value.path,
      name: value.name,
      exportAliases: value.exportAliases,
      type: value.type,
      originalSelector: value.originalSelector,
      selectors: await parseAngularSelector(value.originalSelector),
      isStandalone: value.isStandalone,
      isExternal: value.isExternal ?? value.path.includes("node_modules"),
      exportingModuleName: value.exportingModuleName,
      absolutePath: value.absolutePath,
      // Absent in a cache written before these were read, which is why they stay
      // undefined rather than becoming empty: an element that declares no inputs and one
      // whose inputs nobody has read are not the same answer.
      inputs: value.inputs,
      outputs: value.outputs,
      contentSelectors: value.contentSelectors,
      hostDirectives: value.hostDirectives,
    });

    for (const selector of elementData.selectors) {
      this.options.index.selectors.insert(selector, elementData);
    }
  }

  private loadBundles(workspaceData: {
    storedBundles?: { bundles: Record<string, BundleEntry[]>; libraries: string[] };
  }): void {
    if (!workspaceData.storedBundles) {
      return;
    }

    this.options.index.replaceBundles(
      new Map(
        Object.entries(workspaceData.storedBundles.bundles ?? {}).map(([name, entries]) => [
          name,
          new Map(entries.map((entry) => [entry.importPath, entry])),
        ])
      )
    );
    this.options.index.replaceLibraryPaths(workspaceData.storedBundles.libraries ?? []);
  }

  private loadModuleData(workspaceData: { storedModules?: Record<string, ModuleExportInfo[]> }): void {
    if (workspaceData.storedModules) {
      this.options.index.replaceComponentModules(new Map(Object.entries(workspaceData.storedModules)));
    }
  }

  private loadExternalModuleExports(workspaceData: {
    storedExternalModulesExports?: Record<string, StoredModuleExports>;
  }): void {
    if (!workspaceData.storedExternalModulesExports) {
      return;
    }

    this.options.index.moduleExports.clear();
    for (const [moduleName, stored] of Object.entries(workspaceData.storedExternalModulesExports)) {
      for (const entry of readStoredModuleExports(stored)) {
        this.options.index.addModuleExports(moduleName, entry);
      }
    }
  }

  /** Saves the index to the persisted cache. */
  async save(refreshTemplateOwners: () => void): Promise<void> {
    const { cacheStore, index, templateOwners, logger } = this.options;
    const projectRootPath = this.options.projectRootPath();
    const keys = this.options.keys();
    if (!projectRootPath || !keys.file || !keys.index || !keys.templateOwners) {
      logger.error("AngularIndexer.saveIndexToWorkspace: projectRootPath or cache keys not set. Cannot save.");
      return;
    }
    try {
      refreshTemplateOwners();
      await cacheStore.set(keys.file, Object.fromEntries(index.files));

      // A list, not a map keyed by selector: two directives can carry the same selector
      // — `[tuiSlot]` is both `TuiAppBarDirective` and `TuiBlockStatusDirective` — and
      // keying by it kept whichever was written last, so the fix offered for that token
      // depended on the order the scan happened to run in.
      const serializableElements = uniqueByIdentity(index.selectors.getAllElements());

      await cacheStore.set(keys.index, serializableElements);
      await cacheStore.set(keys.modules, Object.fromEntries(index.componentModules));

      // Persist direct exports only; expansion is redone on load. Resolved specifiers are
      // deliberately omitted because a tsconfig alias may have moved while offline.
      const serializableExternalModules = Object.fromEntries(
        Array.from(index.moduleExports.entries()).map(([moduleName, entries]) => [
          moduleName,
          Array.from(entries.values()).map((entry) => ({
            importPath: entry.importPath,
            absolutePath: entry.absolutePath,
            declarationPath: entry.declarationPath,
            exports: Array.from(entry.exports),
            origins: entry.origins
              ? Array.from(entry.origins.entries(), ([name, origins]) => [
                  name,
                  origins.map((origin) => ({ specifier: origin.specifier })),
                ])
              : undefined,
            external: entry.external,
          })),
        ])
      );
      await cacheStore.set(keys.externalModulesExports, serializableExternalModules);

      const serializableBundles = Object.fromEntries(
        Array.from(index.bundles.entries()).map(([name, byPath]) => [name, [...byPath.values()]])
      );
      await cacheStore.set(keys.bundles, {
        bundles: serializableBundles,
        libraries: [...index.libraryPaths],
      });
      await cacheStore.set(keys.templateOwners, Object.fromEntries(templateOwners));
    } catch (error) {
      logger.error(
        `AngularIndexer (${path.basename(projectRootPath)}): Error saving index to workspace:`,
        error as Error
      );
    }
  }

  private logNoCacheFound(projectRootPath: string): void {
    this.options.logger.info(`AngularIndexer (${path.basename(projectRootPath)}): No valid cache found in workspace.`);
  }
}

function readStoredModuleExports(stored: StoredModuleExports): ModuleExportEntry[] {
  if (!Array.isArray(stored)) {
    return [];
  }

  return stored.map((entry) => ({
    importPath: entry.importPath,
    absolutePath: entry.absolutePath,
    declarationPath: entry.declarationPath,
    exports: new Set(entry.exports),
    origins: entry.origins ? new Map(entry.origins) : undefined,
    external: entry.external,
  }));
}

/** An element appears once per selector in the trie, but only once in the cache. */
function uniqueByIdentity(elements: AngularElementData[]): AngularElementData[] {
  const byIdentity = new Map<string, AngularElementData>();
  for (const element of elements) {
    byIdentity.set(elementIdentityKey(element), element);
  }
  return Array.from(byIdentity.values());
}
