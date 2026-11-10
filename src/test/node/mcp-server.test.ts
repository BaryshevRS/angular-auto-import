/**
 * The MCP tools through the protocol, without paying for a child process.
 *
 * The answer functions have their own suites. These tests cover the boundary in
 * `mcp/server`: the metadata a model reads, argument validation, path resolution,
 * project lookup, and the text results and errors a client receives.
 * @module
 */

import * as assert from "node:assert";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { adoptAngularCompiler } from "../../core/angular-compiler";
import { ProjectRuntime } from "../../lsp/project-runtime";
import type { IndexedProject } from "../../mcp/indexed-project";
import { createMcpServer } from "../../mcp/server";
import { Workspace } from "../../mcp/workspace";

const SERVER_VERSION = (require("../../../package.json") as { version: string }).version;

const HOST = `import { Component } from "@angular/core";

@Component({
  selector: "app-host",
  standalone: true,
  imports: [],
  template: "",
})
export class HostComponent {}
`;

const CARD = `import { Component } from "@angular/core";

@Component({ selector: "app-card", standalone: true, template: "" })
export class CardComponent {}
`;

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function textOf(result: ToolResult): string {
  assert.strictEqual(result.content.length, 1);
  assert.strictEqual(result.content[0]?.type, "text");
  return result.content[0]?.text ?? "";
}

async function payloadOf(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const result = await call(client, name, args);
  assert.strictEqual(result.isError, undefined, textOf(result));
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

async function connect(workspace?: Workspace): Promise<{ client: Client; server: McpServer }> {
  const server = workspace ? createMcpServer(workspace) : createMcpServer();
  const client = new Client({ name: "angular-auto-import-node-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

const EXPECTED_TOOLS = [
  {
    name: "verify_template",
    title: "Verify an Angular template",
    description: [
      "Check an Angular template against what its component can actually use, and get back the imports that make it work.",
      "",
      "Call this before writing or editing any Angular template, and again after changing one.",
      "Do not guess whether a component, directive or pipe is available and do not grep for it:",
      "this answers from the project's real index, including every installed library.",
      "",
      "Returns each problem with its line, the token that caused it, which classes would satisfy it",
      "and the module specifier to import each from, plus the component file rewritten with the",
      "imports added. An empty problems list means the template compiles as far as imports go.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        component: {
          type: "string",
          description: "Absolute path to the component's TypeScript file, the one carrying the @Component decorator.",
        },
        template: {
          type: "string",
          description:
            "The template to check, as HTML. This need not be the template the component currently has: pass the one you are about to write.",
        },
      },
      required: ["component", "template"],
      $schema: "http://json-schema.org/draft-07/schema#",
    },
  },
  {
    name: "describe_element",
    title: "What a template may write on an Angular element",
    description: [
      "Look up an Angular component, directive or pipe in this workspace and get its real public surface:",
      "the inputs it takes with their exact names and which are required, the outputs it emits,",
      "where it projects content, and the specifier to import it from.",
      "",
      "Call this before binding anything you did not declare yourself. Input names are a fact about",
      "this workspace, not about Angular: a component may take `loadingState` where every other",
      "library takes `isLoading`, and no amount of Angular knowledge will tell you which.",
      "",
      "Ask by selector or by class name, whichever you have. Covers the workspace's own elements",
      "and every installed library.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        fromFile: {
          type: "string",
          description:
            "Absolute path to any file in the project you are working in. Import specifiers are resolved relative to it.",
        },
        query: {
          type: "string",
          description: "A selector such as `nz-table`, or a class name such as `NzTableComponent`.",
        },
      },
      required: ["fromFile", "query"],
      $schema: "http://json-schema.org/draft-07/schema#",
    },
  },
  {
    name: "describe_project",
    title: "What kind of Angular project this is",
    description: [
      "Get the shape of this Angular workspace before writing any of it: the installed Angular version,",
      "whether its components are standalone or NgModule-based, which UI libraries its files actually",
      "import and how widely, and the path aliases imports are written with.",
      "",
      "Call this once before your first file. None of it can be guessed from knowing Angular:",
      "a workspace with both Angular Material and ng-zorro installed uses one of them, and writing",
      "the other produces correct Angular that does not belong in this repository.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        fromFile: {
          type: "string",
          description: "Absolute path to any file in the project you are working in.",
        },
      },
      required: ["fromFile"],
      $schema: "http://json-schema.org/draft-07/schema#",
    },
  },
  {
    name: "find_element",
    title: "Find an Angular element by what it is for",
    description: [
      "Find a component, directive or pipe in this workspace by describing what you need:",
      '"date picker", "table", "modal". Searches the workspace\'s own elements and every installed library.',
      "",
      "Results are ranked by what this repository actually writes, not by what it has installed,",
      "so the first hit is the one that belongs here. Each carries the specifier to import it from",
      "and the inputs it requires; ask describe_element for the rest of its surface.",
      "",
      "Every word must match. An empty answer means try another word for the same thing —",
      "it does not mean the workspace has nothing of the kind.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        fromFile: {
          type: "string",
          description: "Absolute path to any file in the project you are working in.",
        },
        query: {
          type: "string",
          description: "What the element is for, in words. One or two words work better than a sentence.",
        },
        type: {
          description: "Narrow the search when the intent already says which kind you need.",
          type: "string",
          enum: ["component", "directive", "pipe"],
        },
      },
      required: ["fromFile", "query"],
      $schema: "http://json-schema.org/draft-07/schema#",
    },
  },
];

