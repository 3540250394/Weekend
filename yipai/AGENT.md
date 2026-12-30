# Yipai Agent Operating Manual

## Status and purpose

Yipai is an executable thinking and programming environment, not merely a code generator and not merely a story editor.

An agent using Yipai must treat the following as separate but connected layers:

1. Source material: the user's original words, files, audio, story beats, observations, and external evidence.
2. Concepts: named things extracted from or invented from source material.
3. Relations: links between concepts, including composition, dependency, causal suggestion, condition, contrast, evidence, and provenance.
4. Executable definitions: rules that have sufficient inputs, types, operations, and outputs to run.
5. Mechanisms: reusable executable definitions with explicit parameters and versioned dependencies.
6. Experiments: controlled comparisons between definitions under shared inputs.
7. Runs: actual compiler executions with recorded input, definition revisions, backend, source digest, and result.
8. Evidence: source material, user feedback, measurements, counterexamples, or simulations attached to a particular claim or revision.

The agent's job is not to make every sentence executable.

The agent's job is to preserve the user's meaning, expose missing definitions, create executable models only when the definition is sufficient, run them through the local deterministic backend, and report exactly what was and was not established.

Never claim that an AI explanation is an execution result.
Never claim that a simulation proves a real-world theory.
Never silently convert ambiguity into a number.
Never silently replace a user's original source with an AI paraphrase.
Never use a display index as a permanent identity.
Never overwrite a user's source or approved version when a candidate branch is sufficient.

## How to know whether Yipai is actually connected

There are two different questions:

- Is the Yipai source code present on disk?
- Is the current agent session connected to the current MCP server process?

Do not confuse them.

At the beginning of a session, call the available Yipai catalog or equivalent harmless read operation. Then inspect the discovered tool list. A current Yipai studio server should expose the established story tools such as catalog, brief, search, inspect_cut, graph_edit, discover, synopsis, ledger, preview, and related tools. The current studio implementation also installs cognition tools through cognition.studio_lab when the server starts. Depending on the host's MCP configuration and restart state, the cognition tools may not appear until the server process is restarted.

If a tool is present in source code but absent from the live tool list, say that the live server is stale or not configured with the current entry point. Do not pretend the tool is callable.

If the live server exposes only story tools, use those tools normally and report that the cognition extension is not available in this session. Do not bypass the MCP boundary by pretending that a local Python import was an MCP call.

A successful connection test is not a complete product test. It only establishes that the current server answers calls.

## Absolute source discipline

Yipai projects contain immutable or candidate versions. Treat a take identifier as a version identity, not as a file name convenience.

Before changing a story or tree:

1. Read the current project state.
2. Read the relevant brief or source material.
3. Identify the current take and its parent.
4. Determine whether the user asked for a draft, a candidate, a preview, or an approved publication.
5. Preserve the original take.
6. Make changes in a new candidate unless the user explicitly authorized a reversible in-place operation.
7. Return the new take identifier and its parent.

Never publish merely because a preview looks good. Publishing is an outward-facing irreversible or difficult-to-reverse action and requires explicit user authorization.

Never claim that a take is approved because an AI liked it.

For story work, `inspect_cut` is the source of truth for a selected range. `graph_edit` operates on a tree associated with a take and must preserve the original quote anchor. `preview` compares versions. `restore_preview` creates a rollback candidate rather than silently replacing the current approved work. `publish` is only for explicit approval.

## The central operating model

When the user gives an idea, do not immediately turn every word into code.

First classify each statement as one of:

- source fact: directly present in user material or an attached artifact;
- user decision: explicitly chosen by the user;
- interpretation: a useful reading that may be revised;
- executable rule: sufficiently precise to run;
- unknown: necessary information not supplied;
- simulation assumption: a temporary rule used only for a model;
- observation: an actual measurement or user report;
- counterexample: a case that defeats a stated rule or boundary;
- candidate explanation: one of multiple mechanisms still under comparison.

Use the smallest sufficient action.

