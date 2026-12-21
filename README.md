# GraphCode

A shared code graph for AI coding agents, on plain SQLite files. It needs no Spanner, no cloud account and no database server.

GraphCode is an open source take on Google's [SpannerCG](https://cloud.google.com/blog/products/databases/cut-ai-coding-agent-token-costs-with-code-graphs-on-spanner). You index each repo once. Any agent that speaks MCP can then ask how code works, who calls what, and what a change could break, including in repos it has never checked out.

SpannerCG is itself a fork of [CodeGraph](https://github.com/colbymchenry/codegraph), an MIT-licensed tool that builds a local graph in SQLite. GraphCode uses CodeGraph unmodified, as a dependency, for parsing and single-repo queries. It adds:

- one store holding many repos, with their source, so nobody needs a checkout
- links between repos: who uses this function in other codebases
- exact links, from compiler-made SCIP indexes, where you supply them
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

## Exact links

By default, links between functions are matched by name, so some are missing or wrong. A compiler knows better. [SCIP](https://github.com/scip-code/scip) is a common format for what it knows, and there are SCIP indexers for most popular languages. Run one, then pass its output to `index`:

```bash
npx @sourcegraph/scip-python index . --project-name payments   # writes index.scip
graphcode index --scip index.scip
```

Use `--scip` more than once for a repo with several languages. Install the repo's dependencies first, because links to other repos are exact only if the indexer can find them.

Where the compiler has an answer, GraphCode removes wrong links, adds missing ones, and tells apart methods that share a name: `graphcode usages Ledger.add` no longer lists calls to `Cart.add`. Everything else keeps its name-based links, and answers that mix the two say which is which.

Pass `--scip` every time you index. Without it, the published graph goes back to name-based links. If a file has changed since the SCIP index was built, GraphCode says so and keeps that file's name-based links.

Tried with scip-python, scip-typescript and scip-go. Other indexers write the same format, but have not been tested. Links between repos also need a language GraphCode knows: JavaScript, TypeScript, Python, Go or Rust.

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

For finding who uses a function across repos, yes. For most other questions we tried, no.

We gave Claude Sonnet 5.6 the same questions in Claude Code, three times each: with plain file tools (Read, Grep, Glob), and with GraphCode added.

**Questions that span repos.** Ten Python and Go repos, indexed with SCIP. "No checkout" means the agent had the graph but none of the code. Average tokens per question:

| Question | Files | Files + graph | Graph, no checkout |
|---|---|---|---|
| Who calls `escape()` in other repos? | 79,794 | 45,522 | 25,557 |
| Who calls `FlagSet.Lookup` in another repo? | 36,926 | 19,949 | 19,774 |
| Which classes subclass one from this repo? | 37,593 | 56,582 | 79,146 |
| How does a page render, across three repos? | 37,537 | 58,064 | 48,515 |
| How is a session cookie checked, across three repos? | 52,407 | 79,447 | 56,029 |
| **Average** | 48,851 | 51,913 | 45,804 |
| **Average cost** | $0.081 | $0.070 | $0.072 |

Answers with the graph named every fact we checked for. Answers from files alone named 97%.

**Questions within one repo**, indexed without SCIP. Every answer named every fact:

| | Tokens, files | Tokens, graph | Cost, files | Cost, graph |
|---|---|---|---|---|
| Django 5.2 | 31,678 | 44,253 | $0.053 | $0.059 |
| SpannerCG 0.1.19 | 83,776 | 82,714 | $0.108 | $0.093 |

What we take from this:

- "Who uses this?" across repos is where the graph pays: about 45% fewer tokens, and one call instead of several searches.
- It also works with nothing checked out, for about the same tokens overall as searching full checkouts.
- "How does this work?" questions cost more tokens with the graph, not fewer.
- The subclass question went badly because no tool lists everything that uses a repo, so the agent asked about classes one at a time.
- These are small tests: five questions per set, one model, and mostly well-known projects.

The tests and every answer are in [`bench/`](bench). Run them on your own code before counting on savings.

CodeGraph's own `explore` returns up to 24 KB of source per call. In our first test, passing that straight through used 38% more tokens than plain file tools on Django, which is why GraphCode returns a map by default. Pass `source: true` to get the source as well.

## Limits

- Without a SCIP index, links are matched by name, so some will be missing or wrong.
- Links between repos cover JavaScript, TypeScript, Python, Go and Rust. Without SCIP they do not follow CommonJS `require()`.
- Publishing uploads the whole graph, not just what changed. Django (2,879 files) takes about 30 seconds to index and publish from scratch, and 178 MB in the store.
- The client and server must run the same GraphCode version. Publishing fails with a clear message if they differ.
- CodeGraph collects anonymous usage data by default. GraphCode always turns that off.

## How it works

`graphcode index` runs CodeGraph, then packs its database, the indexed source and some metadata into one gzipped SQLite file. The store unpacks that into a new folder and switches to it in one step, so agents never see a half-written graph. Links between repos are worked out when you ask, by matching each repo's imports to the package names the others provide.

## Licence

[MIT](LICENSE). CodeGraph is © Colby Mchenry, also MIT, and is installed as a dependency rather than copied here.
