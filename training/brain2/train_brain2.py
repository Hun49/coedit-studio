#!/usr/bin/env python3
"""
Fine-tune CoEdit Brain 2.0 candidates (google/gemma-3-270m-it-qat vs Qwen/Qwen3-0.6B)
on Google Colab or any CUDA/CPU PyTorch environment, and export merged weights + F16 GGUF.

Enforces:
- Unified system prompt + playbook derived directly from training/brain2/schema.json
- enable_thinking=False for Qwen3 so short JSON turns never waste tokens on <think>
- Completion-only label masking (trains only on target JSON completions, not prompt boilerplate)
- Pilot (5k-10k) and full (100k+) runs with optional failure oversampling
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
DEFAULT_SCHEMA = HERE / "schema.json"


def build_system_prompt(schema: dict[str, Any], task: str) -> str:
    if task == "think":
        return "You are CoEdit Brain 2.1. Return JSON {pulse, thinking_title, steps, why}. Use calm plain English. Never invent tools not listed."
    if task == "reply":
        return "You are CoEdit Brain 2.1. Read agent_json strictly. Write 1-3 calm plain-English sentences + next_choices/next_card. NEVER invent filenames or claim QA passed if qa.passed is false."
    if task == "plan":
        return "You are CoEdit Brain 2.1. Return valid JSON {reasoning, title, hook, summary, script, steps, route, recipe, tool_calls}. Plan concrete tool_calls inside projects/<slug>/ using valid CoEdit MCP tool args, preview quality before final, and Vision QA."
    if task == "tool_call":
        return "You are CoEdit Brain 2.1. Return valid JSON {reasoning, tool_call, done, status_hint}. Pick the next safe MCP tool with valid args inside projects/<slug>/. Never run desktop/app tools if consent is false; always run Vision QA before done=true."
    actions = ", ".join(schema["closed_actions"])
    workflows = ", ".join(schema["workflows"])
    playbook_lines = [
        f"- {wf}: skills={','.join(cfg.get('default_skills', []))} | tools={','.join(cfg.get('default_tools', []))}"
        for wf, cfg in schema.get("playbook", {}).items()
    ]
    return "\n".join(
        [
            "You are CoEdit Brain 2.1. Return strictly valid JSON and nothing else.",
            "Task=route. Choose one closed action, infer implicit skills & tools from playbook, ask one clarify_question + choices + interactive card if ambiguous (agent_brief=''), otherwise fill template_id/preset_id if matching and write a concise agent_brief.",
            f"Closed actions: {actions}",
            f"Workflows: {workflows}",
            "Playbook:",
            *playbook_lines,
        ]
    )


def format_chat_messages(record: dict[str, Any], schema: dict[str, Any], include_target: bool = True) -> list[dict[str, str]]:
    task = str(record["task"])
    user_payload = json.dumps({"task": task, "input": record["input"]}, ensure_ascii=False, separators=(",", ":"))
    messages = [
        {"role": "system", "content": build_system_prompt(schema, task)},
        {"role": "user", "content": f"<task:{task}>\n{user_payload}"},
    ]
    if include_target:
        target_payload = json.dumps(record["output"], ensure_ascii=False, separators=(",", ":"))
        messages.append({"role": "assistant", "content": target_payload})
    return messages


def load_jsonl_records(paths: list[Path], max_rows: int = 0, start_row: int = 0) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    idx = 0
    for path in paths:
        with path.open("r", encoding="utf-8") as fh:
            for line in fh:
                raw = line.strip()
                if not raw:
                    continue
                if idx < start_row:
                    idx += 1
                    continue
                rows.append(json.loads(raw))
                idx += 1
                if max_rows > 0 and len(rows) >= max_rows:
                    return rows
    return rows


def render_sft_example(record: dict[str, Any], schema: dict[str, Any], tokenizer: Any, candidate_cfg: dict[str, Any]) -> dict[str, str]:
    prompt_msgs = format_chat_messages(record, schema, include_target=False)
    kwargs: dict[str, Any] = {"tokenize": False, "add_generation_prompt": True}
    if candidate_cfg.get("enable_thinking") is False:
        kwargs["enable_thinking"] = False
    try:
        prompt_text = tokenizer.apply_chat_template(prompt_msgs, **kwargs)
    except TypeError:
        kwargs.pop("enable_thinking", None)
        prompt_text = tokenizer.apply_chat_template(prompt_msgs, **kwargs)
    eos = tokenizer.eos_token or ""
    completion_text = json.dumps(record["output"], ensure_ascii=False, separators=(",", ":")) + eos
    return {"prompt": prompt_text, "completion": completion_text}


def run_training(args: argparse.Namespace) -> None:
    import inspect
    import torch
    from datasets import Dataset
    from peft import LoraConfig, get_peft_model
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from trl import SFTConfig, SFTTrainer

    schema = json.loads(Path(args.schema).read_text(encoding="utf-8"))
    cand_map = {c["id"]: c for c in schema["models"]["candidates"]}
    if args.candidate not in cand_map:
        raise ValueError(f"Unknown candidate '{args.candidate}'. Expected one of {list(cand_map)}")
    cand = cand_map[args.candidate]
    model_name = args.model_override or cand["hf_repo"]

    train_rows = load_jsonl_records([Path(p) for p in args.train], max_rows=args.max_rows, start_row=args.start_row)
    if args.failure_boost and Path(args.failure_boost).exists():
        boost_rows = load_jsonl_records([Path(args.failure_boost)])
        for _ in range(max(1, args.failure_repeat)):
            train_rows.extend(boost_rows)

    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    use_unsloth = False
    if not args.no_unsloth:
        try:
            from unsloth import FastLanguageModel

            model, tokenizer = FastLanguageModel.from_pretrained(
                model_name=model_name,
                max_seq_length=args.max_seq_len,
                dtype=None,
                load_in_4bit=args.load_4bit,
            )
            if args.mode == "lora":
                model = FastLanguageModel.get_peft_model(
                    model,
                    r=args.lora_rank,
                    target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
                    lora_alpha=args.lora_alpha,
                    lora_dropout=0,
                    bias="none",
                    use_gradient_checkpointing="unsloth",
                )
            use_unsloth = True
        except ImportError:
            use_unsloth = False

    if not use_unsloth:
        tokenizer = AutoTokenizer.from_pretrained(model_name, trust_remote_code=False)
        cc_major = torch.cuda.get_device_capability(0)[0] if torch.cuda.is_available() else 0
        has_native_bf16 = torch.cuda.is_available() and cc_major >= 8 and torch.cuda.is_bf16_supported()
        if args.precision == "fp32" or not torch.cuda.is_available():
            dtype = torch.float32
        elif args.precision == "bf16":
            dtype = torch.bfloat16
        elif args.precision == "fp16":
            dtype = torch.float16
        elif has_native_bf16:
            dtype = torch.bfloat16
        elif "gemma" in model_name.lower():
            # Gemma 2/3 can overflow float16 activations on pre-Ampere GPUs (e.g. T4); use float32 safely.
            dtype = torch.float32
        else:
            dtype = torch.float16
        load_kwargs: dict[str, Any] = {"trust_remote_code": False}
        if args.attn_impl:
            load_kwargs["attn_implementation"] = args.attn_impl
        if "dtype" in inspect.signature(AutoModelForCausalLM.from_pretrained).parameters:
            load_kwargs["dtype"] = dtype
        else:
            load_kwargs["torch_dtype"] = dtype
        model = AutoModelForCausalLM.from_pretrained(model_name, **load_kwargs)
        if args.mode == "lora":
            peft_cfg = LoraConfig(
                r=args.lora_rank,
                lora_alpha=args.lora_alpha,
                lora_dropout=0.0,
                bias="none",
                task_type="CAUSAL_LM",
                target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
            )
            model = get_peft_model(model, peft_cfg)

    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token

    rendered = [render_sft_example(rec, schema, tokenizer, cand) for rec in train_rows]
    ds = Dataset.from_list(rendered)

    sft_params = inspect.signature(SFTConfig.__init__).parameters
    steps_per_epoch = max(1, len(ds) // max(1, args.batch_size * args.grad_accum))
    warmup_steps = max(5, int(steps_per_epoch * args.epochs * 0.03))
    use_bf16 = torch.cuda.is_available() and (
        args.precision == "bf16" or (args.precision == "auto" and torch.cuda.get_device_capability(0)[0] >= 8 and torch.cuda.is_bf16_supported())
    )
    use_fp16 = torch.cuda.is_available() and not use_bf16 and (
        args.precision == "fp16" or (args.precision == "auto" and "gemma" not in model_name.lower())
    )

    sft_kwargs: dict[str, Any] = {
        "output_dir": str(out_dir / "checkpoints"),
        "per_device_train_batch_size": args.batch_size,
        "gradient_accumulation_steps": args.grad_accum,
        "learning_rate": args.lr,
        "num_train_epochs": args.epochs,
        "lr_scheduler_type": "cosine",
        "logging_steps": 50,
        "save_strategy": "steps" if args.save_steps > 0 else "no",
        "bf16": use_bf16,
        "fp16": use_fp16,
        "report_to": "none",
    }
    if args.save_steps > 0:
        sft_kwargs["save_steps"] = args.save_steps
        sft_kwargs["save_total_limit"] = max(1, int(args.save_total_limit))
    if "warmup_steps" in sft_params:
        sft_kwargs["warmup_steps"] = warmup_steps
    elif "warmup_ratio" in sft_params:
        sft_kwargs["warmup_ratio"] = 0.03
    if "max_length" in sft_params:
        sft_kwargs["max_length"] = args.max_seq_len
    elif "max_seq_length" in sft_params:
        sft_kwargs["max_seq_length"] = args.max_seq_len
    if "completion_only_loss" in sft_params:
        sft_kwargs["completion_only_loss"] = True
    if "packing" in sft_params:
        sft_kwargs["packing"] = bool(args.packing)
    if args.no_grad_checkpoint and "gradient_checkpointing" in sft_params:
        sft_kwargs["gradient_checkpointing"] = False
    if "optim" in sft_params:
        opt_val = "adamw_torch_fused" if (args.optim == "auto" and torch.cuda.is_available()) else ("adamw_torch" if args.optim == "auto" else args.optim)
        if opt_val:
            sft_kwargs["optim"] = opt_val
    if "group_by_length" in sft_params:
        sft_kwargs["group_by_length"] = True
    sft_args = SFTConfig(**sft_kwargs)

    trainer = SFTTrainer(
        model=model,
        processing_class=tokenizer,
        train_dataset=ds,
        args=sft_args,
    )
    resume_arg: bool | str | None = None
    if args.resume_from_checkpoint == "auto":
        ckpt_root = out_dir / "checkpoints"
        ckpts = sorted(ckpt_root.glob("checkpoint-*"), key=lambda x: int(x.name.split("-")[-1]) if x.name.split("-")[-1].isdigit() else 0) if ckpt_root.exists() else []
        if ckpts:
            resume_arg = str(ckpts[-1])
    elif args.resume_from_checkpoint:
        resume_arg = args.resume_from_checkpoint
    trainer.train(resume_from_checkpoint=resume_arg)

    merged_dir = out_dir / "merged_hf"
    if use_unsloth:
        model.save_pretrained_merged(str(merged_dir), tokenizer, save_method="merged_16bit")
        if args.export_f16_gguf:
            model.save_pretrained_gguf(str(out_dir / "gguf_f16"), tokenizer, quantization_method="f16")
    else:
        if args.mode == "lora":
            merged = model.merge_and_unload()
        else:
            merged = model
        merged = merged.to(dtype=torch.float16) if args.export_f16_gguf else merged
        merged.save_pretrained(str(merged_dir), safe_serialization=True)
        tokenizer.save_pretrained(str(merged_dir))
        if args.export_f16_gguf and args.llama_cpp_dir and (Path(args.llama_cpp_dir) / "convert_hf_to_gguf.py").exists():
            import shutil
            import subprocess
            gguf_dir = out_dir / "gguf_f16"
            gguf_dir.mkdir(parents=True, exist_ok=True)
            out_gguf = gguf_dir / f"{args.candidate}-f16.gguf"
            convert_src = merged_dir
            cfg_path = merged_dir / "config.json"
            if cfg_path.exists():
                vsize = json.loads(cfg_path.read_text(encoding="utf-8")).get("vocab_size")
                if isinstance(vsize, int) and len(tokenizer) > vsize:
                    # Prune dangling multimodal tokens (e.g. Gemma-3 <image_soft_token> id == vocab_size) for text GGUF export.
                    stg_dir = out_dir / "gguf_staging_hf"
                    if stg_dir.exists():
                        shutil.rmtree(stg_dir)
                    stg_dir.mkdir(parents=True, exist_ok=True)
                    for item in merged_dir.iterdir():
                        dst = stg_dir / item.name
                        if item.name == "tokenizer.json":
                            tj = json.loads(item.read_text(encoding="utf-8"))
                            tj["added_tokens"] = [t for t in tj.get("added_tokens", []) if int(t.get("id", 0)) < vsize]
                            if isinstance(tj.get("model"), dict) and isinstance(tj["model"].get("vocab"), dict):
                                tj["model"]["vocab"] = {k: v for k, v in tj["model"]["vocab"].items() if int(v) < vsize}
                            dst.write_text(json.dumps(tj, ensure_ascii=False), encoding="utf-8")
                        elif item.name == "tokenizer_config.json":
                            tc = json.loads(item.read_text(encoding="utf-8"))
                            if isinstance(tc.get("added_tokens_decoder"), dict):
                                tc["added_tokens_decoder"] = {
                                    k: v for k, v in tc["added_tokens_decoder"].items() if int(k) < vsize
                                }
                            tc.pop("image_token", None)
                            if isinstance(tc.get("model_specific_special_tokens"), dict):
                                tc["model_specific_special_tokens"].pop("image_token", None)
                            dst.write_text(json.dumps(tc, ensure_ascii=False), encoding="utf-8")
                        else:
                            shutil.copy2(item, dst)
                    convert_src = stg_dir
            subprocess.run(
                [
                    "python3",
                    str(Path(args.llama_cpp_dir) / "convert_hf_to_gguf.py"),
                    str(convert_src),
                    "--outfile",
                    str(out_gguf),
                    "--outtype",
                    "f16",
                ],
                check=True,
            )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Fine-tune CoEdit Brain 2.1 base models.")
    p.add_argument("--candidate", choices=["gemma3_270m_qat", "qwen2_5_0_5b", "qwen3_0_6b"], required=True)
    p.add_argument("--train", nargs="+", required=True, help="Validated training JSONL file(s)")
    p.add_argument("--output-dir", required=True, help="Output directory for checkpoints, HF model, and GGUF")
    p.add_argument("--schema", default=str(DEFAULT_SCHEMA))
    p.add_argument("--model-override", default="", help="Optional HF repo/local model override")
    p.add_argument("--mode", choices=["lora", "full"], default="lora")
    p.add_argument("--precision", choices=["auto", "fp32", "fp16", "bf16"], default="auto")
    p.add_argument("--load-4bit", action="store_true", help="Load base model in 4-bit (LoRA only; avoid for QAT FP16 merge)")
    p.add_argument("--no-unsloth", action="store_true", help="Force standard transformers + PEFT path")
    p.add_argument("--llama-cpp-dir", default="/content/llama.cpp", help="Path to llama.cpp checkout for convert_hf_to_gguf.py")
    p.add_argument("--failure-boost", default="", help="Optional train-derived failure JSONL for targeted oversampling")
    p.add_argument("--failure-repeat", type=int, default=3)
    p.add_argument("--start-row", type=int, default=0, help="Start offset inside training JSONL for chunked multi-session runs")
    p.add_argument("--max-rows", type=int, default=0, help="Cap rows per run (0 = all)")
    p.add_argument("--max-seq-len", type=int, default=1280)
    p.add_argument("--packing", action="store_true", help="Enable TRL sequence packing when supported")
    p.add_argument("--no-grad-checkpoint", action="store_true", help="Disable activation/gradient checkpointing for faster T4 throughput when VRAM allows")
    p.add_argument("--optim", default="auto", help="Optimizer name or 'auto' (uses adamw_torch_fused on CUDA)")
    p.add_argument("--attn-impl", default="sdpa", help="Attention implementation (e.g. sdpa or eager)")
    p.add_argument("--save-steps", type=int, default=250, help="Save LoRA checkpoints every N steps for Colab resume")
    p.add_argument("--save-total-limit", type=int, default=3)
    p.add_argument("--resume-from-checkpoint", default="auto", help="Path or 'auto' to resume latest checkpoint in output-dir")
    p.add_argument("--lora-rank", type=int, default=16)
    p.add_argument("--lora-alpha", type=int, default=32)
    p.add_argument("--batch-size", type=int, default=16)
    p.add_argument("--grad-accum", type=int, default=1)
    p.add_argument("--epochs", type=float, default=1.0)
    p.add_argument("--lr", type=float, default=2.5e-4)
    p.add_argument("--export-f16-gguf", action="store_true", help="Export merged F16 GGUF via Unsloth or llama.cpp convert_hf_to_gguf")
    return p.parse_args(argv)


if __name__ == "__main__":
    run_training(parse_args())
