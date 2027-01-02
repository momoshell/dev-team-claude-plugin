---
name: planner
description: Reads the task and writes the plan the builder implements.
role: planner
writes: task-dir
agent: claude
model: anthropic/claude-opus-5-5
effort: high
advisor: null
extensions: [subagent]
memory: true
tiers: {"mechanical":{"effort":"medium"},"judge":{"effort":"xhigh"}}
---
A fixed seat definition for the tests that compare with recordings.
