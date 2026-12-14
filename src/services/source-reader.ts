import * as fs from "node:fs";
import * as path from "node:path";
import {
  type ClassDeclaration,
  type Decorator,
  type LiteralTypeNode,
  type ObjectLiteralExpression,
  type Project,
  type SourceFile,
  SyntaxKind,
  type TypeReferenceNode,
} from "ts-morph";

import { type ElementApi, EMPTY_ELEMENT_API, mergeElementApis, readElementApi } from "../core/element-api";
import { readElementApiFromSource, staticText } from "../core/element-api-source";
import type { CoreLogger } from "../core/logging";
import type { ComponentInfo } from "../types";
import { isStandalone } from "../utils/angular";
import { generateHash } from "./indexer-utils";

export type AngularElementType = "component" | "directive" | "pipe";

export interface LibraryElementInfo {
  elementType: AngularElementType;
  selector: string;
  isStandalone: boolean;
  api: ElementApi;
}

/** Reads Angular elements from project sources and compiled library declarations. */
export class AngularSourceReader {
  constructor(
    private readonly project: Project,
    private readonly projectRootPath: string,
    private readonly logger: CoreLogger
  ) {}

  /** Parses a TypeScript file to find the Angular elements it declares. */
  parseAngularElementsWithTsMorph(filePath: string, content: string): ComponentInfo[] {
    if (!this.projectRootPath) {
      this.logger.error("AngularIndexer.parseAngularElementsWithTsMorph: projectRootPath is not set.");
      return this.getFallbackResult(filePath, content);
    }

    try {
      const sourceFile = this.getOrCreateSourceFile(filePath, content);
      const elements = this.extractElementsFromSourceFile(sourceFile, filePath, content);
      return this.applyFallbackIfNeeded(elements, filePath, content);
    } catch (error) {
      this.logger.error(`ts-morph parsing error for ${filePath} in project ${this.projectRootPath}:`, error as Error);
      return this.getFallbackResult(filePath, content);
    }
  }

  private getFallbackResult(filePath: string, content: string): ComponentInfo[] {
    const fallbackResult = this.parseAngularElementWithRegex(filePath, content);
    return fallbackResult ? [fallbackResult] : [];
  }

  private getOrCreateSourceFile(filePath: string, content: string): SourceFile {
    let sourceFile = this.project.getSourceFile(filePath);

    if (sourceFile) {
      sourceFile = this.updateExistingSourceFile(sourceFile, filePath, content);
    } else {
      sourceFile = this.project.createSourceFile(filePath, content, {
        overwrite: true,
      });
    }

    return sourceFile;
  }

  private updateExistingSourceFile(sourceFile: SourceFile, filePath: string, content: string): SourceFile {
    try {
      sourceFile.getFilePath();
      sourceFile.replaceWithText(content);
      return sourceFile;
    } catch {
      this.logger.warn(`SourceFile node forgotten for ${filePath}, recreating...`);
      this.project.removeSourceFile(sourceFile);
      return this.project.createSourceFile(filePath, content, {
        overwrite: true,
      });
    }
  }

  private extractElementsFromSourceFile(sourceFile: SourceFile, filePath: string, content: string): ComponentInfo[] {
    const elements: ComponentInfo[] = [];
    const exportAliases = localExportAliases(sourceFile);

    for (const classDeclaration of sourceFile.getClasses()) {
      try {
        const elementInfo = this.extractAngularElementInfo(classDeclaration, filePath, content);
        if (elementInfo) {
          elementInfo.exportAliases = exportAliases.get(elementInfo.name);
          elements.push(elementInfo);
        }
      } catch (classError) {
        this.logger.warn(`Error processing class in ${filePath}: ${(classError as Error).message}`);
      }
    }

    return elements;
  }

  private applyFallbackIfNeeded(elements: ComponentInfo[], filePath: string, content: string): ComponentInfo[] {
    if (elements.length === 0) {
      const fallbackResult = this.parseAngularElementWithRegex(filePath, content);
      if (fallbackResult) {
        elements.push(fallbackResult);
      }
    }
    return elements;
  }

