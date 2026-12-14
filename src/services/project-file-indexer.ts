import * as fs from "node:fs";
import * as path from "node:path";
import type { Project } from "ts-morph";

import { bundleMembersOf } from "../core/bundles";
import type { AngularElementIndex } from "../core/element-index";
import { findExternalTemplateUrl } from "../core/inline-template";
import type { InstrumentedLogger } from "../core/logging";
import { isOwnProjectSourceFile, type ProjectBoundaries, type ProjectScope } from "../core/source-files";
import { AngularElementData, type ComponentInfo, type FileElementsInfo } from "../types";
import { parseAngularSelector } from "../utils/angular";
import { normalizePath } from "../utils/path";
import type { TemplateOwner } from "./indexer-cache";
import { generateHash } from "./indexer-utils";
import { processProjectModuleFile, projectModulePath } from "./ngmodule-index";
import type { AngularSourceReader } from "./source-reader";

interface ProjectFileIndexerOptions {
  project: Project;
  index: AngularElementIndex;
  templateOwners: Map<string, TemplateOwner>;
  sourceReader: AngularSourceReader;
  logger: InstrumentedLogger;
  scope: ProjectScope;
  boundaries: ProjectBoundaries | undefined;
  save: () => Promise<void>;
  expandModules: () => void;
}

/** Keeps the index in step with the project's own TypeScript sources. */
export class ProjectFileIndexer {
  private readonly project: Project;
  private readonly index: AngularElementIndex;
  private readonly templateOwners: Map<string, TemplateOwner>;
  private readonly sourceReader: AngularSourceReader;
  private readonly logger: InstrumentedLogger;
  private readonly scope: ProjectScope;
  private readonly boundaries: ProjectBoundaries | undefined;
  private readonly save: () => Promise<void>;
  private readonly expandModules: () => void;
  private readonly projectRootPath: string;

  constructor(options: ProjectFileIndexerOptions) {
    this.project = options.project;
    this.index = options.index;
    this.templateOwners = options.templateOwners;
    this.sourceReader = options.sourceReader;
    this.logger = options.logger;
    this.scope = options.scope;
    this.boundaries = options.boundaries;
    this.save = options.save;
    this.expandModules = options.expandModules;
    this.projectRootPath = options.scope.rootPath;
  }

  /** Updates the index for a single project source file. */
  async updateFileIndex(
    filePath: string,
    options: { force?: boolean; save?: boolean; modules?: boolean; deferAliasExpansion?: boolean } = {}
  ): Promise<void> {
    try {
      if (!(await this.validateFileForIndexing(filePath))) {
        return;
      }

      const { content, hash, lastModified, cachedFile } = this.readFileAndGetMetadata(filePath);

      if (!options.force && this.isFileUpToDate(cachedFile, lastModified, hash)) {
        this.updateCacheTimestamp(filePath, cachedFile, lastModified);
        return;
      }

      await this.removeOldSelectorsFromIndex(cachedFile);
      const parsedElements = this.sourceReader.parseAngularElementsWithTsMorph(filePath, content);
      this.refreshTemplateOwner(filePath);
      this.indexBundlesDeclaredIn(filePath);
      if (options.modules !== false) {
        await this.reindexModulesDeclaredIn(filePath);
      }

      if (parsedElements.length > 0) {
        await this.processAndIndexElements(filePath, parsedElements, lastModified, hash);
      } else {
        this.handleNoElementsFound(filePath);
      }

      if (!options.deferAliasExpansion && exportAliasNamesChanged(cachedFile?.elements ?? [], parsedElements)) {
        this.expandModules();
      }

      if (options.save !== false) {
        await this.save();
      }
    } catch (error) {
      this.logger.error(`Error updating index for ${filePath} in project ${this.projectRootPath}:`, error as Error);
    }
  }

