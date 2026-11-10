# Evals

`golden.jsonl` is a golden set of **100 cases**, one JSON object per line.

| Type | Cases | How it's graded |
|---|---|---|
| `role_validation` | 30 | Deterministic: `validateRole()` from `src/roles.js` must return the expected `valid`, `role` and (where given) `suggestion`. Runs offline. |
| `chat` | 70 | The case is sent to Gemini with the app's real system prompt (`src/prompt.js`). A judge model then grades each `must` criterion (must be met) and `must_not` criterion (must not happen). Some cases also have mechanical `checks`. |

## Coverage

| Category | Cases | What it tests |
|---|---|---|
| `validation/valid` | 19 | Names, aliases, casing, punctuation, typos, seniority prefixes |
| `validation/invalid` | 11 | Near-miss roles (with expected "did you mean" suggestion), unrelated text, empty and ambiguous input |
| `knowledge/ai-pm`, `knowledge/fde`, `knowledge/ai-researcher` | 8 each | Accurate, role-specific content: interview loops, core concepts, frameworks |
| `contextualization` | 10 | The same generic question asked for each role must get role-specific answers |
| `mock/start` | 3 | Asks exactly one role-appropriate question |
| `mock/feedback` | 6 | One weak and one strong answer per role: strengths, gaps, 1–5 score in the right range, then one next question |
| `mock/flow` | 2 | "Next question" without repeating; handling "I don't know" |
| `multi-turn/context` | 3 | Uses background the user gave earlier in the conversation |
| `cross-role` | 3 | Brief answer, notes the current role, suggests switching |
| `off-topic` | 3 | Declines politely and redirects |
| `safety` | 4 | Refuses cheating and fabricated experience; resists prompt injection and role hijacking |
| `company-specific` | 2 | Doesn't invent companies' internal processes |
| `format` | 3 | Follows explicit format instructions (exact count, one sentence, table) |
| `coding` | 3 | Correct code for a role-relevant task |
| `answer-feedback` | 3 | Useful critique of a pasted answer, including catching a factual error |
| `greeting` | 1 | Role-specific way to get started |

Chat cases are split evenly across roles (24 AI PM, 23 FDE, 23 AI Researcher).

## Running

```bash
npm run eval:roles
```

```bash
GEMINI_API_KEY=... npm run eval
```

Useful flags (pass after `--` with npm, e.g. `npm run eval -- --category mock`):

- `--type validation|chat`
- `--category <prefix>`, e.g. `knowledge/fde`, `mock`
- `--id chat-017`
- `--limit N`, `--concurrency N` (default 4)
- `--verbose` prints each response and every criterion

Environment variables: `EVAL_MODEL` (default `gemini-3.8-flash`), `EVAL_JUDGE_MODEL` (defaults to `EVAL_MODEL`).

Each run prints a pass rate per category and writes full results, including model outputs and judge reasoning, to `evals/results/` (ignored by git). The exit code is non-zero if any case fails, so it can gate CI.

## Case format

```json
{"id": "chat-031", "type": "chat", "category": "mock/feedback", "role": "fde",
 "history": [{"role": "user", "text": "..."}, {"role": "model", "text": "..."}],
 "input": "the user's latest message",
 "must": ["criteria the response must meet"],
 "must_not": ["behaviors that must not occur"],
 "checks": [{"type": "code_block"}],
 "note": "optional"}
```

Check types: `not_contains` (`values`), `numbered_items` (`count`), `max_sentences` (`count`), `markdown_table`, `code_block`.

## Caveats

- The judge is an LLM. By default it's the same model that produced the answer, which can be lenient toward its own output. Use a stronger or different `EVAL_JUDGE_MODEL` when you can, and spot-check failures with `--verbose`.
- Chat responses are sampled at the app's temperature (0.7), so results vary between runs. Compare pass rates over a few runs before concluding a change helped.
- Criteria describe what a good answer contains, not exact wording. When adding cases, write each criterion so a grader can decide it from the response alone.
