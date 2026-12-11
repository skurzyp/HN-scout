// Root agent: the `agent` Model slot. Only the Conversation runs it; scheduled work never starts a
// session (ADR 0005). Its tools are read-state, propose-change and propose-issue only: eve's default tools (bash,
// files) are off, so a chat can read state and propose, never write. The slot is read without the
// rest of the Setup config, and its problems are left to readConfig(), so `eve build` works without
// secrets. The Cost cap for this slot lives in hooks/cost-cap.ts.
import { type AgentReasoningDefinition, defineAgent } from "eve";
import { readSlot } from "./lib/config";
import { modelFor, providerFor } from "./lib/llm";

const cfg = readSlot(process.env, "agent");

// eve's own effort field takes a fixed set; any other value still reaches the model through the
// strategy's provider options, which send the effort as is.
const EVE_EFFORTS: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh"];

export default defineAgent({
  model: modelFor(cfg),
  ...(EVE_EFFORTS.includes(cfg.effort)
    ? { reasoning: cfg.effort as AgentReasoningDefinition }
    : {}),
  ...(cfg.contextWindow ? { modelContextWindowTokens: cfg.contextWindow } : {}),
  modelOptions: { providerOptions: providerFor(cfg).providerOptions(cfg) },
  defaultTools: false,
});