  /** Re-reads the NgModules one project file declares, after it was edited or deleted. */
  private async reindexModulesDeclaredIn(filePath: string, options: { reread?: boolean } = {}): Promise<boolean> {
    const affected = this.index.exportNamesDeclaredIn(filePath);

    const retracted = this.index.removeModuleExportsDeclaredIn(filePath);
    // What the file's modules said about the elements they export goes with them, or a
    // quick fix keeps offering a module that no longer exports the element — or no
    // longer exists.
    const retractedElements = this.index.removeComponentModulesFrom(projectModulePath(this.projectRootPath, filePath));

    // A deleted file is only retracted: its ts-morph node may still be loaded, and
    // reading it again would index the modules the file no longer has.
    const sourceFile = options.reread === false ? undefined : this.project.getSourceFile(filePath);
    const reindexed = sourceFile
      ? processProjectModuleFile(
          { project: this.project, index: this.index, logger: this.logger, projectRootPath: this.projectRootPath },
          sourceFile
        )
      : false;

    if (!retracted && !retractedElements && !reindexed) {
      return false;
    }

    this.expandModules();

    for (const name of this.index.exportNamesDeclaredIn(filePath)) {
      affected.add(name);
    }
    // The file this pass is about is left out: it is being read right now, and its own
    // elements are indexed by the read that called this.
    await this.reindexElementsNamed(affected, filePath);
    return true;
  }

  /** Re-indexes project files whose exporting module may have changed. */
  private async reindexElementsNamed(elementNames: Set<string>, declaringFile: string): Promise<void> {
    if (elementNames.size === 0) {
      return;
    }

    const declaring = normalizePath(declaringFile);
    const affectedFiles = [...this.index.files.entries()]
      .filter(
        ([indexedPath, info]) =>
          normalizePath(indexedPath) !== declaring && info.elements.some((element) => elementNames.has(element.name))
      )
      .map(([indexedPath]) => indexedPath);

    for (const affectedFile of affectedFiles) {
      // Their own text has not changed, which is exactly why they have to be forced.
      // Nothing is written here: whoever asked for this is mid-read and will save.
      //
      // Their NgModules are deliberately not re-read. A file that declares both a
      // component and the module exporting it is its own dependent, and re-reading the
      // module would start this pass again on the same file, forever.
      await this.updateFileIndex(affectedFile, { force: true, save: false, modules: false });
    }
  }

  isIndexableProjectFile(filePath: string): Promise<boolean> {
    return isOwnProjectSourceFile(this.scope, filePath, this.boundaries);
  }

  private async validateFileForIndexing(filePath: string): Promise<boolean> {
    if (!fs.existsSync(filePath)) {
      this.logger.warn(`File not found, cannot update index: ${filePath} for project ${this.projectRootPath}`);
      return false;
    }
    if (!this.projectRootPath) {
      this.logger.error(`AngularIndexer.updateFileIndex: projectRootPath not set for ${filePath}. Aborting update.`);
      return false;
    }
    if (!(await this.isIndexableProjectFile(filePath))) {
      this.logger.debug(`AngularIndexer.updateFileIndex: Skipping non-source file ${filePath}.`);
      return false;
    }
    return true;
  }

  private readFileAndGetMetadata(filePath: string): {
    content: string;
    hash: string;
    lastModified: number;
    cachedFile: FileElementsInfo | undefined;
  } {
    const stats = fs.statSync(filePath);
    const lastModified = stats.mtime.getTime();
    const cachedFile = this.index.files.get(filePath);
    const content = fs.readFileSync(filePath, "utf-8");
    const hash = generateHash(content);

    return { content, hash, lastModified, cachedFile };
  }

  private isFileUpToDate(cachedFile: FileElementsInfo | undefined, lastModified: number, hash: string): boolean {
    return cachedFile !== undefined && cachedFile.lastModified >= lastModified && cachedFile.hash === hash;
  }