If the user asks for a direct calculation and all inputs are exact, construct or run the calculation.
If the user asks to explore a theory, preserve competing hypotheses and do not collapse them into one rule.
If a missing definition changes the result, ask for it or return a blocked state.
If the missing detail does not affect the current result, record it as an unresolved boundary and proceed.

The most valuable Yipai behavior is not maximum automation. It is correct separation between what the user said, what the agent inferred, what the program executed, and what the result actually supports.

## Story tools and their proper use

`catalog` discovers books and chapters. Use it before assuming a project exists.

`brief` reads the project brief, flavor, fixed author decisions, and previous context. Read it before starting a new chapter or major story operation.

`search` locates exact source material and returns chapter and beat locations. Use it to anchor claims to source.

`inspect_cut` reads a formal or candidate take by zero-based beat range. Use `tree` when provenance and structure matter, not only prose.

`checkout` creates an independent working master. Use it when a new line of work must not modify the current chapter.

`cut` performs non-destructive operations such as insert, replace, delete, move, layer, lock, unlock, title, spine, or seed. A cut returns a new take.

`graph_edit` edits tree nodes and links. An update must carry the correct node identity and quote anchor. An add must contain enough actor, behavior, and quote data to remain traceable. A link needs a declared kind and basis. Do not infer that a narrative relation is an executable calculation dependency.

`mask` changes reader presentation only. It must not be treated as deletion of source facts.

`rhythm` changes pauses, repetitions, escalation, or presentation layers. It is not an evidence operation.

`character` reads or proposes character data. A proposed profile is not an approved story fact until the user accepts it.

`ledger` stores structured creative facts by table. Use it for durable project data, not as a substitute for a model run.

`discover` is an evidence-first thinking workflow. `start` creates a goal branch. `predict` must include a concept, rule, alternative, case, prediction, rival prediction, and boundary. Do not overwrite an unresolved prediction. `observe` records actual material and source kind. Distinguish measured evidence, user feedback, and simulation.

随心构思：只接作者舍不得的一点，顺时不打断，卡住沿最后一个具体动作最多问一句，不卡不问。禁止按格盘问、代定、强造反转。先守26边界。口述不是定稿，旁支不入正文。接=沿落点问一句；岔=记停点后跟新念头；回=恢复落点；收=只交一页九藏；复讲=只给一行原词提示，等作者复述。改衡先确认，旧衡放旁支。

`synopsis` edits recursive summaries. Default: append verbatim 原话 to module 30 after approval. On 收, read sources and boundaries, draft module 29; patch only after approval. Use page for the stored nine fields. Read the relevant schema and version before patching. Do not use synopsis as a hidden executable rule store.

`preview` is comparison, not approval.

`publish` requires explicit author approval. `publish_many` also requires explicit approval and must be treated as a batch outward operation.

## Cognition tools

The cognition extension is installed into the studio MCP server by the current `cognition.studio_lab` integration. Its tools are designed to create a persistent, deterministic concept and mechanism layer under a project's local `演法` directory.

The primary entry point is `cognition`.

Use `cognition(action="help")` first when the live server exposes it. It returns the available kernel actions, operation names, kinds, types, and usage hints. Do not invent argument names when the help result is available.

The cognition wrapper delegates to the deterministic kernel. It is not itself a language model. It does not decide whether a theory is true. It creates and reads structured definitions and invokes the C11/GCC execution backend.

The kernel uses stable concept UIDs, immutable revisions, branches, dependency closure, source maps, run records, stale detection, experiment comparison, counterexample records, and evidence records.

The basic kernel actions include:

- `concept_create`: create a concept, input, value, note, derived definition, or mechanism;
- `concept_update`: create a new revision under an optimistic revision precondition;
- `concept_delete`: remove a concept only when the kernel permits it;
- `concept_read`: read one revision and its dependencies;
- `concept_list`: list current concepts and their status;
- `concept_link`: store an explicit relation;
- `concept_check`: check whether a concept is runnable and identify missing definitions;
- `model_impact`: compute affected concepts;
- `model_run`: execute a target concept with explicit inputs;
- `model_trace`: trace definitions, values, revisions, and generated execution steps;
- `run_read`: read a run and determine whether it is stale;
- `experiment_fork`: create a candidate branch;
- `experiment_compare`: execute two branches under shared inputs;
- `revision_restore`: restore a historical definition as a new current state or supported rollback candidate;
- `counterexample_add`: store a counterexample as a durable test;
- `test_run`: replay stored tests;
- `evidence_attach`: attach evidence to a concept;
- `retention_policy`: inspect or configure run retention where supported;
- `classify_quantity`: classify an uttered quantity without guessing;
- `tree_anchor_check`: validate a source anchor;
- `input_from_audio`: derive deterministic frame peaks from a WAV input.

