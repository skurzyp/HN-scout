// Root agent: the `agent` Model slot. Only the Conversation runs it; scheduled work never starts a
// session (ADR 0005). Its tools are read-state, propose-change and propose-issue only: eve's default tools (bash,
// files) are off, so a chat can read state and propose, never write. Env is read without validation
// here so `eve build` works without secrets.
import { defineAgent } from "eve";
import { openai } from "eve/models/openai";

export default defineAgent({
  model: openai(process.env.LLM_AGENT_MODEL || "gpt-6-luna"),
  reasoning: (process.env.LLM_AGENT_EFFORT || "low") as "low",
  defaultTools: false,
});