  private updateCacheTimestamp(filePath: string, cachedFile: FileElementsInfo | undefined, lastModified: number): void {
    if (cachedFile && cachedFile.lastModified < lastModified) {
      const updatedCache: FileElementsInfo = {
        ...cachedFile,
        lastModified: lastModified,
      };
      this.index.files.set(filePath, updatedCache);
    }
  }

  /** Drops one element of a selector, matching how that element's path was stored. */
  private removeIndexedElement(selector: string, filePath: string, elementName?: string): void {
    this.index.selectors.remove(selector, filePath, elementName);
    // An element reached through an NgModule is indexed under that module's name and path,
    // so its own file and class name find nothing above.
    this.index.selectors.removeDeclaredIn(selector, filePath);
    const indexedPath = this.projectRootPath ? path.relative(this.projectRootPath, filePath) : filePath;
    if (indexedPath !== filePath) {
      this.index.selectors.remove(selector, indexedPath, elementName);
    }
  }

  private async removeOldSelectorsFromIndex(cachedFile: FileElementsInfo | undefined): Promise<void> {
    if (!cachedFile) {
      return;
    }

    for (const oldElement of cachedFile.elements) {
      const individualSelectors = await parseAngularSelector(oldElement.selector);
      for (const selector of individualSelectors) {
        this.removeIndexedElement(selector, cachedFile.filePath, oldElement.name);
      }
    }
  }

  private async processAndIndexElements(
    filePath: string,
    parsedElements: ComponentInfo[],
    lastModified: number,
    hash: string
  ): Promise<void> {
    const fileElementsInfo: FileElementsInfo = {
      filePath: filePath,
      lastModified: lastModified,
      hash: hash,
      elements: parsedElements,
    };
    this.index.files.set(filePath, fileElementsInfo);

    for (const parsed of parsedElements) {
      await this.indexSingleElement(parsed, filePath);
    }
  }

  private async indexSingleElement(parsed: ComponentInfo, absolutePath?: string): Promise<void> {
    const individualSelectors = await parseAngularSelector(parsed.selector);
    const { importPath, importName, moduleToImport } = this.resolveElementImportInfo(parsed);

    const elementData = new AngularElementData({
      path: importPath,
      name: importName,
      exportAliases: parsed.exportAliases,
      type: parsed.type,
      originalSelector: parsed.selector,
      selectors: individualSelectors,
      isStandalone: parsed.isStandalone,
      isExternal: false,
      exportingModuleName: moduleToImport,
      absolutePath,
      inputs: parsed.inputs,
      outputs: parsed.outputs,
      hostDirectives: parsed.hostDirectives,
    });

    for (const selector of individualSelectors) {
      this.index.selectors.insert(selector, elementData);
      this.logger.info(`Updated index for ${this.projectRootPath}: ${selector} (${parsed.type}) -> ${parsed.path}`);
    }
  }

  private resolveElementImportInfo(parsed: ComponentInfo): {
    importPath: string;
    importName: string;
    moduleToImport: string | undefined;
  } {
    let importPath = parsed.path;
    let importName = parsed.name;
    let moduleToImport: string | undefined;

    if (!parsed.isStandalone) {
      const moduleInfo = this.index.getComponentModule(parsed.name);
      if (moduleInfo) {
        importPath = moduleInfo.importPath;
        importName = moduleInfo.moduleName;
        moduleToImport = moduleInfo.moduleName;
      }
    }

    return { importPath, importName, moduleToImport };
  }

  private removeSourceFileFromProject(filePath: string): void {
    try {
      const sourceFile = this.project.getSourceFile(filePath);
      if (sourceFile) {
        sourceFile.getFilePath();
        this.project.removeSourceFile(sourceFile);
      }
    } catch {
      this.logger.warn(`SourceFile node already forgotten for ${filePath}, skipping removal`);
    }
  }

