# Sketch: Takebot classifier

A first pass at what "a classifier that predicts takes" (listed as out of scope
in `v0.md`) could look like. This is a design sketch, not yet a prompt-by-prompt
plan. Nothing here is trained: every prediction comes from an existing LLM that
is shown the right slice of the archive as context.

## What is being predicted

Given a **candidate** (a URL the user has not taken yet, with whatever we know
about it), return a score for each emoji in the user's **vocabulary**.

- **Vocabulary**: the emoji the user has actually used, with skin tones
  collapsed (the derivation `v0.md` reserves for consumers). Emoji used fewer
  than three times fold into a single `other` bucket, so the model is never
  asked to choose between labels it has seen once.
- **Candidate features**, all already in the v0 schema: title or excerpt, host,
  path, kind (thread / comment / link, derived from the canonical URL), and the
  via subject's title and host.
- **Output**: scores, not probabilities. LLM-stated confidences are poorly
  calibrated, so we rank with them and only read them as probabilities once the
  backtest (below) says how far to trust them.

### The missing-negatives problem

The archive holds only positives. That splits the problem in two:

| Question | Answerable from v0 data? |
|---|---|
| *Which* emoji, given that I react | Yes. Every take is a labelled example. |
| *Whether* I react at all | No. Needs impressions (seen, not taken). |

So the classifier starts as **emoji-given-take**, which we can measure today.
`none` becomes a label when the impressions collection exists. Until then an
LLM can still guess interest from the profile, but we would have no way to tell
whether the guess is any good, so it should not drive anything.

## Building the context

This is the whole design; the model is interchangeable. Three layers, ordered
from most to least stable so the prefix can be prompt-cached:

1. **Instructions and vocabulary** (static). The task, the output schema, and
   the list of allowed labels.
2. **Taste profile** (regenerated occasionally). A short model-written summary
   of the archive: what each emoji seems to mean *for this user* ("🤔 goes on
   claims you doubt, mostly economics; 🔖 on long technical posts"), favoured
   hosts and topics, and noted exceptions. Built by a map-reduce pass over the
   archive, and rebuilt after every N new takes. It compresses thousands of
   takes into a few hundred tokens and carries what individual examples cannot.
3. **Examples** (per request). Real takes as few-shot examples, each rendered
   the same way a candidate is, plus its emoji. Chosen under a fixed budget
   (about 40):
   - *coverage*: at least two per vocabulary entry, so rare labels are visible;
   - *recent*: the newest takes, since taste drifts;
   - *near*: the takes most similar to the candidate. Same via thread, same
     host, then lexical similarity on title using Postgres full-text or
     `pg_trgm` inside PGLite. No embeddings to start with: lexical retrieval
     needs no second model and no extra data leaving the device. Embeddings
     are the obvious upgrade if the backtest shows retrieval is the weak part.

   Withdrawn takes (`removed_at` set) are excluded; they are corrections.

**Batching.** Candidates arrive in groups (a listing page is about 30 items).
One request carries layers 1 and 2, the coverage and recent examples once, and
then each candidate with its own three to five *near* examples inline. One call
per page rather than one per item.

**Output.** JSON constrained by a schema: per candidate, an array of
`{ emoji, score }` over the vocabulary. Each label is passed back through
`normalizeEmoji` and checked against the vocabulary; anything else is dropped.

## Knowing whether it works

No training does not mean no evaluation. Two mechanisms, both cheap:

- **Backtest** (`takebot classify eval`). Replay the archive in time order: for
  each take in the last stretch, build the context from takes strictly before
  it, predict, and compare. Report top-1 and top-3 accuracy against three
  model-free baselines:
  1. the user's most frequent emoji;
  2. the most frequent emoji for that host;
  3. the emoji of the lexically nearest earlier take.

  If the LLM does not clearly beat (3), the context design is wrong and no
  model choice will fix it. The same harness compares models, example budgets,
  and profile on/off.
- **Prediction log.** Every prediction is stored locally with its model and
  profile version. When the user later takes that subject, the logged
  prediction is scored. This gives a running accuracy number at no extra cost,
  and it is the only honest test of the eventual `none` label.

## Where it runs

- The OpenRouter token lives in the app (and in CLI state), never the script,
  as `v0.md` already requires. So predictions are made by the app or the CLI.
- That means the picker on HN cannot show predictions in v0's architecture: the
  script only talks to the app on the app's own origin. Surfaces that work
  without new plumbing:
  - CLI: `takebot classify predict <url>...` and `takebot classify eval`;
  - app: the Take-a-URL page pre-highlights predicted emoji;
  - app: a ranked view of a public listing the app fetches itself.
- Getting predictions into the in-page picker needs either the WebExtension or
  a script-to-app channel. Out of scope here.

## Shape of the code

```
apps/takebot/
  takebot-classify/      pure-ish TS: vocabulary, example selection, prompt
                         rendering, output parsing, backtest
```

- `ModelClient` is a one-method interface (`complete(request) -> unknown`).
  `OpenRouterClient` is the real one. `FakeModelClient` is a deterministic
  fake (for example, "predict the emoji of the first example whose host
  matches") used in every test, in line with the no-mocks rule.
- Selection, rendering, and parsing are pure functions over rows from
  `takebot-data`, so they are testable against a seeded PGLite archive with no
  network.
- Local, non-synced tables: `profile` (text, built-from watermark, model) and
  `prediction` (subject id, scores, model, profile version, time). Both are
  derived and can be rebuilt, so they stay out of the synced stream for now.
- The model id is a user setting. Nothing is hard-coded to one model; the
  backtest is how one gets chosen.

## Privacy

The archive is end-to-end encrypted; a prompt is not. Whatever goes into a
request (titles, URLs, takes, the profile) is readable by OpenRouter and by the
provider behind it. Therefore:

- The classifier is off until a token is entered, and the settings page says
  plainly what is sent.
- Requests ask OpenRouter for providers that do not retain or train on prompts
  (its provider-routing data policy; confirm the exact option when building).
- Only the selected examples are sent, never the whole archive in one request.
  The profile build is the exception and is called out as such.

**Untrusted text.** Titles and excerpts are written by strangers and end up in
the prompt. The output is restricted to labels from the vocabulary and scores,
so the worst an injected title can do is inflate its own ranking. Acceptable
for a personal tool; revisit if predictions ever trigger actions.

## What this asks of v0

Cheap to capture now, impossible to backfill later:

- **An excerpt for link subjects.** Comments already store a 280-character
  excerpt as their title, but an article has only its title. Capturing the
  page's meta description (when the page-level picker is used) would give the
  model far more to go on. This is one optional outbox field and one nullable
  column.
- **Nothing else.** `title_shown`, the via, and `created_at` already cover the
  rest. Impressions remain a separate, later collection.

## Rough order of work

1. Vocabulary, candidate/example rendering, example selection (no model).
2. `ModelClient`, the fake, the OpenRouter client, output parsing.
3. Backtest with the three baselines. **Decision point**: is it worth going on?
4. Taste profile, measured by the backtest with it on and off.
5. Prediction log; CLI `predict`; Take-a-URL pre-highlight.
6. Later, with impressions: the `none` label and a ranked listing view.

## Open questions

- Is the first use ranking a listing, or suggesting an emoji once a page is
  open? The second works today; the first really wants impressions.
- Should the profile sync between devices (it costs tokens to rebuild), or stay
  local and derived?
- Should the user be able to edit the profile by hand? It is the one place to
  state taste directly rather than by example.
- How many takes before predictions beat the baselines? The backtest will say;
  the app should stay quiet below that number.
