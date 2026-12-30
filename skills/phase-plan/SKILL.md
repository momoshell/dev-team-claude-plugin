---
name: phase-plan
description: Use when planning a phase, milestone or epic into lanes.
---

# Phase plan

1. **Start with the source design and the current base.** Check what already
   exists before listing work. Separate what the source asks for from what a
   design note adds.
2. **Close decisions before filing.** Get the operator's answer to every open
   question in the source design before filing the board.
3. **Make each task a complete feature.** A caller or operator must be able to
   use it end to end. Include every layer it needs. Never split by layer. Put
   shared groundwork in the first feature that needs it.
4. **Split only at a real boundary.** Split along sub-behaviours a user can see,
   where a decision gates part of the work, or where a blocker from another
   feature lands partway through the work. Read `verificationBoundary` in the
   external project record at `~/.crew/projects/github.com/<owner>/<repo>/project.json`.
   Use that setting when verification needs infrastructure outside the gate,
   such as a multi-service stack, real failover, a second environment or spend:
   - Unset or `policy: "ask"`: file that part as a separate end-to-end feature
     with its own gate line.
   - `policy: "drill"`: plan offline proof and assign the unproved live steps
     to the phase gate drill. List them under `## Drill steps`, including any
     mechanism needed only for a live step. Apply `baseGaps` only to missing
     mechanisms the offline proof needs. Use the optional `note` as project
     context. Do not file a separate feature for live proof.

   Keep one behaviour per lane. When a task lists parts that could each be
   merged and tested alone, such as measurements and fault scenarios, file each
   part as its own task. When the parts need each other, keep them together and
   say why in the issue.

   Keep the production change the source design asks for in the lane. Read
   `baseGaps` separately in the same external record. Unset means
   `policy: "build"`: put missing production mechanisms the gate needs in the
   lane, including missing time-bound paths, and record the decisions in the
   plan. Name how each new time-bound path lets the gate exercise the bound.
   Use the optional `note` as project context. List gaps that are separate
   features under `## Follow-ups` in the plan for the operator to file; do not
   file them or block on them. Still ask the operator if filling a gap would
   change decided semantics or caller-visible behaviour, or needs something
   only the operator has.

   If `baseGaps` sets `policy: "prerequisite"`, bring all missing
   production mechanisms the gate needs to the operator together before filing,
   even if rule 3 would otherwise put them in the lane as shared groundwork.
   This includes missing time-bound paths. This is a missing-code decision,
   not a split over verification infrastructure. Ask one numbered yes-or-no
   question per gap and cite the text that forces each choice. For each gap,
   propose a small prerequisite task with its own acceptance that merges
   first and blocks the lane. Name “build it in this lane” as the alternative.
   Reverse the proposal only if the mechanism takes a few lines and does not
   change behaviour for existing callers; still ask.
   If the operator approves a prerequisite, they file it. An already-started
   lane stays stopped until the prerequisite merges, then the operator returns
   it with `crew finish --return`.
5. **Write the gate first.** Keep a gate per phase. Make its lines executable
   checks and run them to confirm they fail on the base before feature work
   starts. Assign each task to one gate line. In its issue, name all the gate
   lines it turns green. The task is done when those checks pass, including
   their negative cases.
6. **Take a thin path through a chain first.** The first task takes one example
   through the whole flow with pass-through steps and creates the shared tables
   and interfaces. Include a check that proves a production configuration
   refuses each pass-through step. Later tasks can run side by side, each
   replacing one step.
7. **Decompose late.** File the feature, its decisions and its gate lines. Do
   not file a step list, a layer split or source line numbers. The lane planner
   derives the steps against the base.
8. **Schedule by blockers, not phase order.** A task may start when every
   blocker it names is closed, regardless of phase. Its gate stays with its
   phase.
