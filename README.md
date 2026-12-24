# Bug Reproducer

Deterministic, 100% local triage for bug reports. Feed it a GitHub issue
(markdown); it parses the report, checks whether it contains enough
information, safety-audits any embedded code/commands, runs the reporter's
JavaScript snippet in an isolated temp sandbox, and returns an honest verdict
— plus a maintainer reply comment and a regression-test skeleton.

**No AI, no network, zero dependencies.** A bug is only "confirmed" when the
snippet actually fails in the sandbox. Static analysis alone never earns a
verdict.

- Repo: https://github.com/noctsaku/bug-reproducer
- Live demo: https://noctsaku.github.io/bug-reproducer/ (parse + completeness
  + safety audit + verdict preview in the browser; it never executes code —
  see below)

## Why

Existing "bug reproducer" tools are mostly AI-agent skill prompts (markdown
instructions for an LLM) or session recorders. Agent skills need an AI model
and tokens, and the same report can get different verdicts on different runs.
Session recorders capture evidence of a bug but don't verify anything.

Bug Reproducer is the deterministic middle ground: same report in, same
verdict out, entirely on your machine, in about a second. It is built for
maintainers who triage issues and want a first pass that is honest about what
it did and didn't prove.

## Install / run

Requires Node.js >= 18. Nothing to install — clone and run:

```bash
git clone https://github.com/noctsaku/bug-reproducer.git
cd bug-reproducer
node bug-reproducer.mjs examples/confirmed-typeerror.md
```

Save an issue's markdown to a file (or pipe it in) and point the tool at it:

```bash
node bug-reproducer.mjs issue.md                  # human report
node bug-reproducer.mjs issue.md --markdown       # maintainer reply, ready to paste
node bug-reproducer.mjs issue.md --json           # machine-readable
node bug-reproducer.mjs issue.md --runs 5 --timeout 10000
node bug-reproducer.mjs issue.md --no-run         # audit only, execute nothing
node bug-reproducer.mjs issue.md --write-test regression.test.mjs
cat issue.md | node bug-reproducer.mjs -          # stdin
```

## What it does

1. **Parse** — title, steps / expected / actual / environment sections
   (common heading variants, case-insensitive, bold labels too), fenced code
   blocks with language, error mentions (`TypeError: ...`), version mentions.
2. **Completeness check** — a 6-item checklist: steps, expected, actual,
   expected ≠ actual, environment/version, runnable code. Every missing item
   becomes a specific, polite question for the reporter. Vague reports
   ("it doesn't work") are flagged as vague.
3. **Safety audit** — before anything runs, embedded code and commands are
   checked for dangerous patterns: `rm -rf`, `sudo`, `curl | sh`, network
   calls (`fetch`, `http`/`net` imports), destructive `fs` calls, writes
   outside the temp dir, secret-looking `process.env` access,
   `child_process`, `eval`, `chmod`, `kill`, and more. **Shell command blocks
   are never executed** — they are audited and reported only. Only JavaScript
   snippets may run, and only if the audit passes.
4. **Sandbox execution** (CLI only) — the snippet runs in a fresh temp
   directory with a scrubbed environment (only `PATH` inherited; `HOME` and
   `TMPDIR` point at the temp dir, so your secrets can't leak in), a hard
   timeout (default 5s), captured stdout/stderr, and repeated runs (default
   3) to detect flakiness. Your original files are never touched; the temp
   dir is deleted afterwards.
5. **Verdict + outputs** — human report, `--json`, `--markdown` maintainer
   reply, a suggested GitHub label, and an optional `node:test`
   regression-test skeleton (`--write-test`) embedding the repro snippet with
   a clearly-marked TODO assertion.

## Verdicts

| Verdict | Meaning | Suggested label | Exit code |
|---|---|---|---|
| CONFIRMED | Snippet failed in the sandbox; if the report mentions an error, it matches (a hang/timeout also counts) | `confirmed` | 0 |
| NOT REPRODUCED | Snippet ran cleanly every run — or fails with a *different* error than reported | `cannot-reproduce` | 1 |
| FLAKY | Results differed across runs | `flaky` | 1 |
| NEEDS INFO | Report too incomplete to attempt; the exact missing pieces are listed as questions | `needs-info` | 2 |
| BLOCKED — UNSAFE | Safety audit failed; **nothing was executed** | `unsafe-repro` | 2 |
| READY TO RUN | `--no-run` / browser preview: audit passed, not executed yet | `repro-ready` | 2 |

Usage errors also exit 2.

## Safety model — and its limits

Read this before running untrusted snippets:

- The safety audit is **static pattern matching**. It catches known-dangerous
  shapes, but static analysis can never prove arbitrary code safe. A cleverly
  obfuscated payload can evade it.
- The sandbox scrubs the environment, confines the working directory to a
  fresh temp dir, enforces a timeout, and deletes the temp dir afterwards.
  It is **not** OS-level isolation: the snippet runs as your user, with your
  filesystem permissions. The audit blocks the obvious ways to abuse that,
  but it is a seatbelt, not a vault.
- For code you genuinely don't trust, run this tool itself inside a VM or
  container. That gives you real isolation; the audit then becomes a second
  layer instead of the only one.
- Shell blocks are never executed under any flag.

## Examples

In [`examples/`](examples/):

- `confirmed-typeerror.md` → CONFIRMED (exit 0)
- `needs-info-vague.md` → NEEDS INFO (exit 2)
- `unsafe-curl-pipe.md` → BLOCKED — UNSAFE (exit 2)
- `not-reproduced.md` → NOT REPRODUCED (exit 1)

## Browser demo

`index.html` is a fully offline single-file demo (no CDNs). It embeds the
exact same core as the CLI (regenerated by `node scripts/build-demo.mjs`, so
the two can't drift). Paste an issue and it shows the parse, completeness,
safety audit and a verdict preview. It **does not execute** the snippet — a
web page can't sandbox-run untrusted code safely — and says so, with the CLI
command to run instead.

## Tests

```bash
npm test   # node --test, 38 tests: parser, completeness, safety patterns,
           # verdict logic, real sandbox runs (timeout, env scrub, cleanup),
           # CLI end-to-end on every example
```

## License

MIT — see [LICENSE](LICENSE).
