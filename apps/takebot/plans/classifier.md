# Sketch: Takebot classifier

A first pass at what "a classifier that predicts takes" (listed as out of scope
in `v0.md`) could look like. This is a design sketch, not yet a prompt-by-prompt
plan. Nothing here is trained: every prediction comes from an existing model
that is shown the right slice of the archive as context.

## What is being predicted

Given a **candidate** (a URL the user has not taken yet, with whatever we know
about it), return a probability for each emoji in the user's **vocabulary**.

- **Vocabulary**: the emoji the user has actually used, with skin tones
  collapsed (the derivation `v0.md` reserves for consumers). Emoji used fewer
  than three times fold into a single `other` bucket, so the model is never
  asked to choose between labels it has seen once.
- **Candidate features**, all already in the v0 schema: title or excerpt, host,
  path, kind (thread / comment / link, derived from the canonical URL), and the
  via subject's title and host.

### The missing-negatives problem

The archive holds only positives. That splits the problem in two:

| Question | Answerable from v0 data? |
|---|---|
| *Which* emoji, given that I react | Yes. Every take is a labelled example. |
| *Whether* I react at all | No. Needs impressions (seen, not taken). |

So the classifier starts as **emoji-given-take**, which we can measure today.
The second question becomes askable when the impressions collection exists.
Until then we would have no way to tell whether an answer to it is any good, so
it should not drive anything.

## The model: a decision model, not a chat model

The first draft of this sketch asked a chat LLM for JSON scores. A decision
model in the style of **Jev** (TypeSafe) is a better fit, and it is reachable
through OpenRouter, which `v0.md` already names as the route for models.

What we understand about Jev, **from secondary sources that must be confirmed
against the OpenRouter docs before building**:

- It takes a `state` (the content to judge, a string or JSON) and a map of
  typed `questions`, and returns an answer per question with a probability for
  each option. Question types include *Choice* (one of a fixed list), *Noul*
  (yes/no), and *Score* (an ordered scale).
- The state is read once; each question is answered against it independently.
- It generates no text. Billing is on input tokens only, at a small fraction of
  chat-model prices, and responses are fast.
- On OpenRouter it has its own endpoint (`/api/alpha/decisions`); the ordinary
  chat-completions endpoint rejects it. Model ids seen: `typesafe/jev-1.13`,
  `typesafe/jev-1.14`. Sources disagree on the context limit (32k vs 262k).
- TypeSafe says it is transformer-based but neither an LLM nor autoregressive,
  and has published little else. The open imitations are closer to a fusion:
  an LLM backbone with a classification head, a small encoder, or an ordinary
  LLM whose next-token probabilities over option labels are read directly.

Why this suits takebot:

| Need | Chat LLM | Decision model |
|---|---|---|
| A distribution over a fixed label set | Self-reported scores in JSON | Native per-option probabilities |
| Output safety | Parse, validate, drop strays | Cannot answer outside the list |
| Cost of one call per candidate | Noticeable | Negligible |
| Writing the taste profile | Yes | No (it cannot write) |

Known cautions, which shape the design below:

- Reported accuracy drops as irrelevant text fills the state, so the context
  must be **tight**, not exhaustive.
- Its probabilities have been reported as overconfident until recalibrated, and
  the vendor publishes no calibration figures. We measure our own.
- Nobody appears to have published results for the thing we want (predicting
  one person's reaction from their history placed in the state). The backtest
  is how we find out.

**Fallback and alternatives.** The same interface can be served by a chat LLM
that exposes log-probabilities: number the options, read the next-token
probability of each number, and normalise (the published "LLM-as-Jev" recipe).
Open imitations with small backbones could later run on the device, which
would remove the privacy cost entirely. Neither is needed to start.

## Building the context

One call per candidate. The state has three parts:

1. **Candidate**, rendered as a small JSON object.
2. **Examples**: real takes rendered the same way, each with its emoji. Chosen
   under a fixed budget (start at about 25, and let the backtest move it):
   - *near*: the takes most similar to the candidate. Same via thread, same
     host, then lexical similarity on title using Postgres full-text or
     `pg_trgm` inside PGLite. No embeddings to start with: lexical retrieval
     needs no second model and sends nothing extra off the device.
   - *coverage*: at least one per vocabulary entry, so rare labels are visible;
   - *recent*: a few of the newest takes, since taste drifts.

   Withdrawn takes (`removed_at` set) are excluded; they are corrections.
3. **Taste profile** (optional, later): a short written summary of what each
   emoji means for this user. A decision model cannot write it, so this needs
   an ordinary LLM, run occasionally. It is included only if the backtest
   shows it helps; it is no longer part of the first version.

The question is a single *Choice* over the vocabulary: "Which reaction would
this user give the candidate?" Option order is shuffled per call (seeded by
subject id, so results are reproducible) to cancel any position bias.

