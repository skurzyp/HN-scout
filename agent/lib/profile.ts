// The Profile as matching sees it: the Inferred part with Corrections applied, plus the Stated part
// (PRD section 1). Until the Profile builder lands (stage 3), a checked-in fixture stands in.
import type { Kv } from "./store";

export type Project = {
  name: string;
  summary: string;
  stack: string[];
  dependencies: string[];
  focus: string;
};

export type Stated = { interests: string; skipTopics: string; thingsToLearn: string };

export type Profile = { handle: string; projects: Project[]; stated: Stated };

export const FIXTURE_PROFILE: Profile = {
  handle: "skurzyp",
  projects: [
    {
      name: "a2a-e-commerce",
      summary:
        "Agent-to-agent commerce platform: an AI seller agent and an autonomous buyer agent talking over the A2A protocol, plus an MCP server bridging AI assistants to A2A agents.",
      stack: ["TypeScript", "Bun", "Express", "PostgreSQL", "pgvector", "Docker"],
      dependencies: [
        "@a2a-js/sdk 0.3",
        "langchain 1.2",
        "@langchain/langgraph 1.0",
        "@langchain/openai 1.2",
        "langsmith 0.4",
        "@modelcontextprotocol/sdk 1.x",
        "zod 4",
        "express 4",
      ],
      focus: "scaffolded architecture, class-based executor, LangSmith tracing, stateful sessions",
    },
    {
      name: "llm-fine-tuning-and-rag",
      summary:
        "Fine-tuning Gemma 3 1B for extractive QA on SQuAD (full FT vs LoRA vs layer freezing) and RAG pipelines on a single 8 GB GPU.",
      stack: ["Python", "uv", "PyTorch", "CUDA 12.4", "Hugging Face"],
      dependencies: [
        "transformers 4.57",
        "peft 0.18",
        "bitsandbytes 0.43",
        "datasets 4.4",
        "sentence-transformers 5.1",
        "faiss-cpu 1.13",
        "torch 2.6",
      ],
      focus: "improving the RAG pipeline and its CLI chat; data augmentation with DuoRC",
    },
    {
      name: "ml-stock-prediction",
      summary:
        "LSTM predicting NASDAQ daily direction from technical indicators, trained on Kaggle GPUs.",
      stack: ["Python 3.14", "uv", "PyTorch", "pandas", "scikit-learn"],
      dependencies: ["torch 2.12", "pandas 3.0", "scikit-learn 1.9", "ta 0.11", "yfinance 1.4"],
      focus: "multi-configuration runner to improve accuracy; train/eval pipeline",
    },
    {
      name: "kaggle-christmas-challenge-2025",
      summary:
        "Solver for a Kaggle 2D tree-packing optimisation challenge: greedy, grid, simulated annealing and genetic-algorithm solvers in Go; Python for visualisation.",
      stack: ["Go", "Python 3.13", "Poetry"],
      dependencies: [
        "paulmach/orb",
        "tidwall/rtree",
        "solarlune/resolv",
        "shapely 2.1",
        "numpy 2.3",
      ],
      focus: "collision-detection performance, resuming from a saved submission",
    },
    {
      name: "pyclock-kit",
      summary: "Tiny zero-dependency Python package used to learn PyPI publishing.",
      stack: ["Python", "GitHub Actions"],
      dependencies: [],
      focus: "automated publishing via GitHub Actions with PyPI trusted publishing",
    },
  ],
  stated: { interests: "", skipTopics: "", thingsToLearn: "" },
};

export async function loadProfile(store: Kv): Promise<Profile> {
  const stored = await store.get<Profile>("profile:merged");
  return stored ?? FIXTURE_PROFILE;
}

export function profileText(p: Profile): string {
  const projects = p.projects
    .map(
      (x) =>
        `### ${x.name}\n${x.summary}\n- Stack: ${x.stack.join(", ")}\n- Dependencies: ${x.dependencies.join(", ") || "none"}\n- Current focus: ${x.focus}`,
    )
    .join("\n\n");
  const stated = [
    `Interests: ${p.stated.interests || "(none given)"}`,
    `Skip topics: ${p.stated.skipTopics || "(none)"}`,
    `Things to learn: ${p.stated.thingsToLearn || "(none given)"}`,
  ].join("\n");
  return `## Projects\n\n${projects}\n\n## Stated\n\n${stated}`;
}
