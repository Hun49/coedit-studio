#!/usr/bin/env python3
"""Rebuild training/brain2/train_brain2_colab.ipynb as a self-contained Google Colab notebook.

Bundles schema.json, generate_dataset.py, validate_dataset.py, train_brain2.py, compress_matrix.sh,
calibration_corpus.txt, and eval_brain2.mjs inside base64 bootstrap cells so Colab T4/L4 runs cleanly
even before local commits are pushed to GitHub.
"""

from __future__ import annotations

import base64
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
FILES_TO_BUNDLE = [
    "schema.json",
    "generate_dataset.py",
    "validate_dataset.py",
    "train_brain2.py",
    "compress_matrix.sh",
    "calibration_corpus.txt",
    "eval_brain2.mjs",
]


def build_notebook(out_path: Path = HERE / "train_brain2_colab.ipynb") -> Path:
    bundle = {}
    for rel in FILES_TO_BUNDLE:
        data = (HERE / rel).read_bytes()
        bundle[rel] = base64.b64encode(data).decode("ascii")

    bootstrap_lines = [
        "# Unpack CoEdit Brain 2.0 scripts directly (works even without git clone)\n",
        "import base64, pathlib\n",
        "root = pathlib.Path('training/brain2')\n",
        "root.mkdir(parents=True, exist_ok=True)\n",
        f"BUNDLE = {json.dumps(bundle)}\n",
        "for name, b64 in BUNDLE.items():\n",
        "    p = root / name\n",
        "    p.write_bytes(base64.b64decode(b64))\n",
        "    if name.endswith('.sh') or name.endswith('.py') or name.endswith('.mjs'):\n",
        "        p.chmod(0o755)\n",
        "print('Unpacked Brain 2.0 files:', sorted(BUNDLE.keys()))\n",
    ]

    nb = {
        "cells": [
            {
                "cell_type": "markdown",
                "metadata": {},
                "source": [
                    "# CoEdit Brain 2.1 — Resumable 200K Colab T4 Pipeline (`Qwen2.5-0.5B` vs `Qwen3-0.6B` vs `Gemma-3-270M-QAT`)\n",
                    "\n",
                    "Self-contained notebook with frequent Google Drive checkpointing (`save_strategy='steps'`, `save_steps=250`). Select **Runtime -> Change runtime type -> T4 GPU** and click **Runtime -> Run all**:\n",
                    "1. Mounts Google Drive (`/content/drive/MyDrive/coedit_brain2_checkpoints`) so checkpoints survive disconnections\n",
                    "2. Unpacks Brain 2.1 schema (`2.1.0`), 200K dataset synthesizer, validator, trainer, compression sweep, and evaluator\n",
                    "3. Generates up to `200,000` validated rows + `480` held-out test rows (`0` overlap)\n",
                    "4. Fine-tunes candidates with `--packing`, `--no-grad-checkpoint`, `--save-steps 250`, `--resume-from-checkpoint auto`\n",
                    "5. Exports F16 GGUF, builds `llama-quantize`/`llama-imatrix`, compresses to `Q4_K_M`/`IQ4_XS`/`Q3_K_M`, scores via `eval_brain2.mjs`, and downloads results.",
                ],
            },
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": [
                    "from google.colab import drive\n",
                    "drive.mount('/content/drive')\n",
                    "import pathlib\n",
                    "CKPT_ROOT = pathlib.Path('/content/drive/MyDrive/coedit_brain2_checkpoints')\n",
                    "CKPT_ROOT.mkdir(parents=True, exist_ok=True)\n",
                    "print('Checkpoint root:', CKPT_ROOT)",
                ],
            },
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": bootstrap_lines,
            },
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": [
                    "!nvidia-smi\n",
                    "!pip install -q -U trl gguf sentencepiece protobuf\n",
                    "!apt-get -qq update && apt-get -qq install -y cmake build-essential curl zip >/dev/null",
                ],
            },
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": [
                    "TRAIN_COUNT = 200000\n",
                    "HELDOUT_COUNT = 480\n",
                    "MAX_ROWS_PER_CHUNK = 50000  # Adjust START_ROW=0, 50000, 100000, 150000 across sessions\n",
                    "START_ROW = 0\n",
                    "TRAIN_JSONL = 'training/brain2/datasets/train_200k.jsonl'\n",
                    "HELDOUT_JSONL = 'training/brain2/datasets/heldout_480.jsonl'\n",
                    "!python3 training/brain2/generate_dataset.py --train-out {TRAIN_JSONL} --heldout-out {HELDOUT_JSONL} --train-count {TRAIN_COUNT} --heldout-count {HELDOUT_COUNT}\n",
                    "!python3 training/brain2/validate_dataset.py --train {TRAIN_JSONL} --heldout {HELDOUT_JSONL}",
                ],
            },
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": [
                    "# Candidate A: Qwen2.5-0.5B-Instruct (FP16 LoRA + packing + fused AdamW + Drive checkpoints every 250 steps)\n",
                    "!python3 training/brain2/train_brain2.py \\\n",
                    "  --candidate qwen2_5_0_5b \\\n",
                    "  --train {TRAIN_JSONL} \\\n",
                    "  --output-dir /content/drive/MyDrive/coedit_brain2_checkpoints/qwen2_5_0_5b \\\n",
                    "  --no-unsloth --packing --no-grad-checkpoint \\\n",
                    "  --max-seq-len 1024 --batch-size 8 --grad-accum 2 --epochs 1 \\\n",
                    "  --start-row {START_ROW} --max-rows {MAX_ROWS_PER_CHUNK} \\\n",
                    "  --save-steps 250 --save-total-limit 3 --resume-from-checkpoint auto \\\n",
                    "  --export-f16-gguf",
                ],
            },
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": [
                    "# Candidate B: Qwen3-0.6B (enable_thinking=False)\n",
                    "!python3 training/brain2/train_brain2.py \\\n",
                    "  --candidate qwen3_0_6b \\\n",
                    "  --train {TRAIN_JSONL} \\\n",
                    "  --output-dir /content/drive/MyDrive/coedit_brain2_checkpoints/qwen3_0_6b \\\n",
                    "  --no-unsloth --packing --no-grad-checkpoint \\\n",
                    "  --max-seq-len 1024 --batch-size 4 --grad-accum 4 --epochs 1 \\\n",
                    "  --start-row {START_ROW} --max-rows 20000 \\\n",
                    "  --save-steps 250 --save-total-limit 3 --resume-from-checkpoint auto \\\n",
                    "  --export-f16-gguf",
                ],
            },
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": [
                    "# Candidate C: Google Gemma-3-270M-IT-QAT\n",
                    "!python3 training/brain2/train_brain2.py \\\n",
                    "  --candidate gemma3_270m_qat \\\n",
                    "  --train {TRAIN_JSONL} \\\n",
                    "  --output-dir /content/drive/MyDrive/coedit_brain2_checkpoints/gemma3_270m \\\n",
                    "  --no-unsloth --packing --no-grad-checkpoint \\\n",
                    "  --max-seq-len 1024 --batch-size 8 --grad-accum 2 --epochs 1 \\\n",
                    "  --start-row {START_ROW} --max-rows 20000 \\\n",
                    "  --save-steps 250 --save-total-limit 3 --resume-from-checkpoint auto \\\n",
                    "  --export-f16-gguf",
                ],
            },
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": [
                    "# Build llama.cpp CLI tools and quantize F16 GGUF checkpoints\n",
                    "!npm -v >/dev/null 2>&1 || (curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && apt-get install -y -qq nodejs)\n",
                    "import glob, os, pathlib, shutil\n",
                    "if not shutil.which('llama-quantize'):\n",
                    "    if not pathlib.Path('llama.cpp').exists():\n",
                    "        !git clone --depth 1 https://github.com/ggml-org/llama.cpp.git\n",
                    "    if not pathlib.Path('llama.cpp/build/bin/llama-quantize').exists():\n",
                    "        !cmake -S llama.cpp -B llama.cpp/build -DGGML_CUDA=OFF -DLLAMA_CURL=OFF && cmake --build llama.cpp/build -j2 --target llama-quantize llama-imatrix llama-server\n",
                    "    os.environ['PATH'] = str(pathlib.Path('llama.cpp/build/bin').resolve()) + ':' + str(pathlib.Path('llama.cpp').resolve()) + ':' + os.environ['PATH']\n",
                    "for f16 in sorted(glob.glob('/content/drive/MyDrive/coedit_brain2_checkpoints/*/gguf_f16/*.gguf')):\n",
                    "    tag = pathlib.Path(f16).parts[-3]\n",
                    "    !bash training/brain2/compress_matrix.sh {f16} training/brain2/artifacts/quants_{tag}\n",
                    "!ls -lh training/brain2/artifacts/quants_*/*.gguf",
                ],
            },
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": [
                    "# Evaluate every compressed GGUF against heldout_480.jsonl and package outputs\n",
                    "!node training/brain2/eval_brain2.mjs --heldout {HELDOUT_JSONL} --models training/brain2/artifacts/quants_*/*.gguf --out-dir training/brain2/artifacts/eval || true\n",
                    "!cat training/brain2/artifacts/eval/summary.json || true\n",
                    "!zip -j -r training/brain2/artifacts/brain2_colab_outputs.zip training/brain2/artifacts/eval/* training/brain2/artifacts/quants_*/*q4_k_m*.gguf training/brain2/artifacts/quants_*/*iq4_xs*.gguf 2>/dev/null || true\n",
                    "from google.colab import files\n",
                    "import pathlib\n",
                    "z = pathlib.Path('training/brain2/artifacts/brain2_colab_outputs.zip')\n",
                    "if z.exists():\n",
                    "    files.download(str(z))",
                ],
            },
        ],
        "metadata": {
            "accelerator": "GPU",
            "colab": {"gpuType": "T4", "provenance": []},
            "kernelspec": {"display_name": "Python 3", "name": "python3"},
            "language_info": {"name": "python"},
        },
        "nbformat": 4,
        "nbformat_minor": 5,
    }
    out_path.write_text(json.dumps(nb, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return out_path


if __name__ == "__main__":
    p = build_notebook()
    print(json.dumps({"ok": True, "notebook": str(p), "bytes": p.stat().st_size}))
