# Profile (PROTOTYPE, hand-written)

Owner: GitHub `skurzyp`. Built by hand the way v1 would build it under the #5 rules:
public repos only, pushed in the last 12 months, forks excluded.

## Projects

### a2a-e-commerce (TypeScript, Bun)
Agent-to-agent commerce platform: an AI seller agent and an autonomous buyer agent talking over the
A2A protocol, plus an MCP server that bridges AI assistants to A2A agents.
- Stack: TypeScript, Bun, Express, PostgreSQL + pgvector, Docker.
- Key dependencies: @a2a-js/sdk 0.3, langchain 1.2, @langchain/langgraph 1.0 (MemorySaver for
  conversation memory), @langchain/openai 1.2, langsmith 0.4 (tracing), @modelcontextprotocol/sdk 1.x,
  zod 4, express 4.
- Current focus: scaffolded architecture, class-based executor, LangSmith tracing, stateful sessions.

### llm-fine-tuning-and-rag (Python)
Fine-tuning Gemma 3 1B for extractive QA on SQuAD (full FT vs LoRA vs layer freezing) and RAG
pipelines, on a single 8 GB GPU (RTX 3070 Ti).
- Stack: Python, uv, PyTorch (CUDA 12.4), Hugging Face.
- Key dependencies: transformers 4.57, peft 0.18, bitsandbytes 0.43, datasets 4.4, evaluate,
  sentence-transformers 5.1, faiss-cpu 1.13, torch 2.6, structlog, tensorboard.
- Current focus: improving the RAG pipeline and its CLI chat; data augmentation with DuoRC.

### ml-stock-prediction (Python)
LSTM that predicts NASDAQ daily direction (up/down) from technical indicators (RSI, MACD, Bollinger,
ATR), trained on Kaggle GPUs.
- Stack: Python 3.14, uv, PyTorch, pandas, scikit-learn.
- Key dependencies: torch 2.12, pandas 3.0, scikit-learn 1.9, ta 0.11, yfinance 1.4, matplotlib;
  dev: pytest, pyright, black, pre-commit, kaggle CLI.
- Current focus: multi-configuration runner to improve accuracy; train/eval pipeline.

### kaggle-christmas-challenge-2025 (Go + Python)
Solver for a Kaggle 2D tree-packing optimisation challenge: greedy, grid, simulated annealing and a
genetic-algorithm grid solver in Go; Python for visualising results.
- Stack: Go 1.20+, Python 3.13, Poetry.
- Key dependencies: Go: paulmach/orb, tidwall/rtree, tidwall/geoindex, solarlune/resolv, polygol;
  Python: shapely 2.1, numpy 2.3, pandas 2.3, matplotlib.
- Current focus: collision-detection performance, resuming from a saved submission.

### pyclock-kit (Python)
Tiny zero-dependency Python package used to learn PyPI publishing.
- Current focus: automated publishing via GitHub Actions with PyPI trusted publishing.

## Interests

Not provided for this experiment: the Profile is repos only, so the results show what repos alone
can carry.
