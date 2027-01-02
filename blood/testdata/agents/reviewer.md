---
name: reviewer
description: Reviews the built diff against the brief and plan.
role: reviewer
writes: task-dir
agent: pi
model: openai/gpt-6.2-sol
effort: high
advisor: null
extensions: [subagent]
skills: [code-less]
---
A fixed seat definition for the tests that compare with recordings.
