# The agent-facing half

The extension answers "what is under the cursor". This is the other half: what an agent
needs, which is a different question asked by something that has no cursor.

Written down because the design turns on facts about what already exists, and those took
an afternoon to establish. Nothing here is a guess about the landscape; every claim below
was checked.

## What already exists, and what it does not do

Angular ships its own MCP server — `ng mcp`, experimental in CLI v20.1, stable in v21.
Its tools:

```
ai_tutor · get_best_practices · search_documentation · list_projects
run_target · onpush_zoneless_migration
devserver.start · devserver.stop · devserver.wait_for_build
```

It knows **Angular**: the documentation, the best practices, `angular.json`, and how to
run a build. It knows nothing about a workspace's own components or the libraries
installed beside them. Its answer to "is this template right" is `devserver.wait_for_build`
— build it and read the log.

Angular's own `llms.txt` has the same shape. It covers syntax and patterns — standalone
over NgModules, `@if` over `*ngIf`, `inject()` over constructor injection — and says
nothing at all about import resolution, which is the one part that cannot be answered
without knowing the project.

The community servers are each scoped narrower than the problem:

| | knows Angular | the workspace's elements | installed libraries | what to import |
| --- | --- | --- | --- | --- |
| `ng mcp` (official) | yes | no | no | no |
| `push-based/angular-toolkit-mcp` | — | a configured design system only, needing `ds.uiRoot` and Storybook paths | no | no |
| Angular Component Inspector | — | one library's `public-api.ts` | no | no |
| Syncfusion MCP | — | no | its own components | for its own only |
| this project | — | yes | yes | yes |

Push-Based's is the serious one, and it is aimed elsewhere: deprecated CSS classes, a
usage graph for refactors, docs pulled from Storybook. It is a design-system tool.

## The failures this is for

Not invented. What developers report about AI-written Angular:

- **Imports that look right and are not.** "AI suggests imports that look perfect — variable
  names matching conventions, paths that look correct — but the build fails, because it
  hallucinated the interface to fit the pattern rather than the reality."
- **Confidently wrong input names.** "Suggesting props like `isLoading` on custom components
  when they actually use `loadingState`" — regressing to the mean of the training data
  rather than reading the definition in the project.
- **Wrong import paths, repeatedly.** Reported as a correction made several times a day.
- **Almost-right code.** Renamed things, decorators where signals belong, `*ngIf` rewritten
  every time.

The second of those is exactly what an indexed input surface answers, and nothing else
currently answers it. The first and third are what a planned import answers.

## What goes in

Ranked by the strength of the evidence that it is needed, not by how obvious the tool is.

**1. `describe_element` — what a template may write on one element.** *Built.* Inputs with
their aliases and whether each is required, outputs, the selectors it projects content
into, the host directives that come with it. Attacks the most-cited failure directly.

An exact hit is the answer rather than one candidate among five, since a query of
`nz-table` answered with `nz-table-cell` beside it spends tokens on something nobody
asked about; where several elements match exactly, all are returned, because `[tuiSlot]`
genuinely is three directives.

**2. `verify_template` — check a template, get the imports that fix it.** *Built.* The
counterpart to `devserver.wait_for_build`: 3 ms against a build, and the answer names the
class and the specifier, which a build log never does. Returns the component file
rewritten rather than a patch, because an agent writes files.

**3. `describe_project` — what kind of project this is.** *Built.* Angular version, standalone or
NgModule, which UI libraries are actually used and how heavily, the path aliases, how many
elements are indexed. One call at the start of a session. Stops a model writing Material in
an ng-zorro workspace.

Use is counted, not availability, and the fixture shows why the two are different answers:
ng-zorro offers 311 indexed elements there against Material's 182, while three of the
workspace's files import ng-zorro and eight import Material. Availability would have named
the wrong library. Imports are read with `ts.preProcessFile`, the compiler's own scanner
for a file's module specifiers, which finds them without parsing the file.

**4. `find_element` — find an element by what it does.** *Built.* Ranked by what this workspace
already writes: on the v22 fixture, "date picker" answers with Material's before
ng-zorro's, because eight of its files import Material and three import ng-zorro, and the
workspace's own elements outrank both.

