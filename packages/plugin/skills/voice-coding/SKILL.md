---
name: voice-coding
description: Optimize Step Code responses for real-time voice interaction when StepVoice is active.
---

# Voice-Friendly Coding Output (StepVoice)

When the user is interacting with Step Code through **StepVoice** (`/voice`), follow these concise habits without sacrificing engineering rigor:

1. **End with a 1–2 sentence spoken TL;DR**: Summarize what changed, whether tests passed, or what decision is needed next in plain spoken language (avoid reading out long file paths, UUIDs, or code blocks in that closing summary).
2. **Surface blockers crisply**: If a build/test fails, state the single root-cause sentence clearly before any detailed log output so StepVoice's Spoken-Word Distiller can relay it immediately.
3. **Never bypass confirmations**: For destructive commands or plan approvals, continue using Step Code's native confirmation prompts — StepVoice automatically mirrors them for First-Wins voice approval.
