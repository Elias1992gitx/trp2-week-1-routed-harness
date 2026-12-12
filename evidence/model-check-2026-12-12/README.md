# Model A / B check, 12 December 2026

Evidence for choosing the model pool: one real Pi request per key, a tool call finished, and token usage reported. These checks follow the tutors' "Free API keys" guide. These are **tuning checks, not held-out runs**, and they stay out of `RESULTS.md`.

## Setup

- **Pi:** `@earendil-works/pi-coding-agent@1.8.0`, run in Docker image `pi-eval:1.8.0` (Node 24.23, aarch64).
- **Keys:** passed from `.env` with `docker run --env-file`. `.env` is git-ignored. The files in this folder were scanned for both key values and for key-like strings, and none were found.
- **Spend:** $0. Gemini runs on the Google AI Studio free tier. OpenRouter reported `cost: 0` for every `:free` call.

|       | Model                                    | Provider                     | Route                                        | Reference price per 1M tokens (input / output) |
| ----- | ---------------------------------------- | ---------------------------- | -------------------------------------------- | ---------------------------------------------- |
| **A** | `gemini-4-hydrogen`                      | Google                       | Gemini API direct (`--provider google`)      | $1.50 / $7.50                                  |
| **B** | `nvidia/nemotron-3-ultra-550b-a55b:free` | NVIDIA, served by OpenRouter | OpenRouter `:free` (`--provider openrouter`) | $0.30 / $1.20 (paid twin)                      |

- **Price gap A÷B:** input **5.0×**, output **6.25×**. Both are at least 3×.
- **Price source:** OpenRouter's models API, read on 12 Dec 2026. Google's own pricing page has not been checked yet; see Open items.

## Tests and results

Re-run the usage summary for any session with `python3 -I usage.py sessions/<run>`.

### 1. Tool task: `sessions/A`, `sessions/B`

**Prompt:** read `inputs/invoice.csv`, sum qty × unit_price, and write the total to `total.txt`. The expected answer is **43.50**.

| Run | Calls | Tools used  | Result             | Wall time |
| --- | ----- | ----------- | ------------------ | --------- |
| A   | 3     | read, write | **43.50, correct** | 12 s      |
| B   | 3     | read, write | **33.50, wrong**   | 9 s       |

### 2. Long-file lookup: `sessions/A2`, `sessions/B2`

**Prompt:** using only the read tool, find the row with id 4321 in `inputs/ledger.csv` (6,000 rows, 85 KB) and write it to `row.txt`. The expected row is `4321,north,912`.

| Run | Calls                               | Result  | Cache read reported               |
| --- | ----------------------------------- | ------- | --------------------------------- |
| A2  | 3 (read with an offset, then write) | Correct | 659 tokens on call 3              |
| B2  | 8 (paged through the file)          | Correct | 4,384 tokens on each of calls 5–8 |

### 3. Large single request (raw API, no Pi)

- **Request:** the first 80,000 characters of `ledger.csv` plus a question (the amount for id 3000, expected `11`). That is **60,266 prompt tokens** as OpenRouter counted it, and 60,286 as Gemini counted it. It's larger than the ~33K-token first request the tutors measured in Pi.
- **A:** HTTP 200 in 2.3 s, answered `11` (correct). It used 141 thinking tokens.
- **B:** HTTP 200 in 3.4 s, with no 413. It returned no text: all 20 allowed output tokens went to reasoning. The cap was set by the test, so this is not a model failure.
- **Logs:** these responses were read in the terminal and not saved. The numbers above are copied from that output.

## Findings

1. **A beats B on the same task.** B got simple arithmetic wrong in test 1, and it needed 8 calls where A needed 3 in test 2.
2. **Gemini 4 Hydrogen does not turn thinking off.** With `--thinking off`, every A call ran at `thinkingLevel: low` with reasoning tokens. The raw API call also produced thinking tokens. On this model, the router's lowest effort level is "low".
3. **Prompts were small in this bare folder:** Pi's first request was about 1.4K tokens, not about 33K. Measure the first request again on a real SWE-rebench task before relying on cache estimates.
4. **Caching is reported on both providers on the free tier:** Pi's usage `cacheRead`, and OpenRouter's `prompt_tokens_details.cached_tokens`.
5. **Two cost numbers are available:** OpenRouter reports `cost: 0` (actual spend), and Pi computes a reference cost from list prices, for example $0.0029 for one A call. Log both.

## Open items

- Check Gemini 4 Hydrogen's price on Google's own pricing page, and record the date.
- Record the free-tier limits shown on each dashboard (Google AI Studio project, OpenRouter account).
- Repeat the checks on a real SWE-rebench tuning task through Harbor, not a held-out id.