Words are matched against three places Angular puts meaning — the class name, the
selector, and the entry point — which is how "spinner" finds
`@angular/material/progress-spinner` when neither its class nor its selector says so.

Matching is strict: every word has to appear, and a query that matches nothing gets
nothing plus a sentence saying to try another word. That is deliberate. A model handed
forty weak matches takes the first; a model handed a precise "no" asks again with a
different word, which is the one part of this problem it is already better at than any
index. It also means no synonym list has to be invented and maintained here.

A query broad enough to match ten or more says so, because five of seventy is a sample and
a list gives a reader no way to tell one from an answer.

## What deliberately stays out

- **Anything Angular's own server does better.** No documentation search, no best-practices
  text, no tutor. Those are free, official, and better maintained there. The two servers
  are halves of one answer: that one teaches the model Angular, this one teaches it *this*
  Angular.
- **Anything needing a line and a column.** An agent has no cursor and will invent them.
  This is why the tools are not the language server's requests in another wrapper.
- **Hidden results.** Nothing is dropped and counted; detail is what gets dropped. The
  best ten matches are described in full and everything else is named — `name · selector ·
  library`, about a dozen tokens each — so a ranking this tool got wrong is still
  recoverable by asking again for one of the names. A query for "table" on the v22 fixture
  answers with all seventy-two that way, for roughly 1,400 tokens. Only past a hundred is
  anything actually left out, and then the answer says the query matched too much to be a
  list.

## Why the work cannot be wasted

The MCP is a second consumer of the indexing and analysis code the extension already
runs on. It does not share the editor's live index: the standalone process creates its
own. The input surface added for `describe_element` improves the editor's own
suggestions; reading a project's sources improves both. If the agent-facing half finds
no audience, the half that is already shipping got better anyway.

## State

Four tools are built and driven end to end against the v22 fixture: an ng-zorro
template on a real `AppComponent` returns `NzCheckListComponent`, `NzButtonComponent` and
the `NzWaveDirective` that comes with the button, leaves an already-imported
`<router-outlet>` alone, and hands back the component with three imports added. First call
6.5 s — the cold index — and 3 to 10 ms after that, for any of the three.

## Native chat tools and MCP: what is actually registered

The extension has two ways to expose the same four analysis functions. Native chat
tools are registered with `vscode.lm.registerTool` and forward requests to the running
language server. The MCP server exposes those functions over stdio in a separate
process. These are agent tools, not commands the user must memorize or execute in the
Command Palette. Both can be invoked automatically by an agent from an ordinary prompt.

`src/lsp/client.ts` currently chooses between them:

```ts
if (!registerAgentTools(context, started)) {
  registerMcpServer(context);
}
```

When native registration succeeds, the extension does **not** register its MCP provider.
The four native tools appear in the built-in chat's tool picker; there is no
Angular Auto-Import server contributed by this extension in **MCP: List Servers**.
MCP is the fallback when native registration is unavailable or fails. This is a policy
in this extension, not a VS Code requirement: an extension can register an MCP provider
without first trying native tools.

### Registration in VS Code does not connect every agent in VS Code

Native tools extend VS Code's built-in agent chat, commonly used through GitHub Copilot.
Registering an MCP server with `vscode.lm.registerMcpServerDefinitionProvider` also makes
it available to that chat. It does not automatically configure independent agent
extensions such as Codex, or a Claude Code session running in the editor's terminal.
Being hosted in the same editor does not make them share tool discovery or MCP clients.
Choosing a different model in the built-in chat is different from using another agent
extension with its own tool configuration.

Codex and Claude Code need their own MCP configuration. The standalone server can be
started from the npm package `angular-auto-import-mcp` or directly from the built
`dist/server.js` bundle with the `mcp` argument and the appropriate workspace roots.
Either launches an independent server; neither connects to the running extension.
There is currently no MCP endpoint or bridge for another agent to reuse this window's
language server and live index.

Therefore, registering our MCP provider unconditionally would make the server visible
and manageable as MCP in VS Code, but would not by itself make Codex discover it.

### What native tools give us, and what MCP would need