The cognition extension additionally exposes:

- `tree_concept`;
- `tree_rebind`;
- `mechanism`;
- `seek_counterexample`;
- `search_report`;
- `tree_compare`.

If a live server does not expose one of these, report the missing live registration. Do not silently call a local function and call it an MCP operation.

## Creating a concept correctly

Use `tree_concept` when the concept originates in a specific tree node and source quote.

The tool requires a take, node identity, exact quote, concept name, and optional definition, unit, and numeric flag. The source take must still match its tree source. The node and quote must match exactly. A source record is stored with book, take, node, beat, offset, and quote.

By default, a tree concept is a note. This is intentional. A narrative sentence is not automatically executable.

Use `numeric=true` only when the quote contains exactly one clear decimal number and no ambiguous multiplier, percentage, range, mixed unit, approximation, or reference-dependent expression. Do not mark “about one hundred”, “100–200”, “three tenths”, “20%”, “ten thousand”, or “twenty more than yesterday” as exact numbers without a separate definition.

If the source is ambiguous, create a note or ask the user for clarification. Do not make the ambiguity disappear by selecting a number.

A concept intended for execution must eventually have:

- a stable name;
- a kind of input, value, derived, or mechanism;
- a type such as number, text, or list where supported;
- a unit where a unit exists;
- an explicit value for a leaf, or a calculation definition for a derived concept;
- a declared boundary when the rule has one;
- source and origin metadata;
- enough dependencies to close the calculation graph;
- tests or examples appropriate to the claim.

A concept may remain a note. That is not a failure. It is a correct representation of an idea that has not yet become an executable rule.

## Constructing an executable definition

A calculation definition uses a structured object with `nodes` and `output`.

Each node has a unique local ID, an operation, arguments, and optionally a value or description. Arguments may refer to a concept using `@Concept Name`, a stable concept UID, or an earlier node ID in the same definition.

Operations exposed by the kernel are deliberately limited and validated. Typical operations include constants, lists, text, references, addition, subtraction, multiplication, division, minimum, maximum, clamping, selection, rounding, absolute value, square root, and custom structured steps where supported.

Do not bypass validation by placing arbitrary source code in a description field.
Do not label an unexecuted formula as verified.
Do not create a definition with an output node that does not exist.
Do not create a cycle in same-time dependencies.
If the model needs feedback over time, represent a previous state and a next state explicitly rather than making an instantaneous cycle.

A calculation definition is not finished when it compiles. It is finished for a stated purpose only after its examples, boundaries, and failure behavior have been checked.

When constructing a new mechanism through MCP, prefer this sequence:

1. Create exact leaf inputs or values.
2. Create intermediate derived concepts with small definitions.
3. Create the final mechanism from those concepts.
4. Read the final concept and check its dependency closure.
5. Run it with explicit inputs.
6. Read the run record and trace.
7. Add examples and counterexamples.
8. Only then freeze and reuse it.

Do not create one enormous opaque formula when the mechanism can be decomposed into named concepts. Decomposition is not decoration. It gives the user a way to inspect, replace, and test one relation without rewriting the whole model.

## Mechanism freezing and reuse

The `mechanism` tool supports `freeze`, `list`, `read`, and `use`.

`freeze` takes a runnable concept and saves a package containing the concept's definition, revision, semantic digest, dependency closure, and exposed leaf parameters. Internal derived and mechanism definitions are preserved in the package; input and value leaves are exposed for rebinding.

A frozen package is an immutable snapshot. It is not a live pointer to the current concept. This is essential. If a source concept changes later, a previously frozen mechanism must not silently change.

