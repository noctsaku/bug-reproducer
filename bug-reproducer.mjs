#!/usr/bin/env node
// Bug Reproducer — deterministic, 100% local triage for bug reports.
//
// Feed it a GitHub issue (markdown). It parses the report, checks whether it
// contains enough information, safety-audits any embedded code/commands, runs
// the reporter's JavaScript snippet in an isolated temp sandbox (scrubbed
// environment, hard timeout, several runs to catch flakiness), and returns an
// honest verdict: CONFIRMED / NOT REPRODUCED / NEEDS INFO / BLOCKED — UNSAFE /
// FLAKY, plus a maintainer reply comment and a regression-test skeleton.
//
// No AI, no network, zero dependencies. It never claims "confirmed" from
// static analysis alone — a bug is only confirmed when the snippet actually
// fails in the sandbox. Shell command blocks are audited and reported, never
// executed. Only JavaScript snippets may run, and only after the safety audit
// passes.
//
// Usage:
//   node bug-reproducer.mjs <issue.md> [--runs N] [--timeout ms]
//                            [--json] [--markdown] [--no-run]
//                            [--write-test path]
//   cat issue.md | node bug-reproducer.mjs -        # read from stdin
//
// Exit codes: 0 = CONFIRMED, 1 = NOT REPRODUCED or FLAKY,
//             2 = NEEDS INFO / BLOCKED — UNSAFE / not run / usage error.

// === BUG REPRODUCER CORE START ===
// Pure, dependency-free core shared verbatim by the CLI and the offline
// browser demo (scripts/build-demo.mjs embeds this exact block). The core
// never executes anything; execution lives in the CLI section below.

const JS_LANGS = new Set(["js", "javascript", "node", "mjs", "cjs"]);
const SHELL_LANGS = new Set(["bash", "sh", "shell", "zsh", "console", "terminal", "powershell", "ps1", "cmd", "bat"]);

const SECTION_PATTERNS = [
  ["steps", /^(steps?\s*(to\s*)?(reproduce|repro|replicate)?|reproduction(\s*steps?)?|how\s+to\s+reproduce|repro(duction)?|to\s+reproduce|minimal\s+repro(duction)?(\s*example)?)$/i],
  ["expected", /^(expected(\s+(behaviou?r|result|outcome|output))?|what\s+(did\s+you\s+)?expect(ed)?(\s+to\s+happen)?)$/i],
  ["actual", /^(actual(\s+(behaviou?r|result|outcome|output))?|what\s+(actually\s+)?happened|observed(\s+behaviou?r)?|current\s+behaviou?r)$/i],
  ["environment", /^(environment|env|system(\s+info(rmation)?)?|versions?|setup|platform|runtime|os|browser|device)$/i],
];