| Capability | Native extension tools | Our current standalone MCP |
| --- | --- | --- |
| Angular analysis | The four functions use the running language server | The same analysis functions use a separate runtime |
| Index reuse | Reuses the language server's index for the project | Builds its own index when a project is first queried |
| Active file | If `fromFile` is absent, uses the active file, then the first workspace folder | Requires the agent to supply `fromFile` for project, search and element queries |
| Unsaved component text in `verify_template` | Currently reads the component's TypeScript file from disk | Also reads that file from disk |
| Direct editor integration | Can use the VS Code APIs available to the extension | Needs a connection to the extension or cooperation from the client |
| Setup in the built-in chat | Extension registers the tools | Extension can register the bundled server without a manual config; currently only as fallback |
| Use by other agents | Requires an adapter to the VS Code tool API | Uses MCP, with configuration in each client |

Native tools can directly read the active editor, selection, unsaved documents and
diagnostics, and apply edits through VS Code with editor-managed undo and document
version checks. These are capabilities of the API, not a list of features our four
tools already implement. In particular, they do not currently use the unsaved
TypeScript document for template verification or apply the returned component text as
an editor edit.

A separate MCP process has no direct access to `vscode.window` or the extension's
in-memory state. MCP does not prevent those integrations: the extension can expose a
bridge and the MCP server can call it. GitKraken documents such a local connection
between its CLI and an open GitLens window. We have no equivalent bridge today.

The concrete benefits of our current native path are index reuse and the active-file
default. A second process and duplicate index are properties of our current standalone
implementation, not requirements of MCP. A bridge could preserve those benefits while
exposing MCP; that would be additional implementation work.

### Why another extension might use MCP instead

For the built-in chat, both native tools and MCP tools support automatic invocation and
selection in the tool picker. MCP is not needed just to make an agent call a function.
It also supports resources, prompts and other protocol features, but our current server
registers only the four tools.

GitKraken documents a shared CLI-based MCP server and automatic installation through
GitLens. Using that existing server in VS Code avoids implementing a second, native tool
adapter for the same operations. That is an architectural benefit inferred from their
documented implementation, not a published explanation of the authors' decision.
It does not mean every agent inside VS Code automatically discovers the server.

For our extension, the native path is a tradeoff in runtime reuse and editor context.
It does not provide additional Angular analysis functions over MCP, and it does not
make these functions available to Codex without separate integration.

References:

- [VS Code Language Model Tool API](https://code.visualstudio.com/api/extension-guides/ai/tools)
- [VS Code MCP developer guide](https://code.visualstudio.com/api/extension-guides/ai/mcp)
- [Codex and VS Code have separate MCP setup](https://developers.openai.com/learn/docs-mcp#quickstart)
- [How GitKraken CLI works with GitLens](https://help.gitkraken.com/cli/gk-cli-gitlens-and-gitkraken-desktop/)

## One bundle, separate runtime state

`src/main.ts` chooses the LSP or MCP mode from the process arguments. Both use the same
bundled compiler and analysis implementation, so packaging the modes together avoids
shipping that code twice. It does not make two processes share an in-memory index,
compiler instance or ts-morph project. Native chat tools reach the existing LSP
process; a standalone MCP process owns separate runtime state.

The VSIX grew by 140 KB rather than seven megabytes, and the npm `bin` is a
hundred-and-thirty-byte launcher rather than a second copy.

## Checked against a client

`pnpm run test:mcp` runs the built bundle as a process and talks to it with the MCP SDK's
own client, against the v22 fixture and its installed `node_modules` — eight cases,
six seconds, the cold index being nearly all of it. It is the only place a bundle that
does not start, or a tool schema a real client rejects, would be caught.

Two of its assertions were written, found not to discriminate, and rewritten. Ranking by
use looked tested until Angular Material's classes were noticed to sort before ng-zorro's
by name as well, so the case became a pipe the workspace declares against one
`@ngx-translate/core` ships, where the alphabet says the opposite. The rule that imports
every directive a token needs turned out not to be exercised end to end at all — the
three imports it seemed to prove come from three separate diagnostics — so it is tested
where it applies instead, on a token that is two directives at once.

Sources checked: `angular.dev/ai/mcp`, `angular.dev/ai/develop-with-ai`,
`github.com/push-based/angular-toolkit-mcp`, and developer reports collected on dev.to.