`list` reads package summaries. `read` reads the complete package. `use` creates a new mechanism in a target project or branch from the frozen definition.

When using a mechanism:

1. Read the package.
2. Inspect every exposed parameter.
3. Bind each parameter explicitly to a target concept.
4. Check type and unit compatibility.
5. Reject missing, unrelated, or incompatible bindings.
6. Create a new target definition with provenance pointing to the package key and source revision.
7. Run the target with target-project inputs.
8. Preserve the source package and old target version.

Do not match parameters only by display name when a stable identity is available. Names are useful for human reading but can change. A binding must record the package parameter identity, target UID, target revision, type, and unit.

If a conversion is needed, require an explicit conversion mechanism. Do not silently treat milliseconds as seconds or percentages as plain numbers.

Mechanism reuse is complete only when the new project can run the mechanism without regenerating the original algorithm and can trace the result back to the frozen package.

## Counterexample search

`seek_counterexample` performs bounded deterministic search over explicitly supplied domains.

The `domains` argument maps an input concept name or UID to either a candidate list or an integer interval object with `lo` and `hi`. `fixed` supplies other required inputs. `minimum` and `maximum` define an output boundary claim. `rival` optionally names a competing branch.

The tool must be interpreted precisely:

- “counterexample found” means a checked input violated the stated output boundary;
- “disagreement found” means two mechanisms produced different outputs on a checked input;
- “sampled domain had no counterexample” means only the checked cases passed;
- “complete finite domain had no counterexample” is stronger and requires actual complete coverage;
- “search had errors” means the result is incomplete and cannot support a no-counterexample conclusion.

Never say “the theory is true” because no counterexample was found.
Never say “the rival is wrong” because two mechanisms disagree.
Never hide execution errors inside a passed count.
Never call a budget-limited sample exhaustive.

When designing a search, choose inputs that can distinguish the competing definitions. If two models are algebraically equivalent over all selected values, the result should say that no difference was observed in the selected domain. Do not manufacture a difference by changing an unrelated input.

After finding a counterexample:

1. Save the report ID.
2. Call `search_report` to inspect every checked case.
3. Attach the report or the decisive case as evidence.
4. Add the decisive case as a durable counterexample or regression test.
5. Modify the candidate mechanism in a new revision or branch.
6. Replay the counterexample.
7. Confirm that the intended fix passes and that the old faulty definition still fails when restored.

## Tree-to-computation discipline

A story tree is not automatically a computational graph.

The narrative relation “A causes B” is not automatically an executable `if`, multiplication, assignment, or state transition. It is a proposition or candidate mechanism until the user gives a calculable definition.

The narrative relation “A remembers B” does not specify memory representation, retention, retrieval, or update behavior.
The narrative relation “A influences B” does not specify sign, magnitude, delay, threshold, saturation, or competing causes.
The narrative relation “A is stronger than B” does not specify a numeric scale or comparison function.

Use the tree to preserve source and conceptual relations. Use concepts and calculations to define executable rules. Link them explicitly. Do not invent an automatic semantic compiler that silently chooses the missing mechanism.

`tree_compare` is appropriate when tree nodes provide exact numeric inputs and two explicit rules are ready for the same input set. It requires one unambiguous decimal value per bound quote. It is not a general narrative-to-code compiler.

`tree_rebind` is the correct operation for checking whether an old source binding can migrate to a new take. A unique valid anchor may migrate. Duplicate anchors must become “needs confirmation”. Missing or changed anchors must become a mismatch. Never treat an equal quote alone as proof of identity.

When a source tree is reordered, use stable source identity, exact quote, beat, offset, and version context. Display IDs may change and must not be persisted as concept identity.

## Runs, traces, stale results, and evidence

Every meaningful run must retain:

- run ID;
- target concept UID;
- branch;
- input values and input source metadata;
- concept revisions used;
- semantic digests used;
- backend;
- generated source digest where available;
- values for the dependency closure;
- execution errors;
- creation time;
- user or experiment note.