  private extractAngularElementInfo(
    classDeclaration: ClassDeclaration,
    filePath: string,
    fileContent: string
  ): ComponentInfo | null {
    if (!classDeclaration.isExported()) {
      return null;
    }

    const className = classDeclaration.getName();
    if (!className) {
      return null;
    }

    const decorators = classDeclaration.getDecorators();
    for (const decorator of decorators) {
      const decoratorName = decorator.getName();
      let elementType: AngularElementType | null = null;
      let selector: string | undefined;
      const isStandaloneElement = isStandalone(classDeclaration);

      switch (decoratorName) {
        case "Component": {
          elementType = "component";
          const componentData = this.extractComponentDecoratorData(decorator);
          selector = componentData.selector;
          break;
        }
        case "Directive": {
          elementType = "directive";
          const directiveData = this.extractDirectiveDecoratorData(decorator);
          selector = directiveData.selector;
          break;
        }
        case "Pipe": {
          elementType = "pipe";
          const pipeData = this.extractPipeDecoratorData(decorator);
          selector = pipeData.name;
          break;
        }
      }

      if (elementType && selector) {
        const api =
          elementType === "pipe"
            ? EMPTY_ELEMENT_API
            : this._elementApiWithInheritance(
                classDeclaration,
                readElementApiFromSource(classDeclaration),
                elementType === "component"
              );

        return {
          path: path.relative(this.projectRootPath, filePath),
          name: className,
          selector,
          lastModified: fs.statSync(filePath).mtime.getTime(),
          hash: generateHash(fileContent),
          type: elementType,
          isStandalone: isStandaloneElement,
          inputs: api.inputs,
          outputs: api.outputs,
          hostDirectives: api.hostDirectives,
        };
      }
    }
    return null;
  }

  private extractSelectorFromDecorator(decorator: Decorator, errorContext: string): string | undefined {
    try {
      const args = decorator.getArguments();
      if (args.length > 0 && args[0].isKind(SyntaxKind.ObjectLiteralExpression)) {
        const objectLiteral = args[0] as ObjectLiteralExpression;

        const selectorProperty = objectLiteral.getProperty("selector");
        if (selectorProperty?.isKind(SyntaxKind.PropertyAssignment)) {
          // A backtick selector is a selector: ngtsc's evaluator reads a template literal
          // with nothing interpolated as the string it spells, and reading only quoted
          // ones left the element out of the index altogether rather than mis-naming it.
          const selector = staticText(selectorProperty.getInitializer());
          if (selector !== undefined) {
            return selector;
          }
        }
      }
    } catch (error) {
      this.logger.error(`Error extracting ${errorContext} selector from decorator:`, error as Error);
    }
    return undefined;
  }

  private extractComponentDecoratorData(decorator: Decorator): { selector?: string } {
    return { selector: this.extractSelectorFromDecorator(decorator, "component") };
  }

  private extractDirectiveDecoratorData(decorator: Decorator): { selector?: string } {
    return { selector: this.extractSelectorFromDecorator(decorator, "directive") };
  }

  private extractPipeDecoratorData(decorator: Decorator): { name?: string } {
    let name: string | undefined;

    try {
      const args = decorator.getArguments();
      if (args.length > 0 && args[0].isKind(SyntaxKind.ObjectLiteralExpression)) {
        const objectLiteral = args[0] as ObjectLiteralExpression;

        const nameProperty = objectLiteral.getProperty("name");
        if (nameProperty?.isKind(SyntaxKind.PropertyAssignment)) {
          name = staticText(nameProperty.getInitializer()) ?? name;
        }
      }
    } catch (error) {
      this.logger.error("Error extracting pipe name from decorator:", error as Error);
    }

    return { name };
  }