describe("The MCP server tools", function () {
  this.timeout(30000);

  let root: string;
  let component: string;
  let otherComponent: string;
  let runtime: ProjectRuntime;
  let client: Client;
  let server: McpServer;
  let workspace: Workspace;
  let requestedPaths: string[];
  let usageCalls: number;

  before(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "angular-auto-import-mcp-server-"));
    component = path.join(root, "host.component.ts");
    otherComponent = path.join(root, "other.component.ts");
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "probe", version: "1.0.0", dependencies: { "@angular/core": "^22.0.0" } }),
      "utf8"
    );
    await fs.writeFile(component, HOST, "utf8");
    await fs.writeFile(path.join(root, "card.component.ts"), CARD, "utf8");
    await fs.writeFile(otherComponent, HOST.replace("HostComponent", "OtherComponent"), "utf8");

    runtime = new ProjectRuntime(root);
    await runtime.load();
    const project: IndexedProject = {
      runtime,
      compiler: adoptAngularCompiler(await import("@angular/compiler")),
      libraryUsage: async () => {
        usageCalls += 1;
        return new Map();
      },
    };
    workspace = Object.create(Workspace.prototype, {
      projectFor: {
        value: async (filePath: string) => {
          requestedPaths.push(filePath);
          return filePath === component ? project : undefined;
        },
      },
    }) as Workspace;
  });

  beforeEach(async () => {
    requestedPaths = [];
    usageCalls = 0;
    ({ client, server } = await connect(workspace));
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  after(async () => {
    runtime.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("advertises the four tools with the contracts a client reads", async () => {
    const { tools } = await client.listTools();
    assert.deepStrictEqual(
      tools.map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema })),
      EXPECTED_TOOLS
    );
    assert.deepStrictEqual(client.getServerVersion(), { name: "angular-auto-import", version: SERVER_VERSION });
  });

  it("describes the project owning the resolved absolute path", async () => {
    const overview = (await payloadOf(client, "describe_project", {
      fromFile: path.relative(process.cwd(), component),
    })) as { root: string; angular: string; own: { standalone: number; nonStandalone: number } };

    assert.strictEqual(overview.root, root);
    assert.strictEqual(overview.angular, "^22.0.0");
    assert.deepStrictEqual(overview.own, { standalone: 3, nonStandalone: 0 });
    assert.strictEqual(requestedPaths.at(-1), component);
  });

  it("describes an element through the project that owns the asking file", async () => {
    const answer = (await payloadOf(client, "describe_element", {
      fromFile: path.relative(process.cwd(), component),
      query: "app-card",
    })) as { matches: Array<{ name: string; importFrom: string }> };

    assert.deepStrictEqual(
      answer.matches.map(({ name, importFrom }) => ({ name, importFrom })),
      [{ name: "CardComponent", importFrom: "./card.component" }]
    );
    assert.strictEqual(requestedPaths.at(-1), component);
  });

  it("passes the optional element type and the project's library usage to search", async () => {
    const found = (await payloadOf(client, "find_element", {
      fromFile: component,
      query: "card",
      type: "component",
    })) as { hits: Array<{ name: string }> };
    const rejected = (await payloadOf(client, "find_element", {
      fromFile: component,
      query: "card",
      type: "directive",
    })) as { hits: unknown[] };

    assert.deepStrictEqual(
      found.hits.map(({ name }) => name),
      ["CardComponent"]
    );
    assert.deepStrictEqual(rejected.hits, []);
    assert.strictEqual(usageCalls, 2);
  });

  it("reads the component and returns the verdict as JSON text", async () => {
    const verdict = (await payloadOf(client, "verify_template", {
      component: path.relative(process.cwd(), component),
      template: "<app-card></app-card>",
    })) as { addedImports: string[]; updatedComponent?: string };

    assert.deepStrictEqual(verdict.addedImports, ["CardComponent"]);
    assert.ok(verdict.updatedComponent?.includes('import { CardComponent } from "./card.component"'));
    assert.strictEqual(requestedPaths.at(-1), component);
  });

  it("returns a tool error for every tool when no project owns the file", async () => {
    const requests: Array<[string, Record<string, unknown>]> = [
      ["verify_template", { component: otherComponent, template: "" }],
      ["describe_element", { fromFile: otherComponent, query: "app-card" }],
      ["describe_project", { fromFile: otherComponent }],
      ["find_element", { fromFile: otherComponent, query: "card" }],
    ];

    for (const [name, args] of requests) {
      const result = await call(client, name, args);
      assert.strictEqual(result.isError, true, name);
      assert.strictEqual(
        textOf(result),
        `No Angular project contains ${otherComponent}. A project is a directory whose package.json declares @angular/core.`,
        name
      );
    }
  });

  it("reports an unreadable component before asking for its project", async () => {
    const missing = path.join(root, "missing.component.ts");
    const requestsBefore = requestedPaths.length;
    const result = await call(client, "verify_template", {
      component: path.relative(process.cwd(), missing),
      template: "",
    });

    assert.strictEqual(result.isError, true);
    assert.ok(textOf(result).startsWith(`Could not read ${missing}: `));
    assert.match(textOf(result), /ENOENT/);
    assert.strictEqual(requestedPaths.length, requestsBefore);
  });

  it("rejects invalid arguments before project lookup", async () => {
    const requestsBefore = requestedPaths.length;
    const requests: Array<[string, Record<string, unknown>]> = [
      ["find_element", { fromFile: component, query: "card", type: "module" }],
      ["verify_template", { component }],
      ["describe_project", { fromFile: 42 }],
    ];

    for (const [name, args] of requests) {
      const result = await call(client, name, args);
      assert.strictEqual(result.isError, true, name);
      assert.ok(textOf(result).length > 0, `${name} explains the invalid input`);
    }

    assert.strictEqual(requestedPaths.length, requestsBefore);
  });

  it("builds a usable default workspace when none is supplied", async () => {
    const connected = await connect();
    const outside = path.join(os.tmpdir(), "outside-angular-auto-import-workspace.ts");
    try {
      const result = await call(connected.client, "describe_project", { fromFile: outside });
      assert.strictEqual(result.isError, true);
      assert.match(textOf(result), /^No Angular project contains /);
    } finally {
      await connected.client.close();
      await connected.server.close();
    }
  });
});