## Knowing whether it works

No training does not mean no evaluation. Two mechanisms, both cheap:

- **Backtest** (`takebot classify eval`). Replay the archive in time order: for
  each take in the last stretch, build the state from takes strictly before
  it, predict, and compare. Report top-1 and top-3 accuracy and calibration
  error against three model-free baselines:
  1. the user's most frequent emoji;
  2. the most frequent emoji for that host;
  3. the emoji of the lexically nearest earlier take.

  If the model does not clearly beat (3), the context design is wrong and no
  model choice will fix it. The same harness compares models, example budgets,
  and profile on/off.
- **Calibration.** The backtest's predictions also fit a single temperature
  that is applied to live probabilities. One number, fitted locally; this is
  the only "fitting" in the design.
- **Prediction log.** Every prediction is stored locally with its model and
  settings. When the user later takes that subject, the logged prediction is
  scored. This gives a running accuracy number at no extra cost.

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
  takebot-classify/      vocabulary, example selection, state rendering,
                         decision clients, calibration, backtest
```

- `DecisionClient` is a one-method interface:
  `decide(state, options) -> Map<option, probability>`.
  - `JevClient`: OpenRouter's decisions endpoint.
  - `LogprobClient`: a chat LLM read through log-probabilities (later).
  - `FakeDecisionClient`: deterministic (for example, "all mass on the emoji of
    the first example whose host matches"). Used in every test, in line with
    the no-mocks rule.
- Selection and rendering are pure functions over rows from `takebot-data`, so
  they are testable against a seeded PGLite archive with no network.
- Local, non-synced tables: `prediction` (subject id, distribution, model,
  settings, time) and `calibration` (model, temperature, fitted-at). Both are
  derived and can be rebuilt, so they stay out of the synced stream for now.
- The model id is a user setting. Nothing is hard-coded to one model; the
  backtest is how one gets chosen.

## Privacy

The archive is end-to-end encrypted; a request is not. Whatever goes into the
state (titles, URLs, takes) is readable by OpenRouter and by TypeSafe.

- The classifier is off until a token is entered, and the settings page says
  plainly what is sent.
- Only the selected examples are sent, never the whole archive. A backtest
  sends many such slices and says so before it runs.
- Check what retention terms OpenRouter and TypeSafe offer for this endpoint
  when building.
- An on-device imitation is the eventual answer if this matters more over time.

**Untrusted text.** Titles and excerpts are written by strangers and end up in
the state. The model can only return probabilities over our own option list,
so the worst an injected title can do is skew its own prediction. (There is
published work on adversarial inputs to these models.) Acceptable for a
personal tool; revisit if predictions ever trigger actions.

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

1. Confirm the decisions API against OpenRouter's docs (request and response
   shape, context limit, model id, retention).
2. Vocabulary, candidate/example rendering, example selection (no model).
3. `DecisionClient`, the fake, `JevClient`.
4. Backtest with the three baselines and calibration. **Decision point**: is it
   worth going on?
5. Prediction log; CLI `predict`; Take-a-URL pre-highlight.
6. Optional: taste profile, kept only if the backtest shows a gain.
7. Later, with impressions: a *Noul* question, "would this user react at all?",
   and a ranked listing view.

## Open questions

- Is the first use ranking a listing, or suggesting an emoji once a page is
  open? The second works today; the first really wants impressions.
- How many takes before predictions beat the baselines? The backtest will say;
  the app should stay quiet below that number.
- If the profile turns out to help: should it sync between devices, and should
  the user be able to edit it by hand?