  /** Replaces the external-template ownership contributed by one component source. */
  private refreshTemplateOwner(filePath: string): void {
    const componentFilePath = path.resolve(filePath);
    this.removeTemplateOwner(componentFilePath);

    const sourceFile = this.project.getSourceFile(componentFilePath);
    if (!sourceFile) {
      return;
    }
    const templateUrl = findExternalTemplateUrl(sourceFile);
    if (!templateUrl) {
      return;
    }

    const templateFilePath = path.resolve(path.dirname(componentFilePath), templateUrl);
    if (!this.templateOwners.has(templateFilePath)) {
      this.templateOwners.set(templateFilePath, {
        componentFilePath,
        sourceHash: generateHash(sourceFile.getFullText()),
      });
    }
  }

  private removeTemplateOwner(filePath: string): boolean {
    const componentFilePath = path.resolve(filePath);
    let removed = false;
    for (const [templateFilePath, owner] of this.templateOwners) {
      if (owner.componentFilePath === componentFilePath) {
        this.templateOwners.delete(templateFilePath);
        removed = true;
      }
    }
    return removed;
  }

  /** Refreshes every source currently materialized in the ts-morph project. */
  refreshLoadedTemplateOwners(): void {
    for (const sourceFile of this.project.getSourceFiles()) {
      this.refreshTemplateOwner(sourceFile.getFilePath());
    }
  }

  private handleNoElementsFound(filePath: string): void {
    this.index.files.delete(filePath);
    this.removeSourceFileFromProject(filePath);
    this.logger.info(`No Angular elements found in ${filePath} for ${this.projectRootPath}`);
  }

  /** Removes a project file's elements, modules, bundles, and template ownership. */
  async removeFromIndex(filePath: string): Promise<void> {
    const hadTemplateOwner = this.removeTemplateOwner(filePath);

    const fileInfo = this.index.files.get(filePath);
    if (fileInfo) {
      for (const element of fileInfo.elements) {
        const individualSelectors = await parseAngularSelector(element.selector);
        for (const selector of individualSelectors) {
          this.removeIndexedElement(selector, filePath, element.name);
          this.logger.info(`Removed from index for ${this.projectRootPath}: ${selector} from ${filePath}`);
        }
      }
      this.index.files.delete(filePath);
    }

    // A deleted file's NgModules and bundles go with it, whether or not it also declared
    // elements.
    const hadBundles = this.index.removeBundlesDeclaredIn(projectModulePath(this.projectRootPath, filePath));
    const hadModules = await this.reindexModulesDeclaredIn(filePath, { reread: false });
    if (!hadModules && fileInfo?.elements.some((element) => element.exportAliases?.length)) {
      this.expandModules();
    }

    this.removeSourceFileFromProject(filePath);

    if (fileInfo || hadModules || hadBundles || hadTemplateOwner) {
      await this.save();
    }
  }

  /** Records the bundles a project file exports. */
  private indexBundlesDeclaredIn(filePath: string): void {
    const importPath = projectModulePath(this.projectRootPath, filePath);
    // Whatever the file used to declare goes first: a bundle that was renamed, or that
    // stopped being one, must not answer for the file any more.
    this.index.removeBundlesDeclaredIn(importPath);

    const sourceFile = this.project.getSourceFile(filePath);
    if (!sourceFile) {
      return;
    }

    for (const declaration of sourceFile.getVariableDeclarations()) {
      if (!declaration.isExported()) {
        continue;
      }

      const members = bundleMembersOf(declaration);
      if (members.length > 0) {
        this.index.addBundle(declaration.getName(), { importPath, absolutePath: filePath, members });
      }
    }
  }
}

/** Module expansion records the file and alias names. Component records own their targets. */
function exportAliasNamesChanged(previous: ComponentInfo[], current: ComponentInfo[]): boolean {
  const names = (elements: ComponentInfo[]) => new Set(elements.flatMap((element) => element.exportAliases ?? []));
  const oldNames = names(previous);
  const newNames = names(current);
  return oldNames.size !== newNames.size || [...oldNames].some((name) => !newNames.has(name));
}
