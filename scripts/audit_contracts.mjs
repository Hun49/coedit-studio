#!/usr/bin/env node
/**
 * Index documented CoEdit skill dependencies and tool calls against the local
 * skill folders and MCP server implementations. This is a static consistency
 * check, not a substitute for reviewing workflow semantics.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

const TOOL_REFERENCE_PREFIXES = [
  "after_effects_",
  "analyze_",
  "animate_",
  "apply_",
  "backup_",
  "capture_",
  "check_",
  "click_",
  "coedit_",
  "close_",
  "create_",
  "discover_",
  "export_",
  "extract_",
  "focus_",
  "genai_",
  "generate_",
  "get_",
  "import_",
  "init_",
  "inspect_",
  "install_",
  "launch_",
  "list_",
  "mix_",
  "photoshop_",
  "probe_",
  "quit_",
  "read_",
  "record_",
  "render_",
  "request_",
  "reset_",
  "run_",
  "save_",
  "scaffold_",
  "send_",
  "stage_",
  "sync_",
  "transcribe_",
  "trigger_",
  "trim_",
  "type_",
  "update_",
];

const EXTERNAL_TOOLS = new Set([
  "read_file",
  "analyze_javascript_application",
  "capture_native_ui_scenario",
  "inspect_artifact",
  "inspect_sqlite_database",
  "observe_native_ui",
]);

const SKILL_CONTEXT = /\breads?\b.*\bfirst\b|\bloads?\b.*\bfirst\b|\buse\b.*\bskill\b|\b(?:pairs? with|routes? to|feeds)\b/i;
const IGNORED_SKILL_SLUGS = new Set(["after-effects"]);

function walkFiles(dir, predicate, result = []) {
  if (!existsSync(dir)) return result;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(fullPath, predicate, result);
    else if (entry.isFile() && predicate(fullPath)) result.push(fullPath);
  }
  return result;
}

function relativePath(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join("/");
}

function isToolReference(name) {
  return TOOL_REFERENCE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function hasInvocationContext(line, matchIndex) {
  const before = line.slice(0, matchIndex).replace(/`[^`]*`/g, " ");
  return /^\s*(?:[-*]\s*)?(?:call|calls|invoke|invokes|run|runs|execute|executes|open|view|read)(?:\s+(?:and|or|the|also))*\s*$/i.test(before);
}

function isFirstPartyDoc(filePath, text) {
  if (path.basename(filePath) === "AGENTS.md" && path.dirname(filePath) === ".") return true;
  const name = text.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? "";
  return name.startsWith("coedit-");
}

function collectAudit(root = repoRoot) {
  const skillsRoot = path.join(root, ".agents", "skills");
  const skillFiles = walkFiles(skillsRoot, (filePath) => path.basename(filePath) === "SKILL.md");
  const pluginSkillFiles = walkFiles(
    path.join(root, "plugins"),
    (filePath) => path.basename(filePath) === "SKILL.md",
  );
  const allSkillFiles = [...skillFiles, ...pluginSkillFiles];
  const installedSkills = new Set();
  const skills = allSkillFiles.map((filePath) => {
    const text = readFileSync(filePath, "utf8");
    const name = text.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? path.basename(path.dirname(filePath));
    installedSkills.add(name);
    return {
      name,
      path: relativePath(root, filePath),
      description: text.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? "",
    };
  });

  const serverFiles = walkFiles(
    path.join(root, "mcp-servers"),
    (filePath) => path.basename(filePath) === "server.py" && !filePath.includes(`${path.sep}custom${path.sep}`),
  );
  const serverIds = new Set(
    serverFiles.map((filePath) => {
      const moduleName = path.basename(path.dirname(filePath));
      return moduleName.startsWith("coedit_")
        ? moduleName.replace(/^coedit_/, "coedit-").replaceAll("_", "-")
        : moduleName.replaceAll("_", "-");
    }),
  );
  const tools = [];
  for (const filePath of serverFiles) {
    const source = readFileSync(filePath, "utf8");
    const server = path.basename(path.dirname(filePath));
    const matcher = /@mcp\.tool\(\)\s*\r?\n\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/g;
    for (const match of source.matchAll(matcher)) {
      const line = source.slice(0, match.index).split(/\r?\n/).length;
      tools.push({ name: match[1], server, path: relativePath(root, filePath), line });
    }
  }

  const docs = [
    path.join(root, "AGENTS.md"),
    ...allSkillFiles,
  ].filter((filePath) => existsSync(filePath));
  const toolNames = new Set(tools.map((tool) => tool.name));
  const toolReferences = [];
  const unresolvedToolReferences = [];
  const externalToolReferences = [];
  const missingSkillReferences = new Map();
  const externalSkillReferences = new Map();

  for (const filePath of docs) {
    const text = readFileSync(filePath, "utf8");
    const firstParty = isFirstPartyDoc(relativePath(root, filePath), text);
    const lines = text.split(/\r?\n/);
    lines.forEach((lineText, index) => {
      if (SKILL_CONTEXT.test(lineText)) {
        for (const match of lineText.matchAll(/`([a-z][a-z0-9]*(?:-[a-z0-9]+)+)`/g)) {
          const name = match[1];
          const reference = { name, path: relativePath(root, filePath), line: index + 1 };
          if (!installedSkills.has(name) && !serverIds.has(name) && !IGNORED_SKILL_SLUGS.has(name)) {
            const key = `${name}:${reference.path}:${reference.line}`;
            if (firstParty) missingSkillReferences.set(key, reference);
            else externalSkillReferences.set(key, reference);
          }
        }
      }

      for (const match of lineText.matchAll(/`([^`\n]+)`/g)) {
        const code = match[1].trim();
        const name = code.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\(|$)/)?.[1];
        if (!name) continue;
        const reference = { name, path: relativePath(root, filePath), line: index + 1 };
        if (firstParty && isToolReference(name)) {
          const knownLocalTool = toolNames.has(name);
          const knownExternalTool = EXTERNAL_TOOLS.has(name);
          const looksInvoked = code.includes("(") || hasInvocationContext(lineText, match.index);
          if (knownLocalTool || knownExternalTool || looksInvoked) {
            toolReferences.push(reference);
            if (knownLocalTool) continue;
            if (knownExternalTool) externalToolReferences.push(reference);
            else unresolvedToolReferences.push(reference);
          }
        }
      }
    });
  }

  const stats = {
    skills: skills.length,
    servers: serverFiles.length,
    tools: tools.length,
    documentationFiles: docs.length,
    toolReferences: toolReferences.length,
    unresolvedToolReferences: unresolvedToolReferences.length,
    externalToolReferences: externalToolReferences.length,
    unresolvedSkillReferences: missingSkillReferences.size,
    externalSkillReferences: externalSkillReferences.size,
  };
  const sortReferences = (references) =>
    references.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.name.localeCompare(b.name));

  return {
    summary: stats,
    skills: skills.sort((a, b) => a.name.localeCompare(b.name)),
    servers: [...new Set(tools.map((tool) => tool.server))].sort(),
    tools: tools.sort((a, b) => a.name.localeCompare(b.name)),
    unresolvedToolReferences: sortReferences(unresolvedToolReferences),
    externalToolReferences: sortReferences(externalToolReferences),
    unresolvedSkillReferences: sortReferences([...missingSkillReferences.values()]),
    externalSkillReferences: sortReferences([...externalSkillReferences.values()]),
    limitations: [
      "Static name matching cannot determine whether a documented workflow is semantically correct.",
      "References to skills outside CoEdit-owned docs are reported as external dependencies, not audit failures.",
      "Platform support, consent behavior, approval gates, and output quality require qualitative or runtime review.",
    ],
  };
}

function formatReport(report) {
  const { summary } = report;
  const lines = [
    "CoEdit Skill/Tool Contract Audit",
    `Skills: ${summary.skills} | MCP servers: ${summary.servers} | MCP tools: ${summary.tools}`,
    `Docs scanned: ${summary.documentationFiles} | tool references: ${summary.toolReferences}`,
    `Unresolved tool references: ${summary.unresolvedToolReferences}`,
    `External tool references: ${summary.externalToolReferences}`,
    `Unresolved skill references: ${summary.unresolvedSkillReferences}`,
    `External skill references: ${summary.externalSkillReferences}`,
  ];

  for (const ref of report.unresolvedToolReferences.slice(0, 30)) {
    lines.push(`  TOOL ${ref.path}:${ref.line} \`${ref.name}\` is not exposed by a local MCP server`);
  }
  for (const ref of report.externalToolReferences.slice(0, 30)) {
    lines.push(`  EXTERNAL ${ref.path}:${ref.line} \`${ref.name}\` depends on a host or optional external tool`);
  }
  for (const ref of report.unresolvedSkillReferences.slice(0, 30)) {
    lines.push(`  SKILL ${ref.path}:${ref.line} \`${ref.name}\` is not bundled as a skill`);
  }
  for (const ref of report.externalSkillReferences.slice(0, 30)) {
    lines.push(`  EXTERNAL SKILL ${ref.path}:${ref.line} \`${ref.name}\` is not bundled by CoEdit`);
  }
  if (
    report.unresolvedToolReferences.length > 30 ||
    report.externalToolReferences.length > 30 ||
    report.unresolvedSkillReferences.length > 30 ||
    report.externalSkillReferences.length > 30
  ) {
    lines.push("  Additional references are available with `--json`.");
  }

  lines.push("", "Note: this is an index and static consistency check, not a semantic workflow audit.");
  return lines.join("\n");
}

function main(args) {
  const report = collectAudit();
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReport(report)}\n`);
  }
  if (args.includes("--check") && report.unresolvedToolReferences.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}

export { collectAudit, formatReport };