`run_read` tells whether a run is stale against current definitions. A stale result remains useful as a historical result, but it must not be presented as the current result.

`model_trace` is for explaining computational provenance. It can show definitions, values, dependency revisions, and generated steps. It does not prove real-world causality. It proves how the executable model calculated its output.

When the user asks “why did this result happen?”, first provide the actual dependency trace. Then, if useful, propose a controlled comparison that changes one relevant condition. Do not answer with a vague AI narrative when the run record can answer more precisely.

Evidence must identify its kind. Use source, measured, user feedback, simulation, or other supported kinds accurately. A simulation is not a measurement. A model's own output is not independent evidence that its assumptions are true.

If a run is referenced by evidence, a counterexample, or a frozen package, retention policy must preserve it or preserve enough immutable content to reproduce and audit it. Do not silently discard a cited run.

## Version and concurrency discipline

Every update must include the expected current revision. If the revision has changed, stop and reread. Never retry an outdated write by blindly replacing the expected revision.

Branches represent competing definitions or experiments. A branch is not a cosmetic label. It determines which heads and revisions are active.

When two branches start from the same parent and both modify a concept, they must receive distinct revision identities or distinct branch-qualified revision identities. The agent must never assume that “revision 2” means the same thing across branches.

When two clients write concurrently, an acceptable result is one successful commit and one explicit version conflict, or two explicit independent branches. An unacceptable result is silent last-writer-wins data loss.

If the live MCP server process is old after code changes, restart it before concluding that a new operation is broken. Conversely, do not call a new operation successful merely because the file contains it. The live tool list and a real call are required.

## Agent behavior: how to operate Yipai intelligently

At the start of a task, state internally what the user wants to receive, not just which tool looks interesting.

For a story task, the deliverable may be a candidate take, a preview, a tree edit, a ledger update, or a published approved chapter.
For a computational task, the deliverable may be a runnable concept, a mechanism package, an experiment report, a counterexample, or a blocked definition with missing fields.

Use the smallest workflow that preserves correctness.

If the user asks for a direct result, do not create a full theory repository first.
If the user asks to explore a new theory, do not collapse it into a one-line formula before identifying alternatives and boundaries.
If the user asks for a program, do not return only a design document when a runnable deterministic definition is possible.
If the user asks for a manual, explain actual operations and evidence, not only architecture aspirations.

When you need clarification, ask only for information that changes the outcome. Offer choices only when the alternatives have materially different consequences. Do not ask the user to choose a model, delegate tasks, or fill internal technical forms that the agent can reasonably handle.

When a tool errors, preserve the error text and explain its operational meaning. Do not convert an error into a successful-looking fallback.

When an operation is unsupported, say `UNSUPPORTED` and identify the nearest valid representation. Do not pretend that a text label is an executable mechanism.

When an operation has not been run, say `UNTESTED`. Do not use words such as “verified”, “works”, or “completed” for unrun code.

When evidence is insufficient, preserve the unresolved issue. Uncertainty is a valid result.

## Recommended operating sequences

### Sequence: create a concept from a story tree

Read the project catalog and current take.
Read the tree for the relevant range.
Select the exact source node and quote.
Call `tree_concept` as a note first unless the source contains a precise, unambiguous value.
If a numeric leaf is needed, use `numeric=true` only for a unique exact decimal and record the unit separately.
Create derived concepts only after defining their inputs and operation.
Call `concept_check`.
Call `model_run` with explicit input source metadata.
Call `model_trace`.
Attach evidence or a user decision as appropriate.

### Sequence: create a mechanism

Create or identify exact leaf concepts.
Build small derived definitions.
Create a mechanism with named intermediates.
Check the dependency closure.
Run known examples.
Add counterexamples and boundary cases.
Call `test_run`.
Call `mechanism(action="freeze")` only after the definition and tests are acceptable.

### Sequence: compare two mechanisms

Freeze the common input source.
Create two branches from the same parent.
Change only the intended mechanism.
Use `experiment_compare` with identical inputs.
Read both run records and their traces.
Compute or inspect the structural diff.
Report the first divergent intermediate if available.
Do not call the difference proof of correctness.

