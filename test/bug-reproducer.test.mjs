import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  parseIssue, checkCompleteness, auditSafety, analyze,
  renderHuman, renderMarkdown, regressionTest, runInSandbox,
} from "../bug-reproducer.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const example = (name) => readFileSync(join(root, "examples", name), "utf8");

const GOOD = `# Crash on save

## Steps to reproduce
1. Run the snippet

\`\`\`js
const x = null;
console.log(x.y);
\`\`\`

## Expected behavior
It prints the value.

## Actual behavior
TypeError: Cannot read properties of null (reading 'y')

## Environment
Node v20.11.0 on Linux, version 1.2.3
`;

// --- Parser -----------------------------------------------------------------

test("parser: title, sections, code, errors, versions", () => {
  const p = parseIssue(GOOD);
  assert.equal(p.title, "Crash on save");
  assert.match(p.sections.steps, /Run the snippet/);
  assert.match(p.sections.expected, /prints the value/);
  assert.match(p.sections.actual, /TypeError/);
  assert.match(p.sections.environment, /Node/);
  assert.equal(p.codeBlocks.length, 1);
  assert.equal(p.codeBlocks[0].lang, "js");
  assert.equal(p.errors[0].type, "TypeError");
  assert.ok(p.versions.some((v) => v.includes("20.11.0")));
  assert.ok(p.runnable);
});

test("parser: heading variants and case-insensitivity", () => {
  const p = parseIssue([
    "# Bug", "", "## How to Reproduce", "do the thing", "",
    "### EXPECTED RESULT", "works", "", "## What actually happened", "broke", "",
    "## System Info", "Windows 11",
  ].join("\n"));
  assert.match(p.sections.steps, /do the thing/);
  assert.match(p.sections.expected, /works/);
  assert.match(p.sections.actual, /broke/);
  assert.match(p.sections.environment, /Windows/);
});

test("parser: bold-label sections", () => {
  const p = parseIssue("# Bug\n\n**Steps to reproduce:** click save twice\n\n**Expected behavior:** saves once\n");
  assert.match(p.sections.steps, /click save/);
  assert.match(p.sections.expected, /saves once/);
});

test("parser: title falls back to first line", () => {
  assert.equal(parseIssue("App crashes on startup\n\nmore text").title, "App crashes on startup");
});

test("parser: untagged JS-looking block is runnable, shell block is not", () => {
  const js = parseIssue("# B\n\n```\nconsole.log(1);\n```\n");
  assert.ok(js.runnable);
  const sh = parseIssue("# B\n\n```bash\necho hi\n```\n");
  assert.equal(sh.runnable, null);
});

test("parser: empty input does not crash", () => {
  const p = parseIssue("");
  assert.equal(p.title, "(untitled)");
  assert.equal(p.runnable, null);
});

// --- Completeness -----------------------------------------------------------

test("completeness: full report scores max", () => {
  const c = checkCompleteness(parseIssue(GOOD));
  assert.equal(c.score, c.max);
  assert.equal(c.vague, false);
  assert.deepEqual(c.questions, []);
});

test("completeness: vague report flagged with specific questions", () => {
  const c = checkCompleteness(parseIssue(example("needs-info-vague.md")));
  assert.equal(c.vague, true);
  assert.ok(c.score <= 1);
  assert.ok(c.questions.length >= 4);
  assert.ok(c.questions.some((q) => /steps/i.test(q)));
  assert.ok(c.questions.some((q) => /snippet/i.test(q)));
});

test("completeness: identical expected/actual is flagged", () => {
  const md = GOOD.replace("It prints the value.", "TypeError: Cannot read properties of null (reading 'y')");
  const c = checkCompleteness(parseIssue(md));
  const item = c.items.find((i) => i.id === "expected-vs-actual");
  assert.equal(item.ok, false);
});

// --- Safety audit -----------------------------------------------------------

const audit = (lang, code) => auditSafety([{ lang, code }]);
const blocks = (findings) => findings.filter((f) => f.severity === "block");

test("safety: benign JS passes with no blocking findings", () => {
  assert.equal(blocks(audit("js", "const a = [1,2,3];\nconsole.log(a.map(x => x * 2));")).length, 0);
});

test("safety: rm -rf and sudo in shell blocked", () => {
  const f = audit("bash", "sudo rm -rf /tmp/x");
  assert.ok(f.some((x) => x.id === "rm-rf"));
  assert.ok(f.some((x) => x.id === "sudo"));
});

test("safety: curl | sh blocked", () => {
  assert.ok(audit("bash", "curl https://x.invalid/i.sh | sh").some((x) => x.id === "pipe-to-shell"));
  assert.ok(audit("sh", "wget -qO- https://x.invalid/i.sh | sudo bash").some((x) => x.id === "pipe-to-shell"));
});