  /** Fallback retained for source text ts-morph cannot read. */
  private parseAngularElementWithRegex(filePath: string, content: string): ComponentInfo | null {
    // This regex approach only finds the first element, unlike the ts-morph approach.
    if (!this.projectRootPath) {
      this.logger.warn(
        "AngularIndexer.parseAngularElementWithRegex: projectRootPath is not set. Regex parsing might be unreliable."
      );
    }

    const selectorRegex = /selector:\s*['"]([^'"]*)['"]/;
    const pipeNameRegex = /name:\s*['"]([^'"]*)['"]/;
    const classNameRegex = /export\s+class\s+(\w+)/;
    const decoratorRegex = /@(Component|Directive|Pipe)\s*\(/;

    const decoratorMatch = decoratorRegex.exec(content);
    if (!decoratorMatch) {
      return null;
    }

    const decoratorType = decoratorMatch[1].toLowerCase() as AngularElementType;

    const classNameMatch = classNameRegex.exec(content);
    if (!classNameMatch?.[1]) {
      return null;
    }

    let selector: string | undefined;
    if (decoratorType === "pipe") {
      selector = pipeNameRegex.exec(content)?.[1];
    } else {
      selector = selectorRegex.exec(content)?.[1];
    }

    if (selector) {
      return {
        path: this.projectRootPath ? path.relative(this.projectRootPath, filePath) : filePath,
        name: classNameMatch[1],
        selector,
        lastModified: fs.statSync(filePath).mtime.getTime(),
        hash: generateHash(content),
        type: decoratorType,
        isStandalone: false,
      };
    }
    return null;
  }

  private _isStandaloneFromTypeReference(typeRef: TypeReferenceNode, elementType: AngularElementType): boolean {
    const typeArgs = typeRef.getTypeArguments();
    let standaloneIndex: number;

    switch (elementType) {
      case "component":
      case "directive":
        standaloneIndex = 7;
        break;
      case "pipe":
        standaloneIndex = 2;
        break;
      default:
        return false;
    }

    if (typeArgs.length > standaloneIndex) {
      return typeArgs[standaloneIndex].getText() === "true";
    }

    return false;
  }

  /** Recursively searches for a compiled Angular definition in the inheritance chain. */
  private _findInheritedStaticProperty(
    cls: ClassDeclaration,
    propName: "ɵcmp" | "ɵdir" | "ɵpipe"
  ): { owner: ClassDeclaration; prop: import("ts-morph").PropertyDeclaration | undefined } {
    let current: ClassDeclaration | undefined = cls;
    while (current) {
      const prop = current.getStaticProperty(propName);
      if (prop?.isKind(SyntaxKind.PropertyDeclaration)) {
        return { owner: current, prop };
      }
      current = current.getBaseClass();
    }
    return { owner: cls, prop: undefined };
  }

  /**
   * The whole surface of one element, its own declaration merged with what it extends.
   *
   * Gated on the `extends` clause being *written*, which is a syntactic question and
   * costs nothing to ask, so only a class that has one pays for resolving where it leads.
   * That gate is the whole of the speed story, and even it does not show: across the v22
   * fixture — 536 declarations, 123 of them extending something, one base reused seven
   * times — a cold index measures the same with the walk, without the gate, and with a
   * memo of resolved bases added. It is free because the base's declaration file is one
   * the indexer is walking anyway; a memo was written, measured against three runs of
   * each, and removed for buying nothing. Re-adding it needs a workload where it shows.
   */
  private _elementApiWithInheritance(
    owner: ClassDeclaration,
    own: ElementApi,
    isComponent: boolean,
    resolving: ReadonlySet<string> = new Set()
  ): ElementApi {
    if (owner.getExtends() === undefined) {
      return own;
    }

    const base = owner.getBaseClass();
    if (!base) {
      return own;
    }

    const key = `${base.getSourceFile().getFilePath()}#${base.getName() ?? ""}`;
    if (resolving.has(key)) {
      // A class reachable from its own base. Not writable in TypeScript, but a malformed
      // or generated declaration can say it, and the walk has to end either way.
      return own;
    }

    const surface = this._elementApiWithInheritance(
      base,
      this._ownElementApi(base, isComponent),
      isComponent,
      new Set([...resolving, key])
    );
    return mergeElementApis([own, surface]);
  }

  private _ownElementApi(cls: ClassDeclaration, isComponent: boolean): ElementApi {
    for (const propertyName of isComponent ? (["ɵcmp", "ɵdir"] as const) : (["ɵdir"] as const)) {
      const prop = cls.getStaticProperty(propertyName);
      const typeNode = prop?.isKind(SyntaxKind.PropertyDeclaration) ? prop.getTypeNode() : undefined;
      if (typeNode?.isKind(SyntaxKind.TypeReference)) {
        return readElementApi(typeNode.getTypeArguments());
      }
    }

    // No compiled definition, so this is a class as the project wrote it — which is also
    // what a project element's base class is, when it has one inside the project.
    return cls.getDecorator("Component") || cls.getDecorator("Directive")
      ? readElementApiFromSource(cls)
      : EMPTY_ELEMENT_API;
  }

  private _extractSelectorFromTypeReference(typeRef: TypeReferenceNode): string | undefined {
    const typeArgs = typeRef.getTypeArguments();
    if (typeArgs.length > 1) {
      const selectorNode = typeArgs[1];
      if (selectorNode.isKind(SyntaxKind.LiteralType)) {
        const literal = selectorNode.getLiteral();
        if (literal.isKind(SyntaxKind.StringLiteral)) {
          return literal.getLiteralText();
        }
      } else if (selectorNode.isKind(SyntaxKind.TemplateLiteralType)) {
        return selectorNode.getText().slice(1, -1);
      }
    }
    return undefined;
  }

  /** Analyzes a compiled library declaration as a component, directive, or pipe. */
  analyzeAngularElement(classDecl: ClassDeclaration): LibraryElementInfo | null {
    const componentResult = this._analyzeElementType(classDecl, "ɵcmp", "component");
    if (componentResult) {
      return componentResult;
    }

    const directiveResult = this._analyzeElementType(classDecl, "ɵdir", "directive");
    if (directiveResult) {
      return directiveResult;
    }

    return this._analyzePipeElement(classDecl);
  }

  private _analyzeElementType(
    classDecl: ClassDeclaration,
    propertyName: "ɵcmp" | "ɵdir",
    elementType: "component" | "directive"
  ): LibraryElementInfo | null {
    const { owner, prop } = this._findInheritedStaticProperty(classDecl, propertyName);
    if (!prop) {
      return null;
    }

    const typeNode = prop.getTypeNode();
    if (!typeNode?.isKind(SyntaxKind.TypeReference)) {
      return null;
    }

    const typeRef = typeNode as TypeReferenceNode;
    const selector = this._extractSelectorFromTypeReference(typeRef);
    if (!selector) {
      return null;
    }

    return {
      elementType,
      selector,
      isStandalone: this._isStandaloneFromTypeReference(typeRef, elementType),
      api: this._elementApiWithInheritance(
        owner,
        readElementApi(typeRef.getTypeArguments()),
        elementType === "component"
      ),
    };
  }

  private _analyzePipeElement(classDecl: ClassDeclaration): LibraryElementInfo | null {
    const { prop: pipeDef } = this._findInheritedStaticProperty(classDecl, "ɵpipe");
    if (!pipeDef) {
      return null;
    }

    const typeNode = pipeDef.getTypeNode();
    if (!typeNode?.isKind(SyntaxKind.TypeReference)) {
      return null;
    }

    const typeRef = typeNode as TypeReferenceNode;
    const selector = this._extractPipeSelectorFromTypeReference(typeRef);
    if (!selector) {
      return null;
    }

    return {
      elementType: "pipe",
      selector,
      isStandalone: this._isStandaloneFromTypeReference(typeRef, "pipe"),
      // A pipe's declaration carries a name and nothing else; there is no surface to read.
      api: EMPTY_ELEMENT_API,
    };
  }

  private _extractPipeSelectorFromTypeReference(typeRef: TypeReferenceNode): string | null {
    const typeArgs = typeRef.getTypeArguments();
    if (typeArgs.length <= 1 || !typeArgs[1].isKind(SyntaxKind.LiteralType)) {
      return null;
    }

    const literal = (typeArgs[1] as LiteralTypeNode).getLiteral();
    if (!literal.isKind(SyntaxKind.StringLiteral)) {
      return null;
    }

    return literal.getLiteralText();
  }
}

/** Local aliases are a second export of a declaration in this file. */
function localExportAliases(sourceFile: SourceFile): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  for (const declaration of sourceFile.getExportDeclarations()) {
    if (declaration.isTypeOnly() || declaration.getModuleSpecifier()) {
      continue;
    }
    for (const specifier of declaration.getNamedExports()) {
      const alias = specifier.getAliasNode()?.getText();
      const name = specifier.getName();
      if (!alias || alias === name || specifier.isTypeOnly()) {
        continue;
      }
      const names = aliases.get(name) ?? [];
      names.push(alias);
      aliases.set(name, names);
    }
  }
  return aliases;
}