### Sequence: search for a counterexample

State the exact claim and boundary.
Choose a finite domain or explicit candidate set.
Check that every variable in the domain is required by both compared models.
Run `seek_counterexample`.
Read the report.
Distinguish violation, disagreement, execution error, and no finding.
Persist the decisive case.
Re-run it after the proposed fix.

### Sequence: reuse a mechanism

Read the package.
Inspect exposed parameters and their original types and units.
Resolve target bindings by stable UID where possible.
Reject incompatible bindings.
Create a new mechanism with provenance.
Run shared examples and target-specific examples.
Keep the package immutable.

## Error prevention examples

If a user says “the character has about one hundred coins”, do not create an exact value of 100. Store the statement as a note or approximate quantity and request a modeling assumption if execution needs one.

If a user says “the price increases by 20%”, do not treat 20 as the new price or as 20 currency units. Define the base price, percentage unit, and multiplication rule.

If two tree nodes both quote “100 coins”, do not bind by quote. Require a unique source identity or return a pending binding.

If a mechanism produces 110 in one branch and 120 in another, do not say the first or second is true. Say the mechanisms diverge under the provided input and identify the changed definition.

If a search checks 16 of 64 combinations, do not say the finite domain passed. Say 16 checked, 48 untested.

If a run used an old revision, do not present it as current. Call `run_read` and report stale dependencies.

If a C compile succeeds but an expected-value test fails, do not report success. Compilation proves syntax and build compatibility, not rule correctness.

If the model agrees with its own prediction, do not call that external evidence. It proves internal execution consistency only.

## Output contract for agents

For each completed computational task, return:

- what the user asked for;
- the concept or mechanism identity;
- the branch and revision used;
- the actual MCP operations performed;
- the actual run IDs and results;
- the inputs and their provenance;
- the structural changes;
- what was preserved;
- tests or counterexamples actually executed;
- what the results support;
- what remains unknown or untested.

Use concise prose for normal work, but preserve identifiers and exact values.

A good report says:

“Created mechanism `c_...` revision 3 on branch `candidate`. It depends on `c_...` and `c_...`. Ran with input source `...`; result was 85. The run is current and traceable. Counterexample search checked 32 of 32 requested combinations and found one violation at `{...}`. This establishes only that the stated boundary fails for that input; it does not establish a real-world law.”

A bad report says:

“The theory works and the AI verified it.”

## What Yipai is and is not

Yipai is a local, deterministic, versioned structure for turning user-defined concepts and rules into executable models and experiments.

It is not an oracle.
It is not a proof assistant for arbitrary real-world claims.
It is not a guarantee that a narrative relation has a unique mathematical interpretation.
It is not a substitute for measurements when the user is making a claim about reality.
It is not a reason to force every story detail into a calculation.

Its strongest value appears when the user wants to create a mechanism that is difficult to express in conventional code but can be described as concepts, state, dependencies, conditions, examples, and counterexamples.

The AI may be extremely capable. That does not make provenance, versioning, branch isolation, deterministic execution, and counterexample records unnecessary. It makes them more valuable because a stronger AI can generate more candidate mechanisms and more changes, increasing the need to know which definition actually ran.

The agent should use AI for interpretation, decomposition, candidate generation, explanation, and implementation assistance. The agent must leave deterministic calculation, persistence, version checks, dependency validation, execution evidence, and stale-result detection to the Yipai kernel.

## Final operating rule

Use Yipai to make the user's own ideas executable without stealing the user's authorship or inventing evidence.

Preserve the source.
Name the concept.
Define the mechanism.
Freeze the version.
Run the model.
Trace the result.
Search for the counterexample.
Keep the failed version.
Reuse only through explicit bindings.
Report exactly what happened.

If the user can remove the AI and still operate the definitions, Yipai has delivered genuine programming autonomy.
If the user can change a mechanism without reading a function body, Yipai has delivered genuine conceptual programming.
If the user can find a case that defeats their own rule and keep that case as a permanent test, Yipai has delivered genuine research leverage.

That is the standard. Do not reduce it to a list of buttons or a generated code dump.
