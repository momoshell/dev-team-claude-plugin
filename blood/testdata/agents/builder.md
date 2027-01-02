---
name: builder
description: Implements the accepted plan, tests included.
role: builder
writes: repo
agent: pi
model: openai/gpt-6.1-terra
effort: high
advisor: {"agent":"pi","model":"openai/gpt-6.2-sol","effort":"medium"}
extensions: [fff, readgate]
skills: [code-less, prose-plain]
tiers: {"mechanical":{"advisor":null,"extensions":["fff","readgate"]},"judge":{"effort":"xhigh"}}
---
A fixed seat definition for the tests that compare with recordings.
