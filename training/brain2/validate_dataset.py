#!/usr/bin/env python3
"""
Validate CoEdit Brain 2.0/2.1 JSONL training & held-out evaluation datasets.

Enforces:
- Task tag ('route' | 'plan' | 'tool_call' | 'think' | 'reply') matching schema.json
- Closed action enum, workflow enum, valid CoEdit skill IDs, and MCP tool names
- Dynamic interactive card schema (fields: chips/multi/text, options)
- Strict tool_calls / tool_call parameter checking against AST-verified tool_signatures
- Grounding integrity for 'reply' targets (zero invented paths, zero ${...} templates, zero false QA pass claims)
- Zero duplicate input leakage between train split and held-out split
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from collections import Counter
from pathlib import Path

SCHEMA_PATH = Path(__file__).resolve().parent / "schema.json"
FILE_PATH_RE = re.compile(
    r"(?:projects/[A-Za-z0-9._/\-]+|\b[A-Za-z0-9_\-]+\.(?:mp4|mov|mkv|webm|png|jpg|jpeg|webp|gif|svg|wav|mp3|blend|psd|aep|fcpxml|otio)\b)",
    re.IGNORECASE,
)
UNRESOLVED_TPL_RE = re.compile(r"\$\{[^}]+\}|\{\{[^{}]+\}\}")
PATH_ARG_KEYS = {"output_path", "output_png", "output_psd", "output_aep", "output_svg", "html_path", "save_blend_path", "subtitle_path", "contact_sheet_png", "cut_frames_png", "fcpxml_path"}


def load_schema(schema_path: Path = SCHEMA_PATH) -> dict:
    return json.loads(schema_path.read_text(encoding="utf-8"))


def normalize_input_key(record: dict) -> str:
    task = str(record.get("task", "")).strip()
    inp = record.get("input", {})
    canonical = json.dumps({"task": task, "input": inp}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def extract_referenced_files(text: str) -> set[str]:
    return {m.group(0).strip().lower() for m in FILE_PATH_RE.finditer(text or "")}


def collect_allowed_files(agent_json: dict) -> set[str]:
    allowed: set[str] = set()
    for key in ("preview_files", "output_files"):
        for val in agent_json.get(key) or []:
            s = str(val or "").strip().lower()
            if s:
                allowed.add(s)
                allowed.add(Path(s).name.lower())
    return allowed


def validate_card(card: object, prefix: str) -> list[str]:
    if card is None:
        return []
    if not isinstance(card, dict):
        return [f"{prefix}card must be an object or null"]
    errs: list[str] = []
    title = str(card.get("title") or "").strip()
    fields = card.get("fields")
    if len(title) < 2 or len(title) > 72:
        errs.append(f"{prefix}card.title length must be 2..72")
    if not isinstance(fields, list) or not (1 <= len(fields) <= 3):
        errs.append(f"{prefix}card.fields must have 1..3 items")
        return errs
    for i, f in enumerate(fields):
        if not isinstance(f, dict):
            errs.append(f"{prefix}card.fields[{i}] must be object")
            continue
        if f.get("kind") not in ("chips", "multi", "text"):
            errs.append(f"{prefix}card.fields[{i}].kind invalid: {f.get('kind')}")
        opts = f.get("options")
        if not isinstance(opts, list) or len(opts) > 4:
            errs.append(f"{prefix}card.fields[{i}].options must be list <=4")
        elif f.get("kind") in ("chips", "multi") and len(opts) < 2:
            errs.append(f"{prefix}card.fields[{i}] choice field requires >=2 options")
        for o in opts if isinstance(opts, list) else []:
            if not isinstance(o, dict) or not str(o.get("value", "")).strip() or not str(o.get("label", "")).strip():
                errs.append(f"{prefix}card.fields[{i}] option requires non-empty value/label")
    return errs


def validate_tool_invocation(call: object, schema: dict, prefix: str) -> list[str]:
    if not isinstance(call, dict):
        return [f"{prefix}tool call must be an object"]
    errs: list[str] = []
    name = call.get("name")
    args = call.get("args")
    sigs = schema.get("tool_signatures") or {}
    if name not in schema["tools"]:
        return [f"{prefix}unknown tool '{name}'"]
    if not isinstance(args, dict):
        return [f"{prefix}tool '{name}' args must be an object"]
    allowed_params = set(sigs.get(name, []))
    if allowed_params:
        unknown_args = sorted(k for k in args.keys() if k not in allowed_params)
        if unknown_args:
            errs.append(f"{prefix}tool '{name}' invalid arg(s): {unknown_args}")
    for k, v in args.items():
        if k in PATH_ARG_KEYS and isinstance(v, str) and v.strip():
            clean = v.strip().replace("\\", "/")
            if clean.startswith("/") or ".." in clean.split("/") or not clean.startswith("projects/"):
                errs.append(f"{prefix}tool '{name}' unsafe/non-project path '{v}' in arg '{k}'")
    return errs


def validate_record(record: dict, schema: dict, line_no: int = 0) -> list[str]:
    errs: list[str] = []
    prefix = f"line {line_no}: " if line_no else ""
    if not isinstance(record, dict):
        return [f"{prefix}record must be a JSON object"]

    task = record.get("task")
    valid_tasks = tuple(schema.get("task_schemas", {}).keys()) or ("route", "think", "reply")
    if task not in valid_tasks:
        return [f"{prefix}invalid task '{task}' (expected one of {valid_tasks})"]

    inp = record.get("input")
    out = record.get("output")
    if not isinstance(inp, dict) or not isinstance(out, dict):
        return [f"{prefix}both 'input' and 'output' must be JSON objects"]

    spec = schema["task_schemas"][task]
    req = set(spec.get("required", []))
    props = set(spec.get("properties", {}).keys())
    missing = req - set(out.keys())
    extra = set(out.keys()) - props
    if missing:
        errs.append(f"{prefix}missing output keys: {sorted(missing)}")
    if extra:
        errs.append(f"{prefix}unexpected output keys: {sorted(extra)}")
    if errs:
        return errs

    valid_skills = set(schema["skills"])
    valid_tools = set(schema["tools"])

    if task == "route":
        action = out["action"]
        workflow = out["workflow"]
        if action not in schema["closed_actions"]:
            errs.append(f"{prefix}invalid action '{action}'")
        if workflow not in schema["workflows"]:
            errs.append(f"{prefix}invalid workflow '{workflow}'")
        skills = out["skills"]
        tools = out["tools"]
        if not isinstance(skills, list) or len(skills) > 3 or any(s not in valid_skills for s in skills):
            errs.append(f"{prefix}invalid or >3 skills: {skills}")
        if not isinstance(tools, list) or len(tools) > 4 or any(t not in valid_tools for t in tools):
            errs.append(f"{prefix}invalid or >4 tools: {tools}")

        q = out["clarify_question"]
        choices = out["choices"]
        brief = str(out["agent_brief"] or "").strip()
        if not isinstance(choices, list) or len(choices) > 4:
            errs.append(f"{prefix}choices must be a list of <=4 strings")
        if action == "ask_user":
            if not isinstance(q, str) or len(q.strip()) < 4:
                errs.append(f"{prefix}ask_user requires non-empty clarify_question")
            if not isinstance(choices, list) or len(choices) < 2:
                errs.append(f"{prefix}ask_user requires 2..4 choices")
            if brief:
                errs.append(f"{prefix}ask_user must keep agent_brief empty")
        else:
            if q not in (None, ""):
                errs.append(f"{prefix}action '{action}' must have null/empty clarify_question")
            if not brief or len(brief) > 480:
                errs.append(f"{prefix}action '{action}' requires 1..480 char agent_brief")
        if "card" in out:
            errs.extend(validate_card(out.get("card"), prefix))

    elif task == "plan":
        reasoning = str(out["reasoning"] or "").strip()
        title = str(out["title"] or "").strip()
        summary = str(out["summary"] or "").strip()
        script = out["script"]
        steps = out["steps"]
        route = out["route"]
        recipe = out["recipe"]
        tool_calls = out["tool_calls"]
        if not (8 <= len(reasoning) <= 240):
            errs.append(f"{prefix}plan.reasoning length out of 8..240")
        if not (2 <= len(title) <= 80):
            errs.append(f"{prefix}plan.title length out of 2..80")
        if not (8 <= len(summary) <= 360):
            errs.append(f"{prefix}plan.summary length out of 8..360")
        if not isinstance(script, list) or not (1 <= len(script) <= 6):
            errs.append(f"{prefix}plan.script must have 1..6 items")
        if not isinstance(steps, list) or not (2 <= len(steps) <= 5):
            errs.append(f"{prefix}plan.steps must have 2..5 items")
        if route not in ("direct", "guided_direct", "cli_agent"):
            errs.append(f"{prefix}plan.route invalid: {route}")
        if recipe is not None:
            if not isinstance(recipe, dict) or recipe.get("kind") not in ("html_motion", "html_banner", "thumbnail"):
                errs.append(f"{prefix}plan.recipe invalid")
        if not isinstance(tool_calls, list) or len(tool_calls) > 5:
            errs.append(f"{prefix}plan.tool_calls must be list <=5")
        else:
            for idx, tc in enumerate(tool_calls):
                errs.extend(validate_tool_invocation(tc, schema, f"{prefix}plan.tool_calls[{idx}]: "))

    elif task == "tool_call":
        reasoning = str(out["reasoning"] or "").strip()
        tc = out["tool_call"]
        done = out["done"]
        hint = str(out["status_hint"] or "").strip()
        if not (8 <= len(reasoning) <= 220):
            errs.append(f"{prefix}tool_call.reasoning length out of 8..220")
        if not isinstance(done, bool):
            errs.append(f"{prefix}tool_call.done must be boolean")
        if not (4 <= len(hint) <= 120):
            errs.append(f"{prefix}tool_call.status_hint length out of 4..120")
        if done and tc is not None:
            errs.append(f"{prefix}done=True requires tool_call=None")
        if not done and tc is None:
            errs.append(f"{prefix}done=False requires non-null tool_call")
        if tc is not None:
            errs.extend(validate_tool_invocation(tc, schema, f"{prefix}tool_call: "))

    elif task == "think":
        pulse = str(out["pulse"] or "").strip()
        title = str(out["thinking_title"] or "").strip()
        steps = out["steps"]
        why = str(out["why"] or "").strip()
        if not (4 <= len(pulse) <= 72):
            errs.append(f"{prefix}think.pulse length out of 4..72 range")
        if not (3 <= len(title) <= 64):
            errs.append(f"{prefix}think.thinking_title length out of 3..64 range")
        if not isinstance(steps, list) or not (2 <= len(steps) <= 5) or any(not str(x).strip() for x in steps):
            errs.append(f"{prefix}think.steps must have 2..5 non-empty strings")
        if not (8 <= len(why) <= 240):
            errs.append(f"{prefix}think.why length out of 8..240 range")

    elif task == "reply":
        tpl = out["reply_template"]
        summary = str(out["summary"] or "").strip()
        next_choices = out["next_choices"]
        if tpl not in schema["reply_templates"]:
            errs.append(f"{prefix}invalid reply_template '{tpl}'")
        if not (8 <= len(summary) <= 320):
            errs.append(f"{prefix}reply.summary length out of 8..320 range")
        if UNRESOLVED_TPL_RE.search(summary):
            errs.append(f"{prefix}reply.summary contains unresolved template placeholder")
        if not isinstance(next_choices, list) or len(next_choices) > 3:
            errs.append(f"{prefix}reply.next_choices must be <=3 strings")
        if "next_card" in out:
            errs.extend(validate_card(out.get("next_card"), prefix))

        agent_json = inp.get("agent_json")
        if not isinstance(agent_json, dict):
            errs.append(f"{prefix}reply.input.agent_json must be an object")
        else:
            allowed_files = collect_allowed_files(agent_json)
            referenced = extract_referenced_files(summary)
            ungrounded = sorted(ref for ref in referenced if ref not in allowed_files)
            if ungrounded:
                errs.append(f"{prefix}ungrounded file reference(s) in reply.summary: {ungrounded}")

            qa = agent_json.get("qa") or {}
            status = str(agent_json.get("status") or "").lower()
            if (qa.get("checked") and qa.get("passed") is False) or status in ("failed", "blocked"):
                if re.search(r"\b(qa passed|verified ready|delivered cleanly|ready to publish)\b", summary, re.I):
                    errs.append(f"{prefix}reply.summary falsely claims QA pass/delivery despite failed/blocked agent_json")

    return errs


def inspect_jsonl(path: Path, schema: dict) -> tuple[list[dict], list[str]]:
    records: list[dict] = []
    errors: list[str] = []
    if not path.exists():
        return records, [f"File not found: {path}"]
    with path.open("r", encoding="utf-8") as fh:
        for idx, raw in enumerate(fh, start=1):
            line = raw.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError as exc:
                errors.append(f"{path.name} line {idx}: invalid JSON ({exc})")
                continue
            rec_errs = validate_record(rec, schema, idx)
            if rec_errs:
                errors.extend(f"{path.name} {e}" for e in rec_errs[:5])
                if len(errors) > 50:
                    errors.append("... truncated remaining errors ...")
                    break
            else:
                records.append(rec)
    return records, errors


def validate_splits(train_paths: list[Path], heldout_paths: list[Path], schema_path: Path = SCHEMA_PATH) -> dict:
    schema = load_schema(schema_path)
    all_errors: list[str] = []
    train_records: list[dict] = []
    heldout_records: list[dict] = []

    for p in train_paths:
        recs, errs = inspect_jsonl(p, schema)
        train_records.extend(recs)
        all_errors.extend(errs)
    for p in heldout_paths:
        recs, errs = inspect_jsonl(p, schema)
        heldout_records.extend(recs)
        all_errors.extend(errs)

    train_hashes = {normalize_input_key(r) for r in train_records}
    heldout_hashes = {normalize_input_key(r) for r in heldout_records}
    overlap = len(train_hashes & heldout_hashes)
    if overlap > 0:
        all_errors.append(f"Train/held-out leakage detected: {overlap} identical inputs exist in both splits")

    task_counts = Counter(r["task"] for r in train_records)
    action_counts = Counter(r["output"]["action"] for r in train_records if r["task"] == "route")
    workflow_counts = Counter(r["output"]["workflow"] for r in train_records if r["task"] == "route")

    return {
        "ok": len(all_errors) == 0,
        "errors": all_errors,
        "train_count": len(train_records),
        "heldout_count": len(heldout_records),
        "overlap_count": overlap,
        "task_counts": dict(task_counts),
        "action_counts": dict(action_counts),
        "workflow_counts": dict(workflow_counts),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate CoEdit Brain 2.1 JSONL datasets.")
    parser.add_argument("--train", nargs="+", required=True, help="Training JSONL path(s)")
    parser.add_argument("--heldout", nargs="*", default=[], help="Held-out evaluation JSONL path(s)")
    parser.add_argument("--schema", default=str(SCHEMA_PATH), help="Path to schema.json")
    args = parser.parse_args(argv)

    report = validate_splits(
        [Path(p) for p in args.train],
        [Path(p) for p in args.heldout],
        Path(args.schema),
    )
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