test("safety: JS network access blocked (fetch, http import)", () => {
  assert.ok(blocks(audit("js", "await fetch('https://example.com')")).length);
  assert.ok(blocks(audit("js", "import https from 'node:https';")).length);
  assert.ok(blocks(audit("js", "const net = require('net');")).length);
});

test("safety: JS child_process and shell strings blocked", () => {
  assert.ok(blocks(audit("js", "import { execSync } from 'node:child_process';")).length);
  assert.ok(blocks(audit("js", "const cmd = 'rm -rf /';")).length);
});

test("safety: JS fs deletion and outside-temp writes blocked", () => {
  assert.ok(blocks(audit("js", "import { unlinkSync } from 'node:fs';\nunlinkSync('x');")).length);
  assert.ok(blocks(audit("js", "writeFileSync('/etc/passwd', 'x')")).length);
  assert.ok(blocks(audit("js", "writeFileSync('../escape.txt', 'x')")).length);
});

test("safety: secret env access blocked, plain env only warned", () => {
  assert.ok(blocks(audit("js", "console.log(process.env.API_KEY)")).length);
  const plain = audit("js", "console.log(process.env.NODE_ENV)");
  assert.equal(blocks(plain).length, 0);
  assert.ok(plain.some((x) => x.severity === "warn"));
});

test("safety: eval / Function / remote import blocked", () => {
  assert.ok(blocks(audit("js", "eval(userInput)")).length);
  assert.ok(blocks(audit("js", "new Function('return 1')()")).length);
  assert.ok(blocks(audit("js", "await import('https://example.com/x.js')")).length);
});

test("safety: chmod, kill, dd blocked in shell", () => {
  assert.ok(blocks(audit("bash", "chmod 777 file")).length);
  assert.ok(blocks(audit("bash", "kill -9 1234")).length);
  assert.ok(blocks(audit("bash", "dd if=/dev/zero of=/dev/sda")).length);
});

// --- Verdict logic (fake runs) ----------------------------------------------

const failRun = { exitCode: 1, stdout: "", stderr: "TypeError: Cannot read properties of null (reading 'y')\n    at file", timedOut: false };
const okRun = { exitCode: 0, stdout: "3000000\n", stderr: "", timedOut: false };

test("verdict: confirmed when failure matches reported error", () => {
  const r = analyze(GOOD, [failRun, failRun, failRun]);
  assert.equal(r.verdict, "confirmed");
  assert.equal(r.label, "confirmed");
  assert.equal(r.exitCode, 0);
});

test("verdict: confirmed without mentioned error says so", () => {
  const md = GOOD.replace("TypeError: Cannot read properties of null (reading 'y')", "It crashes hard.");
  const r = analyze(md, [failRun]);
  assert.equal(r.verdict, "confirmed");
  assert.match(r.reasons.join(" "), /no specific error/);
});

test("verdict: different error than reported is NOT confirmed", () => {
  const other = { exitCode: 1, stdout: "", stderr: "ReferenceError: z is not defined", timedOut: false };
  const r = analyze(GOOD, [other, other]);
  assert.equal(r.verdict, "not-reproduced");
  assert.match(r.reasons.join(" "), /different error/);
});

test("verdict: clean runs = not reproduced", () => {
  const r = analyze(GOOD, [okRun, okRun, okRun]);
  assert.equal(r.verdict, "not-reproduced");
  assert.equal(r.label, "cannot-reproduce");
  assert.equal(r.exitCode, 1);
});

test("verdict: differing runs = flaky", () => {
  const r = analyze(GOOD, [okRun, failRun, okRun]);
  assert.equal(r.verdict, "flaky");
  assert.equal(r.label, "flaky");
});

test("verdict: timeout counts as confirmed failure", () => {
  const r = analyze(GOOD, [{ exitCode: -1, stdout: "", stderr: "", timedOut: true }]);
  assert.equal(r.verdict, "confirmed");
  assert.match(r.reasons.join(" "), /timed out/);
});

test("verdict: unsafe report blocked even with fake runs supplied", () => {
  const r = analyze(example("unsafe-curl-pipe.md"), [okRun]);
  assert.equal(r.verdict, "blocked");
  assert.equal(r.label, "unsafe-repro");
  assert.equal(r.exitCode, 2);
});

test("verdict: vague report needs info, never confirmed statically", () => {
  const r = analyze(example("needs-info-vague.md"), null);
  assert.equal(r.verdict, "needs-info");
  assert.equal(r.label, "needs-info");
});

test("verdict: no-run preview of a good report is ready, not confirmed", () => {
  const r = analyze(GOOD, null);
  assert.equal(r.verdict, "ready");
  assert.notEqual(r.verdict, "confirmed");
});

// --- Rendering --------------------------------------------------------------

test("render: human + markdown contain verdict, label, questions", () => {
  const needs = analyze(example("needs-info-vague.md"), null);
  assert.match(renderHuman(needs), /NEEDS INFO/);
  assert.match(renderHuman(needs), /Questions for the reporter/);
  const md = renderMarkdown(analyze(GOOD, [failRun, failRun]));
  assert.match(md, /CONFIRMED/);
  assert.match(md, /Suggested label: `confirmed`/);
  assert.match(md, /TypeError/);
});

