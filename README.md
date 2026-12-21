# GraphCode

A shared code graph for AI coding agents, on plain SQLite files. It needs no Spanner, no cloud account and no database server.

GraphCode is an open source take on Google's [SpannerCG](https://cloud.google.com/blog/products/databases/cut-ai-coding-agent-token-costs-with-code-graphs-on-spanner). You index each repo once. Any agent that speaks MCP can then ask how code works, who calls what, and what a change could break, including in repos it has never checked out.

SpannerCG is itself a fork of [CodeGraph](https://github.com/colbymchenry/codegraph), an MIT-licensed tool that builds a local graph in SQLite. GraphCode uses CodeGraph unmodified, as a dependency, for parsing and single-repo queries. It adds:

- one store holding many repos, with their source, so nobody needs a checkout
- links between repos: who uses this function in other codebases
- an HTTP server so a team can share the store, and CI can publish to it
- a compact `explore` that returns a map of the code instead of pages of source

If you only want a graph of one repo on your own machine, CodeGraph alone is enough.

## Quick start

You need Node.js 22.16 or later. GraphCode is not on npm yet, so install it from a checkout:

```bash
git clone https://github.com/meabs/GraphCode.git
cd GraphCode && npm install && npm link
```

Index a repo, then ask it something:

```bash
cd ~/code/payments
graphcode index
graphcode explore "how does a refund reach the ledger"
graphcode impact issueRefund
```

`index` writes a small `graphcode.json` holding the repo's id. Commit it. Run `graphcode index` again after changes; only changed files are parsed again.

Connect Claude Code:

```bash
claude mcp add graphcode -- graphcode mcp
```

Other agents take the same command, `graphcode mcp`, as a stdio MCP server.

## Share it with a team

Run one server:

```bash
export GRAPHCODE_READ_TOKEN=...      # lets agents ask questions
export GRAPHCODE_PUBLISH_TOKEN=...   # lets CI publish and remove repos
graphcode serve --host 0.0.0.0 --port 7420
```

Put it behind a reverse proxy with TLS, because the tokens and your source travel over this connection.

Publish from CI after each merge:

```bash
GRAPHCODE_SERVER=https://graph.example.com graphcode index
```

Each engineer connects once, with nothing to index:

```bash
claude mcp add --transport http graphcode https://graph.example.com/mcp \
  --header "Authorization: Bearer $GRAPHCODE_READ_TOKEN"
```

**The store holds the source of every indexed file.** Anyone with the read token can read all of it, across all repos. There are no per-repo permissions. To keep files out, list them under `exclude` in a [`codegraph.json`](https://github.com/colbymchenry/codegraph#readme).

## Tools

| Tool | What it answers |
|---|---|
| `explore` | How does X work? A short map of symbols, line ranges and calls. |
| `symbol` | The source of one or more symbols, with callers and callees. |
| `trace` | Callers, callees, or everything a change could affect. |
| `search` | Where is a name defined, in any repo? |
| `cross_repo_usages` | Which other repos use this function, and where? |
| `affected_tests` | Which tests could these changed files break? |
| `read_file` | A source file from a repo that is not checked out. |
| `list_repos` | What is in the store? |

The CLI has a command for each. Run `graphcode --help`.

## Does it save tokens?

Sometimes, and less than the headlines suggest. We gave Claude Sonnet 5.6 the same ten questions in Claude Code, three times each, with plain file tools (Read, Grep, Glob) and with GraphCode added. Both gave answers naming every fact we checked for.

Averages per question:

| | Tokens, files | Tokens, graph | Cost, files | Cost, graph | Tool calls, files | Tool calls, graph |
|---|---|---|---|---|---|---|
| Django 5.2 | 31,678 | 44,253 | $0.053 | $0.059 | 3.7 | 3.7 |
| SpannerCG 0.1.19 | 83,776 | 82,714 | $0.108 | $0.093 | 6.7 | 5.7 |

What we take from this:

- On Django, which the model knows from training, it guesses the right names and greps straight to them. The graph only adds overhead.
- On code newer than the model's training, the graph cost less overall, but token counts were level and results varied a lot by question. One question used about half the tokens; another used nearly twice as many.
- This is a small test: five questions per codebase, one model, one repo at a time. It does not measure questions that span repos, where the alternative is cloning them all.

The test and every answer are in [`bench/`](bench). Run it on your own code before counting on savings.

CodeGraph's own `explore` returns up to 24 KB of source per call. In our first test, passing that straight through used 38% more tokens than plain file tools on Django, which is why GraphCode returns a map by default. Pass `source: true` to get the source as well.

## Limits

- References are matched by name, not by a compiler, so some links will be missing or wrong. SpannerCG can load compiler-made SCIP indexes for exact links. GraphCode cannot yet.
- Links between repos cover JavaScript, TypeScript, Python, Go and Rust. They do not follow CommonJS `require()`.
- Publishing uploads the whole graph, not just what changed. Django (2,879 files) takes about 30 seconds to index and publish from scratch, and 178 MB in the store.
- The client and server must run the same GraphCode version. Publishing fails with a clear message if they differ.
- CodeGraph collects anonymous usage data by default. GraphCode always turns that off.

## How it works

`graphcode index` runs CodeGraph, then packs its database, the indexed source and some metadata into one gzipped SQLite file. The store unpacks that into a new folder and switches to it in one step, so agents never see a half-written graph. Links between repos are worked out when you ask, by matching each repo's imports to the package names the others provide.

## Licence

[MIT](LICENSE). CodeGraph is © Colby Mchenry, also MIT, and is installed as a dependency rather than copied here.