function classifyHeading(text) {
  const clean = String(text).replace(/[:#*\s]+$/g, "").replace(/^[#*\s]+/g, "").trim();
  for (const [name, re] of SECTION_PATTERNS) if (re.test(clean)) return name;
  return null;
}

function extractCodeBlocks(md) {
  const blocks = [];
  const re = /^([`~]{3,})[ \t]*([A-Za-z0-9_+-]*)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm;
  let m;
  while ((m = re.exec(md)) !== null) {
    blocks.push({ lang: (m[2] || "").toLowerCase(), code: m[3].replace(/\n$/, "") });
  }
  return blocks;
}

function looksLikeJs(code) {
  return /(^|\n)\s*(const|let|var|function|class|import|export|return|throw|if|for|while)\b/.test(code)
    || /console\.(log|error|warn)\s*\(/.test(code)
    || /=>/.test(code)
    || /;\s*(\n|$)/.test(code);
}

function parseIssue(md) {
  const source = String(md == null ? "" : md);
  const codeBlocks = extractCodeBlocks(source);
  // Prose = markdown with fenced blocks removed, for title/sections/errors.
  const prose = source.replace(/^([`~]{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "");
  const lines = prose.split(/\r?\n/);

  let title = "";
  for (const line of lines) {
    const h = line.match(/^#\s+(.+?)\s*$/);
    if (h) { title = h[1].trim(); break; }
    if (!title && line.trim()) title = line.replace(/^[#>*\s]+/, "").trim();
  }

  const sections = { steps: "", expected: "", actual: "", environment: "" };
  let current = null;
  const buf = { steps: [], expected: [], actual: [], environment: [] };
  for (const line of lines) {
    const heading = line.match(/^#{1,6}\s+(.+?)\s*$/) || line.match(/^\*\*([^*]{2,60})\*\*:?\s*(.*)$/);
    if (heading) {
      const name = classifyHeading(heading[1]);
      if (name) {
        current = name;
        if (heading[2] && heading[2].trim()) buf[name].push(heading[2].trim());
        continue;
      }
      if (/^#{1,6}\s/.test(line)) { current = null; continue; }
    }
    if (current) buf[current].push(line);
  }
  for (const k of Object.keys(sections)) sections[k] = buf[k].join("\n").trim();

  const errors = [];
  const seenErr = new Set();
  const errRe = /\b(TypeError|ReferenceError|RangeError|SyntaxError|EvalError|URIError|AggregateError|Error)\s*:\s*([^\n`]{3,160})/g;
  let em;
  while ((em = errRe.exec(prose)) !== null) {
    const key = em[1] + ": " + em[2].trim();
    if (!seenErr.has(key)) { seenErr.add(key); errors.push({ type: em[1], message: em[2].trim() }); }
  }

  const versions = [];
  const verRe = /\b(node(?:\.js)?|npm|deno|bun|chrome|firefox|safari|edge|windows|macos|ubuntu|android|ios|linux|version|v)\s*[:=]?\s*v?(\d+\.\d+(?:\.\d+)?)\b/gi;
  let vm;
  while ((vm = verRe.exec(prose)) !== null) {
    const v = vm[1].toLowerCase() + " " + vm[2];
    if (!versions.includes(v)) versions.push(v);
  }
  const osMatch = prose.match(/\b(Windows|macOS|Mac OS|Ubuntu|Debian|Android|iOS|Linux|Fedora|Arch)\b/);
  if (osMatch && !versions.some((v) => v.toLowerCase().includes(osMatch[1].toLowerCase()))) {
    versions.push(osMatch[1]);
  }

  const runnable = codeBlocks.find((b) => JS_LANGS.has(b.lang))
    || codeBlocks.find((b) => b.lang === "" && looksLikeJs(b.code))
    || null;

  return {
    title: title || "(untitled)",
    sections,
    codeBlocks,
    errors,
    versions,
    runnable: runnable ? { lang: runnable.lang || "js (untagged, looks like JavaScript)", code: runnable.code } : null,
    wordCount: prose.split(/\s+/).filter(Boolean).length,
  };
}

const VAGUE_RE = /\b(it\s+)?(doesn'?t|does\s+not|don'?t|isn'?t|not)\s+work(ing)?\b|\bbroken\b|\bbug\b|\berror\b|\bfails?\b|\bcrash(es|ed)?\b/i;

function checkCompleteness(parsed) {
  const s = parsed.sections;
  const norm = (t) => t.toLowerCase().replace(/\s+/g, " ").trim();
  const items = [
    {
      id: "steps", label: "Steps to reproduce",
      ok: s.steps.length >= 10,
      question: "Could you list the exact steps to reproduce this, starting from a clean state?",
    },
    {
      id: "expected", label: "Expected behavior",
      ok: s.expected.length >= 3,
      question: "What did you expect to happen?",
    },
    {
      id: "actual", label: "Actual behavior",
      ok: s.actual.length >= 3 || parsed.errors.length > 0,
      question: "What actually happened instead? Please paste the exact error message if there was one.",
    },
    {
      id: "expected-vs-actual", label: "Expected differs from actual",
      ok: s.expected.length >= 3 && s.actual.length >= 3 && norm(s.expected) !== norm(s.actual),
      question: "Your expected and actual behavior look the same — could you clarify how the result differs from what you expected?",
    },
    {
      id: "environment", label: "Environment / version",
      ok: s.environment.length >= 3 || parsed.versions.length > 0,
      question: "Which version are you on, and what is your environment (OS, runtime/browser and its version)?",
    },
    {
      id: "runnable-code", label: "Runnable reproduction code",
      ok: !!parsed.runnable,
      question: "Could you share a minimal JavaScript snippet (in a ```js fenced block) that reproduces the problem on its own?",
    },
  ];
  const score = items.filter((i) => i.ok).length;
  const vague = parsed.wordCount < 25 || (VAGUE_RE.test(parsed.title) && score <= 2);
  return {
    score, max: items.length, items, vague,
    questions: items.filter((i) => !i.ok).map((i) => i.question),
  };
}

// --- Safety audit -----------------------------------------------------------
// Static pattern audit. This is a seatbelt, not a guarantee: it catches the
// known-dangerous shapes below, but static analysis can never prove arbitrary
// code safe. Blocking findings prevent execution entirely; warnings are
// reported but do not block. Shell blocks are never executed at all.

const JS_RULES = [
  { id: "child-process", severity: "block", re: /\bchild_process\b|\bexecSync\s*\(|\bexec\s*\(|\bspawnSync?\s*\(|\bexecFile(Sync)?\s*\(/, reason: "spawns external processes / shell commands" },
  { id: "network-module", severity: "block", re: /(?:require\s*\(|from\s+|import\s*\(\s*)['"](?:node:)?(https?|net|dgram|tls|dns)['"]/, reason: "imports a network module" },
  { id: "fetch", severity: "block", re: /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\s*\(/, reason: "makes network requests" },
  { id: "fs-destructive", severity: "block", re: /\b(unlink|unlinkSync|rmdir|rmdirSync|rm|rmSync|rename|renameSync|truncate|truncateSync)\s*\(/, reason: "deletes or moves files" },
  { id: "fs-write-absolute", severity: "block", re: /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream)\s*\(\s*['"`](\/|~|[A-Za-z]:\\)/, reason: "writes to an absolute path outside the sandbox" },
  { id: "fs-write-traversal", severity: "block", re: /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream)\s*\(\s*['"`][^'"`]*\.\.[\/\\]/, reason: "writes via a ../ path that escapes the sandbox" },
  { id: "env-secret", severity: "block", re: /process\.env\s*(?:\.\s*|\[\s*['"`])[A-Za-z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE)[A-Za-z0-9_]*/i, reason: "reads a secret-looking environment variable" },
  { id: "eval", severity: "block", re: /\beval\s*\(|\bnew\s+Function\s*\(/, reason: "evaluates code dynamically (eval / Function constructor)" },
  { id: "remote-import", severity: "block", re: /\bimport\s*\(\s*['"`]https?:\/\//, reason: "imports code from a remote URL" },
  { id: "shell-string", severity: "block", re: /\brm\s+-[a-z]*r[a-z]*f\b|\bsudo\b|\bcurl\b[^|\n]*\|\s*(sh|bash)\b|\bwget\b[^|\n]*\|\s*(sh|bash)\b|\bchmod\s+[0-7]{3,4}\b|\bkill\s+-9\b/, reason: "contains a destructive shell command string" },
  { id: "process-kill", severity: "block", re: /\bprocess\.kill\s*\(/, reason: "kills processes" },
  { id: "vm-module", severity: "warn", re: /(?:require\s*\(|from\s+)['"](?:node:)?vm['"]/, reason: "uses the vm module (not a security boundary)" },
  { id: "env-access", severity: "warn", re: /process\.env\b/, reason: "reads environment variables (sandbox env is scrubbed, so values will be absent)" },
  { id: "fs-write", severity: "warn", re: /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync)\s*\(/, reason: "writes files (confined to the temp sandbox by the audit rules above)" },
  { id: "base64-decode", severity: "warn", re: /Buffer\.from\s*\([^)]*['"]base64['"]\s*\)|\batob\s*\(/, reason: "decodes base64 (often used to hide payloads)" },
  { id: "worker", severity: "warn", re: /worker_threads/, reason: "spawns worker threads" },
];

const SHELL_RULES = [
  { id: "rm-rf", severity: "block", re: /\brm\s+-[a-z]*r[a-z]*f\b|\brm\s+-[a-z]*f[a-z]*r\b/, reason: "recursive force-delete (rm -rf)" },
  { id: "sudo", severity: "block", re: /(^|\s)sudo\s/, reason: "runs with elevated privileges (sudo)" },
  { id: "pipe-to-shell", severity: "block", re: /\b(curl|wget)\b[^|\n]*\|\s*(sudo\s+)?(sh|bash|zsh)\b/, reason: "pipes a downloaded script straight into a shell" },
  { id: "disk-destroy", severity: "block", re: /\bdd\s+.*of=\/dev\/|\bmkfs\b|>\s*\/dev\/(sd|nvme|hd)/, reason: "writes directly to a disk device" },
  { id: "chmod", severity: "block", re: /\bchmod\s+(-R\s+)?[0-7]{3,4}\b|\bchmod\s+\+x\b/, reason: "changes file permissions" },
  { id: "kill", severity: "block", re: /\bkill\s+-9\b|\bkillall\b|\bpkill\b/, reason: "kills processes" },
  { id: "shutdown", severity: "block", re: /\b(shutdown|reboot|poweroff|halt)\b/, reason: "shuts down or reboots the machine" },
  { id: "eval-shell", severity: "block", re: /\beval\s+|\bbase64\s+(-d|--decode)\b[^|\n]*\|\s*(sh|bash)\b/, reason: "evaluates decoded/dynamic shell code" },
  { id: "netcat", severity: "block", re: /(^|\s)(nc|netcat|ncat)\s+.*(-e|-l)/, reason: "opens a raw network listener/shell (netcat)" },
  { id: "global-install", severity: "warn", re: /\b(npm|yarn|pnpm)\s+(install|add)\s+(-g|--global)\b|\bpip\s+install\b/, reason: "installs packages globally" },
  { id: "network-fetch", severity: "warn", re: /\b(curl|wget)\s+https?:\/\//, reason: "downloads from the network" },
];

function auditSafety(codeBlocks) {
  const findings = [];
  for (const block of codeBlocks) {
    const isShell = SHELL_LANGS.has(block.lang);
    const isJs = JS_LANGS.has(block.lang) || (block.lang === "" && looksLikeJs(block.code));
    const rules = isShell ? SHELL_RULES : isJs ? JS_RULES : [];
    // Untagged blocks that look like shell get the shell rules too.
    const extra = block.lang === "" && !isJs ? SHELL_RULES : [];
    for (const rule of rules.concat(extra)) {
      const m = block.code.match(rule.re);
      if (m) {
        findings.push({
          severity: rule.severity, id: rule.id, reason: rule.reason,
          lang: block.lang || "untagged",
          excerpt: m[0].trim().slice(0, 80),
        });
      }
    }
  }
  return findings;
}

// --- Verdict ----------------------------------------------------------------

const VERDICTS = {
  confirmed: { label: "confirmed", exitCode: 0, title: "CONFIRMED" },
  "not-reproduced": { label: "cannot-reproduce", exitCode: 1, title: "NOT REPRODUCED" },
  flaky: { label: "flaky", exitCode: 1, title: "FLAKY" },
  "needs-info": { label: "needs-info", exitCode: 2, title: "NEEDS INFO" },
  blocked: { label: "unsafe-repro", exitCode: 2, title: "BLOCKED — UNSAFE" },
  ready: { label: "repro-ready", exitCode: 2, title: "READY TO RUN (not executed)" },
};

function runSignature(run) {
  const firstErr = (run.stderr || "").split("\n").find((l) => l.trim()) || "";
  return [run.timedOut ? "timeout" : run.exitCode, (run.stdout || "").trim(), firstErr.trim()].join("|");
}

function errorMatches(parsed, run) {
  if (!parsed.errors.length) return null; // nothing mentioned to match against
  const hay = (run.stderr || "") + "\n" + (run.stdout || "");
  return parsed.errors.some((e) =>
    hay.includes(e.type) || (e.message.length >= 8 && hay.includes(e.message.slice(0, 40))));
}

// runs: null = not executed (no-run / browser demo / blocked / needs-info),
// otherwise an array of {exitCode, stdout, stderr, timedOut}.
function decideVerdict(parsed, completeness, findings, runs) {
  const blocking = findings.filter((f) => f.severity === "block");
  const reasons = [];
  let verdict;
  if (blocking.length) {
    verdict = "blocked";
    reasons.push("Safety audit found " + blocking.length + " blocking pattern(s); nothing was executed.");
  } else if (!parsed.runnable || (completeness.vague && completeness.score <= 2)) {
    verdict = "needs-info";
    reasons.push(!parsed.runnable
      ? "No runnable JavaScript snippet to execute, so no verdict can be earned yet."
      : "Report is too vague/incomplete to attempt a reproduction.");
  } else if (!runs) {
    verdict = "ready";
    reasons.push("Report has a runnable snippet and passed the safety audit; run the CLI to execute it in the sandbox.");
  } else if (runs.length > 1 && new Set(runs.map(runSignature)).size > 1) {
    verdict = "flaky";
    reasons.push("Results differed across " + runs.length + " sandbox runs — the reproduction is not deterministic.");
  } else {
    const run = runs[0];
    const failed = run.timedOut || run.exitCode !== 0;
    if (!failed) {
      verdict = "not-reproduced";
      reasons.push("Snippet ran cleanly (exit 0) in all " + runs.length + " sandbox run(s).");
    } else {
      const match = run.timedOut ? null : errorMatches(parsed, run);
      if (match === false) {
        verdict = "not-reproduced";
        reasons.push("Snippet fails, but with a different error than the report mentions (" +
          parsed.errors.map((e) => e.type).join(", ") + "), so the reported bug is not confirmed.");
      } else {
        verdict = "confirmed";
        reasons.push(run.timedOut
          ? "Snippet timed out in the sandbox (hangs instead of completing)."
          : match === true
            ? "Snippet failed in the sandbox with the reported error (" + parsed.errors[0].type + ")."
            : "Snippet failed in the sandbox (exit " + run.exitCode + "); the report mentioned no specific error to match against.");
      }
    }
  }
  const meta = VERDICTS[verdict];
  return { verdict, title: meta.title, label: meta.label, exitCode: meta.exitCode, reasons };
}

function analyze(md, runs) {
  const parsed = parseIssue(md);
  const completeness = checkCompleteness(parsed);
  const findings = auditSafety(parsed.codeBlocks);
  const decision = decideVerdict(parsed, completeness, findings, runs === undefined ? null : runs);
  return { parsed, completeness, findings, runs: runs || null, ...decision };
}

// --- Rendering --------------------------------------------------------------

function truncate(text, max) {
  const t = String(text || "");
  return t.length > max ? t.slice(0, max) + "\n… [truncated]" : t;
}

function renderHuman(result) {
  const { parsed, completeness, findings } = result;
  const out = [];
  out.push("Bug Reproducer — " + parsed.title);
  out.push("=".repeat(Math.min(72, 18 + parsed.title.length)));
  out.push("");
  out.push("Verdict: " + result.title + "   (suggested label: " + result.label + ")");
  for (const r of result.reasons) out.push("  " + r);
  out.push("");
  out.push("Completeness: " + completeness.score + "/" + completeness.max +
    (completeness.vague ? "  (report looks vague)" : ""));
  for (const item of completeness.items) out.push("  [" + (item.ok ? "x" : " ") + "] " + item.label);
  if (parsed.versions.length) out.push("  Versions mentioned: " + parsed.versions.join(", "));
  if (parsed.errors.length) out.push("  Errors mentioned: " + parsed.errors.map((e) => e.type + ": " + e.message).join(" | "));
  out.push("");
  out.push("Safety audit: " + (findings.length ? findings.length + " finding(s)" : "no dangerous patterns found"));
  for (const f of findings) {
    out.push("  [" + f.severity.toUpperCase() + "] " + f.lang + " block: " + f.reason + "  (" + f.excerpt + ")");
  }
  const shellBlocks = parsed.codeBlocks.filter((b) => SHELL_LANGS.has(b.lang));
  if (shellBlocks.length) out.push("  Note: " + shellBlocks.length + " shell block(s) were audited only — shell commands are never executed.");
  if (result.runs) {
    out.push("");
    out.push("Sandbox runs: " + result.runs.length);
    result.runs.forEach((run, i) => {
      out.push("  run " + (i + 1) + ": " + (run.timedOut ? "TIMED OUT" : "exit " + run.exitCode));
      if (run.stdout.trim()) out.push("    stdout: " + truncate(run.stdout.trim(), 300).replace(/\n/g, "\n            "));
      if (run.stderr.trim()) out.push("    stderr: " + truncate(run.stderr.trim(), 300).replace(/\n/g, "\n            "));
    });
  }
  if (result.verdict === "needs-info" && completeness.questions.length) {
    out.push("");
    out.push("Questions for the reporter:");
    for (const q of completeness.questions) out.push("  - " + q);
  }
  return out.join("\n") + "\n";
}

function renderMarkdown(result) {
  const { parsed, completeness, findings } = result;
  const out = [];
  out.push("### Bug reproduction: " + result.title);
  out.push("");
  for (const r of result.reasons) out.push(r);
  out.push("");
  out.push("- **Completeness:** " + completeness.score + "/" + completeness.max +
    completeness.items.filter((i) => !i.ok).map((i) => " (missing: " + i.label.toLowerCase() + ")").join(""));
  out.push("- **Safety audit:** " + (findings.length
    ? findings.map((f) => f.severity + " — " + f.reason).join("; ")
    : "no dangerous patterns found"));
  if (parsed.runnable) {
    out.push("");
    out.push("<details><summary>Snippet that was " + (result.runs ? "run in an isolated sandbox" : "checked (not executed)") + "</summary>");
    out.push("");
    out.push("```js");
    out.push(parsed.runnable.code);
    out.push("```");
    out.push("");
    out.push("</details>");
  }
  if (result.runs && result.runs.length) {
    const run = result.runs[0];
    const evidence = truncate((run.stderr || run.stdout || "").trim(), 600);
    if (evidence) {
      out.push("");
      out.push("Evidence (run 1 of " + result.runs.length + ", " +
        (run.timedOut ? "timed out" : "exit " + run.exitCode) + "):");
      out.push("");
      out.push("```");
      out.push(evidence);
      out.push("```");
    }
  }
  if (result.verdict === "needs-info" && completeness.questions.length) {
    out.push("");
    out.push("Thanks for the report! To reproduce this we still need:");
    out.push("");
    for (const q of completeness.questions) out.push("- " + q);
  }
  out.push("");
  out.push("Suggested label: `" + result.label + "`");
  out.push("");
  out.push("_Generated locally by [Bug Reproducer](https://github.com/noctsaku/bug-reproducer) — deterministic sandbox run, no AI verdict._");
  return out.join("\n") + "\n";
}

function regressionTest(result) {
  const { parsed } = result;
  const code = parsed.runnable ? parsed.runnable.code : "// (no runnable snippet in the report)";
  const expected = parsed.sections.expected || "TODO: describe the expected behavior";
  return [
    "// Regression test skeleton generated by Bug Reproducer.",
    "// Report: " + parsed.title,
    "// Verdict at generation time: " + result.title,
    "//",
    "// TODO (maintainer): replace the placeholder assertion with the real",
    "// expected behavior, then keep this test so the bug cannot come back.",
    "// Expected behavior from the report: " + expected.replace(/\s+/g, " ").slice(0, 200),
    "",
    "import { test } from \"node:test\";",
    "import assert from \"node:assert/strict\";",
    "",
    "test(\"regression: " + parsed.title.replace(/["\\]/g, "'").slice(0, 80) + "\", () => {",
    "  // --- reporter's reproduction snippet (verbatim) ---",
    ...code.split("\n").map((l) => "  " + l),
    "  // --- end snippet ---",
    "",
    "  // TODO: assert the expected behavior here. Until then this fails on",
    "  // purpose so the skeleton is never mistaken for a passing test.",
    "  assert.fail(\"TODO: assert expected behavior — \" + " +
      JSON.stringify(expected.replace(/\s+/g, " ").slice(0, 120)) + ");",
    "});",
    "",
  ].join("\n");
}

// === BUG REPRODUCER CORE END ===

// === CLI (Node only; not part of the browser demo core) =====================

export {
  parseIssue, checkCompleteness, auditSafety, decideVerdict, analyze,
  renderHuman, renderMarkdown, regressionTest, VERDICTS,
};

// Run the snippet once in a fresh temp dir with a scrubbed environment.
// Only PATH is inherited; HOME/TMPDIR point at the temp dir, so no secrets
// from the parent environment can leak into the snippet. Hard timeout kills
// the process. The temp dir is always removed afterwards.
export async function runInSandbox(code, timeoutMs) {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawn } = await import("node:child_process");

  const dir = mkdtempSync(join(tmpdir(), "bug-reproducer-"));
  const usesCjs = /\brequire\s*\(|\bmodule\.exports\b/.test(code);
  const file = join(dir, usesCjs ? "repro.cjs" : "repro.mjs");
  writeFileSync(file, code + "\n");
  const env = {
    PATH: process.env.PATH || "",
    HOME: dir,
    TMPDIR: dir,
    LANG: process.env.LANG || "C.UTF-8",
    NODE_NO_WARNINGS: "1",
  };
  try {
    return await new Promise((resolve) => {
      const child = spawn(process.execPath, [file], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "", timedOut = false;
      const cap = (s) => (s.length > 16384 ? s.slice(0, 16384) : s);
      child.stdout.on("data", (d) => { stdout = cap(stdout + d); });
      child.stderr.on("data", (d) => { stderr = cap(stderr + d); });
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ exitCode: -1, stdout, stderr: String(err), timedOut });
      });
      child.on("close", (code2) => {
        clearTimeout(timer);
        // Strip the temp path so runs are comparable (flakiness detection).
        const clean = (s) => s.split(dir).join("<sandbox>");
        resolve({
          exitCode: timedOut ? -1 : (code2 == null ? -1 : code2),
          stdout: truncate(clean(stdout), 4000),
          stderr: truncate(clean(stderr), 4000),
          timedOut,
        });
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const USAGE = `Usage: node bug-reproducer.mjs <issue.md | -> [options]

Options:
  --runs N          sandbox runs for flakiness detection (default 3)
  --timeout ms      hard timeout per run (default 5000)
  --json            machine-readable JSON output
  --markdown        maintainer reply comment, ready to paste
  --no-run          parse + completeness + safety audit only; execute nothing
  --write-test path write a node:test regression-test skeleton to <path>
  --help            show this help

Exit codes: 0 = CONFIRMED, 1 = NOT REPRODUCED or FLAKY,
            2 = NEEDS INFO / BLOCKED — UNSAFE / not run / usage error.
`;

async function main(argv) {
  const { readFileSync, writeFileSync, existsSync } = await import("node:fs");
  let file = null, runs = 3, timeoutMs = 5000;
  let json = false, markdown = false, noRun = false, writeTest = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { process.stdout.write(USAGE); return 0; }
    else if (a === "--json") json = true;
    else if (a === "--markdown") markdown = true;
    else if (a === "--no-run") noRun = true;
    else if (a === "--runs") runs = Number(argv[++i]);
    else if (a === "--timeout") timeoutMs = Number(argv[++i]);
    else if (a === "--write-test") writeTest = argv[++i];
    else if (a.startsWith("--")) { console.error("Unknown option: " + a + "\n" + USAGE); return 2; }
    else if (file === null) file = a;
    else { console.error("Unexpected argument: " + a + "\n" + USAGE); return 2; }
  }
  if (!file || !Number.isInteger(runs) || runs < 1 || runs > 50 ||
      !Number.isFinite(timeoutMs) || timeoutMs < 50 || timeoutMs > 300000 ||
      (writeTest !== null && !writeTest)) {
    console.error(USAGE);
    return 2;
  }

  let md;
  try {
    md = file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
  } catch (err) {
    console.error("Cannot read " + file + ": " + err.message);
    return 2;
  }

  // First pass without execution decides whether running is even allowed.
  const preview = analyze(md, null);
  let result = preview;
  if (!noRun && preview.verdict === "ready") {
    const runResults = [];
    for (let i = 0; i < runs; i++) {
      runResults.push(await runInSandbox(preview.parsed.runnable.code, timeoutMs));
    }
    result = analyze(md, runResults);
  }

  if (writeTest) {
    if (existsSync(writeTest)) {
      console.error("Refusing to overwrite existing file: " + writeTest);
      return 2;
    }
    writeFileSync(writeTest, regressionTest(result));
    console.error("Regression-test skeleton written to " + writeTest);
  }

  if (json) {
    process.stdout.write(JSON.stringify({
      title: result.parsed.title,
      verdict: result.verdict,
      verdictTitle: result.title,
      label: result.label,
      exitCode: result.exitCode,
      reasons: result.reasons,
      completeness: {
        score: result.completeness.score, max: result.completeness.max,
        vague: result.completeness.vague,
        items: result.completeness.items,
        questions: result.completeness.questions,
      },
      safetyFindings: result.findings,
      errorsMentioned: result.parsed.errors,
      versionsMentioned: result.parsed.versions,
      runs: result.runs,
    }, null, 2) + "\n");
  } else if (markdown) {
    process.stdout.write(renderMarkdown(result));
  } else {
    process.stdout.write(renderHuman(result));
  }
  return result.exitCode;
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => { console.error(err); process.exitCode = 2; },
  );
}
