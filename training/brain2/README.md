# CoEdit Brain 2.0 Training, Early-Compression & Evaluation Pipeline

Stage 1 harness for fine-tuning and compressing CoEdit's primary embedded Brain (`google/gemma-3-270m-it` QAT vs `Qwen/Qwen3-0.6B`) using **Google Colab GPU** + local **llama.cpp (`llama-imatrix`, `llama-quantize`, `llama-server`)**.

## 1. JSONL Dataset Format

Provide two splits (never mix held-out examples into training):
- **Train split** (`train.jsonl`, starting with a `5k–10k` pilot then scaling to `100k+` + mined failures)
- **Held-out split** (`heldout.jsonl`, including ~100 handwritten messy typos, half-sentences, mixed-language requests, vague asks, and error JSON grounding checks)

Each line is one of three `<task>`:
- `route` — classifies everyday user requests + short `state_card` memory into closed `action` (`ask_user`, `run_preset_recipe`, `dispatch_agent`, `steer_agent`, `control_app`, `handoff_raw`), `workflow`, implicit `skills` (`<=3`), `tools` (`<=4`), interactive choices/clarifying question, or a concise technical `agent_brief`.
- `think` — turns active tool states into a calm cycling `pulse` (when `Show thinking` is OFF) plus `thinking_title`, `steps[]`, and `why` (when `Show thinking` is ON).
- `reply` — converts grounded `agent_json` (`status`, `preview_files`, `output_files`, `qa`, `error`) into fixed reply templates or calm plain-English summaries + clickable next steps.

Validate splits locally before uploading to Colab:
```bash
python3 training/brain2/validate_dataset.py \
  --train training/brain2/examples/pilot_sample.jsonl \
  --heldout training/brain2/examples/heldout_sample.jsonl
```

## 2. Fine-Tuning in Google Colab (`T4` / `L4`)

Open [train_brain2_colab.ipynb](file:///Users/hunwork/Documents/Work/CoEdit%20/training/brain2/train_brain2_colab.ipynb) (or invoke `train_brain2.py` in a Colab shell) to run:
1. `unsloth/gemma-3-270m-it-qat` (QAT-ready 270M candidate)
2. `Qwen/Qwen3-0.6B` (`enable_thinking=False` enforced cleanly on chat template formatting)

Download the exported `F16` GGUF files from Colab into `training/brain2/artifacts/`.

## 3. Early Compression Sweep & Local M1 Evaluation

On every training round, compress early into multiple bit depths with CoEdit domain importance matrix (`imatrix`) and score every compressed `.gguf` on your Mac:
```bash
bash training/brain2/compress_matrix.sh training/brain2/artifacts/brain2-f16.gguf training/brain2/artifacts/quants
node training/brain2/eval_brain2.mjs \
  --heldout training/brain2/examples/heldout_sample.jsonl \
  --models training/brain2/artifacts/quants/*.gguf
```

Every run writes metrics (`MB`, `RSS MB`, median `ms/turn`, closed-action accuracy, implicit skill recall, `100%` path/QA grounding) plus a categorized `failures.jsonl` file so the next synthetic/handwritten round targets real failure modes directly.
