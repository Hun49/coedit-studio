import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectAudit } from "../scripts/audit_contracts.mjs";

test("contract audit finds undocumented MCP calls and missing skill dependencies", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "coedit_contract_audit_"));
  try {
    mkdirSync(path.join(root, ".agents", "skills", "coedit-sample"), { recursive: true });
    mkdirSync(path.join(root, ".agents", "skills", "sample-community"), { recursive: true });
    mkdirSync(path.join(root, "mcp-servers", "sample"), { recursive: true });
    mkdirSync(path.join(root, "mcp-servers", "coedit_bootstrap"), { recursive: true });
    writeFileSync(
      path.join(root, ".agents", "skills", "coedit-sample", "SKILL.md"),
      [
        "---",
        "name: coedit-sample",
        "description: test skill",
        "---",
        "Call `run_existing_tool` and `run_missing_tool`.",
        "Read `brand-profile` and `voice-builder` skills first.",
        "Use `coedit-bootstrap` MCP first.",
        "Use a short-form hook for this edit.",
        "Supported actions: `click_button`, `focus_and_capture`.",
        "Call `inspect_artifact` through the optional REA MCP.",
        "Open preview with `read_file`.",
      ].join("\n"),
    );
    writeFileSync(
      path.join(root, "mcp-servers", "sample", "server.py"),
      "@mcp.tool()\ndef run_existing_tool() -> dict:\n    return {}\n",
    );
    writeFileSync(path.join(root, "mcp-servers", "coedit_bootstrap", "server.py"), "");
    writeFileSync(
      path.join(root, ".agents", "skills", "sample-community", "SKILL.md"),
      [
        "---",
        "name: sample-community",
        "description: community skill",
        "---",
        "Reads `brand-profile` first.",
        "A `get-value` control can still read text.",
      ].join("\n"),
    );

    const report = collectAudit(root);
    assert.equal(report.summary.tools, 1);
    assert.equal(report.unresolvedToolReferences.length, 1);
    assert.equal(report.unresolvedToolReferences[0].name, "run_missing_tool");
    assert.equal(report.unresolvedSkillReferences.length, 2);
    assert.ok(report.unresolvedSkillReferences.some((ref) => ref.name === "brand-profile"));
    assert.ok(report.unresolvedSkillReferences.some((ref) => ref.name === "voice-builder"));
    assert.equal(report.externalSkillReferences.length, 1);
    assert.equal(report.externalSkillReferences[0].name, "brand-profile");
    assert.ok(!report.unresolvedSkillReferences.some((ref) => ref.name === "coedit-bootstrap"));
    assert.equal(report.externalToolReferences.length, 2);
    assert.ok(report.externalToolReferences.some((ref) => ref.name === "inspect_artifact"));
    assert.ok(report.externalToolReferences.some((ref) => ref.name === "read_file"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
