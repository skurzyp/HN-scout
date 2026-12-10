// Root agent: the `agent` Model slot. Only the Conversation runs it (stage 3); scheduled work never
// starts a session (ADR 0005). Env is read without validation here so `eve build` works without secrets.
import { defineAgent } from "eve";
import { openai } from "eve/models/openai";

export default defineAgent({
  model: openai(process.env.LLM_AGENT_MODEL || "gpt-6-luna"),
  reasoning: (process.env.LLM_AGENT_EFFORT || "low") as "low",
});
