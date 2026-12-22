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

## Before you change a shared API

Ask what the other repos use:

```bash
graphcode usages                     # everything they use from this repo
graphcode usages Ledger.add          # every use of one symbol
graphcode usages --kind extends      # every subclass, direct or not
```

Uses in tests, examples and docs are counted but not listed. Add `--tests` to list them.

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
| `cross_repo_usages` | What do other repos use from this one, and where? For one symbol or all of them, and optionally only calls or subclasses. |
| `affected_tests` | Which tests could these changed files break? |
| `read_file` | A source file from a repo that is not checked out. |
| `list_repos` | What is in the store? |

The CLI has a command for each. Run `graphcode --help`.

## Does it save tokens?

For finding who calls a function across repos, yes. For making code changes, and for most other questions we tried, no.

We gave Claude Sonnet 5.6 the same work in Claude Code, three times each: with plain file tools, and with GraphCode added. All repos below were checked out side by side and indexed with SCIP. "No checkout" means the agent had the graph but none of the code.

**Code changes across two large repos.** Django 6.1 and Wagtail 8.1, about 800,000 lines of Python. The agent edited a copy of both, and a script that does not use the graph checked every place that had to change, then imported both projects and rendered some widgets.

| Change | Tokens, files | Tokens, graph | Cost, files | Cost, graph |
|---|---|---|---|---|
| Make an argument required, and fix every call | 56,965 | 63,139 | $0.080 | $0.069 |
| Rename a method, and fix every call | 45,771 | 58,320 | $0.053 | $0.062 |
| Add an argument to a widget method and its overrides | 179,754 | 167,328 | $0.271 | $0.266 |
| Add an argument to a list view method and its overrides | 205,286 | 213,665 | $0.274 | $0.274 |
| **Average** | 121,944 | 125,613 | $0.170 | $0.168 |

No real difference. Every run changed every place it had to. One run without the graph also changed a method it should have left alone. Reading and editing files is most of the work, and the agent asked the graph anything in only 6 of its 12 runs.

**Questions about the same two repos.** Average tokens:

| Question | Files | Files + graph | Graph, no checkout |
|---|---|---|---|
| Who calls `Paginator.get_page`? | 40,559 | 35,853 | 21,353 |
| Which Wagtail classes subclass a Django widget? | 32,781 | 108,587 | 121,832 |
| Which methods override the list view's `get_queryset`? | 79,626 | 105,935 | 102,463 |
| How does a page request become a page? | 74,887 | 132,263 | 129,297 |
| **Average** | 56,963 | 95,659 | 93,736 |
| **Average cost** | $0.090 | $0.104 | $0.116 |

**Questions across ten smaller repos** in Python and Go. The first five are the ones `cross_repo_usages` was improved for. The second five were written afterwards and nothing was tuned for them.

| Question | Files | Files + graph | Graph, no checkout |
|---|---|---|---|
| Who calls `escape()`? | 87,018 | 35,435 | 25,607 |
| Who calls `FlagSet.Lookup`? | 36,555 | 23,054 | 18,916 |
| Which classes subclass one from click? | 43,099 | 32,018 | 32,312 |
| How does a page render? | 37,498 | 47,601 | 40,454 |
| How is a session cookie checked? | 82,610 | 68,436 | 66,992 |
| **Average of the first five** | 57,356 | 41,309 | 36,856 |
| **Average cost** | $0.087 | $0.062 | $0.053 |
| Which classes subclass one from Werkzeug? | 71,787 | 44,774 | 31,204 |
| What do other repos use from ItsDangerous? | 50,589 | 30,875 | 34,175 |
| What does Flask use from click? | 27,172 | 107,767 | 161,703 |
| Who calls `soft_str()`? | 32,546 | 21,949 | 21,873 |
| How does `flask run` start a server? | 87,799 | 88,143 | 77,543 |
| **Average of the second five** | 53,978 | 58,702 | 65,300 |
| **Average cost** | $0.075 | $0.068 | $0.069 |

**Questions within one repo**, indexed without SCIP:

| | Tokens, files | Tokens, graph | Cost, files | Cost, graph |
|---|---|---|---|---|
| Django 5.2 | 31,678 | 44,253 | $0.053 | $0.059 |
| SpannerCG 0.1.19 | 83,776 | 82,714 | $0.108 | $0.093 |

Answers were right almost everywhere, with or without the graph, so the difference is cost and not quality.

What we take from this:

- "Who calls this?" across repos is where the graph pays, on small and large repos.
- It works with nothing checked out. Plain file tools cannot do that at all, and it is the strongest reason to use this.
- With every repo already on disk, a good model searching text does as well on changes.
- Subclass questions go badly when the base is a whole family. Asking for subclasses of `Widget` does not include subclasses of Django's own `TextInput`, so the agent asks class by class.
- "What does X use from Y?" is one text search when X is on disk. Uses that appear only in type hints can also be missing from the graph.
- These are small tests: one model, three tries each, and well-known projects the model has seen before.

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