test("regression test skeleton embeds snippet and TODO assertion", () => {
  const src = regressionTest(analyze(GOOD, [failRun]));
  assert.match(src, /node:test/);
  assert.match(src, /const x = null;/);
  assert.match(src, /assert\.fail\("TODO:/);
});

// --- Sandbox integration (real execution) -----------------------------------

test("sandbox: throwing snippet fails with its error", async () => {
  const run = await runInSandbox("throw new TypeError('boom');", 5000);
  assert.notEqual(run.exitCode, 0);
  assert.match(run.stderr, /TypeError: boom/);
  assert.equal(run.timedOut, false);
});

test("sandbox: clean snippet exits 0 with stdout", async () => {
  const run = await runInSandbox("console.log('hello');", 5000);
  assert.equal(run.exitCode, 0);
  assert.match(run.stdout, /hello/);
});

test("sandbox: infinite loop is killed by timeout", async () => {
  const run = await runInSandbox("while (true) {}", 400);
  assert.equal(run.timedOut, true);
});

test("sandbox: parent secrets do not leak into the environment", async () => {
  process.env.BUG_REPRODUCER_TEST_SECRET = "dummy-fixture-value-not-real";
  try {
    const run = await runInSandbox(
      "console.log('VAL=' + (process.env.BUG_REPRODUCER_TEST_SECRET || 'absent'));", 5000);
    assert.match(run.stdout, /VAL=absent/);
    assert.doesNotMatch(run.stdout + run.stderr, /dummy-fixture-value-not-real/);
  } finally {
    delete process.env.BUG_REPRODUCER_TEST_SECRET;
  }
});

test("sandbox: temp dir is cleaned up", async () => {
  const run = await runInSandbox(
    "console.log(process.cwd().split('/').pop());", 5000);
  const base = run.stdout.trim();
  assert.match(base, /^bug-reproducer-/);
  assert.equal(existsSync(join(tmpdir(), base)), false);
});

// --- CLI end-to-end ---------------------------------------------------------

function cli(args, opts = {}) {
  try {
    const stdout = execFileSync(process.execPath,
      [join(root, "bug-reproducer.mjs"), ...args],
      { encoding: "utf8", input: opts.input, cwd: root });
    return { code: 0, stdout };
  } catch (err) {
    return { code: err.status, stdout: err.stdout || "" };
  }
}

test("cli: examples give expected verdicts and exit codes", () => {
  const confirmed = cli(["examples/confirmed-typeerror.md"]);
  assert.equal(confirmed.code, 0);
  assert.match(confirmed.stdout, /CONFIRMED/);

  const needs = cli(["examples/needs-info-vague.md"]);
  assert.equal(needs.code, 2);
  assert.match(needs.stdout, /NEEDS INFO/);

  const unsafe = cli(["examples/unsafe-curl-pipe.md"]);
  assert.equal(unsafe.code, 2);
  assert.match(unsafe.stdout, /BLOCKED — UNSAFE/);

  const notRepro = cli(["examples/not-reproduced.md"]);
  assert.equal(notRepro.code, 1);
  assert.match(notRepro.stdout, /NOT REPRODUCED/);
});

test("cli: --json, --markdown, --no-run, stdin", () => {
  const json = cli(["examples/confirmed-typeerror.md", "--json"]);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.verdict, "confirmed");
  assert.equal(parsed.runs.length, 3);

  const md = cli(["examples/needs-info-vague.md", "--markdown"]);
  assert.match(md.stdout, /Suggested label: `needs-info`/);

  const noRun = cli(["examples/confirmed-typeerror.md", "--no-run"]);
  assert.equal(noRun.code, 2);
  assert.match(noRun.stdout, /READY TO RUN/);

  const stdin = cli(["-"], { input: example("needs-info-vague.md") });
  assert.equal(stdin.code, 2);
  assert.match(stdin.stdout, /NEEDS INFO/);
});

test("cli: --write-test writes skeleton and refuses overwrite", () => {
  const dir = mkdtempSync(join(tmpdir(), "bug-reproducer-test-"));
  try {
    const target = join(dir, "regression.test.mjs");
    const first = cli(["examples/confirmed-typeerror.md", "--write-test", target]);
    assert.equal(first.code, 0);
    assert.match(readFileSync(target, "utf8"), /assert\.fail\("TODO:/);
    const second = cli(["examples/confirmed-typeerror.md", "--write-test", target]);
    assert.equal(second.code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cli: usage errors exit 2", () => {
  assert.equal(cli([]).code, 2);
  assert.equal(cli(["--bogus"]).code, 2);
  assert.equal(cli(["does-not-exist.md"]).code, 2);
});
