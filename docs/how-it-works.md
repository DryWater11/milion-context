# How billion-context works, and how milion-context uses it

milion-context uses the compression engine [`acp-kernel`](https://github.com/ranxianglei/billion-context/tree/v0.1.219/kernel)
from [billion-context](https://github.com/ranxianglei/billion-context), copied unmodified at v0.1.219. This page explains the
theory in billion-context's
[paper](https://github.com/ranxianglei/billion-context/blob/v0.1.219/paper/model-driven-incremental-hierarchical-compression-training-free-multi-generational-context-management-for-long-lived-coding-agents.md)
(preprint v0.2, 2026-09-07) and how the code we run carries it out. Where the two disagree, trust the code.

## 1. The problem

An agent resends its whole history with every request, so a long session gets expensive, less reliable, and finally
too big. The paper's objections to the usual answers:

| Approach | Weakness |
|---|---|
| Drop old messages | They are gone |
| Auto-compact everything at a limit | Old content is summarized again each round. If 40–60% survives a round, only 3–13% is left after four |
| External memory or search | Keeps facts, loses the thread of the work |

## 2. The idea

The paper argues that a window of 200K tokens or less is enough for sessions lasting months, if it is organized like this:

```
[system + tools] [first user message] [summaries of old work] [recent messages, word for word]
```

- **Compress only what's new.** Each stretch of raw history is summarized once, so old summaries aren't rewritten every round.
- **Let the model decide.** It knows what the task still needs, so it picks the ranges, writes the summaries and may
  refuse. The test is "Is this content still needed by the current task step?"

Summaries can be merged into tier 2, and those into tier 3. The paper compares this to an LSM tree, a database
structure that merges small pieces into larger ones.

## 3. What happens on each request

1. **Claude Code sends its full history.** It never sees a fold.
2. **Each message gets a reference** such as `m00042`. It is tied to the message's content, so it stays the same between requests.
3. **Saved folds are applied again.** Covered messages are replaced by their summary.
4. **The proxy adds** instructions, four tools (`compress`, `decompress`, `search_context`, `acp_status`) and sometimes a nudge.
5. **If the model calls `compress`**, the proxy handles it:
   - It checks the range, keeps protected messages, and rejects a fold that saves nothing.
   - It saves the result, then sends the shorter history upstream within the same reply.
   - The user only sees the `[ACP]` line.

The originals aren't lost: `search_context` finds details, and `decompress` brings back a copy.

The kernel (`vendor/acp-kernel`) does the range logic, tiers and nudge decisions, and never calls a model. `src/engine/` and
`src/loop.ts` handle requests, streaming and saving. The design is in [compression.md](../memory/arch/compression.md).

## 4. When the model is nudged

With the default settings (256K window, 85% maximum, 97% emergency, 60K growth):

| Context size | What happens |
|---|---|
| Below 80% | A nudge needs about 60K tokens of foldable content, plus growth since the last one |
| 80% (~205K) | The proxy also adds pressure nudges, with limits on repeats |
| 85% (~218K) | The kernel targets whichever tier can free the most |
| 95% (~243K) | Last resort: the kernel can cut long content |
| 97% (~248K) | Nudges are labeled as an emergency |

The model can also fold without a nudge. In the paper's logs, 23 of 103 folds happened that way.

## 5. What a fold costs

The API caches the unchanged start of a request, and cached tokens are cheap. A fold changes the middle, so everything
after it must be cached again:

- **One-time cost:** re-caching what follows the fold, plus writing the summary
- **Saving per request:** (tokens removed − summary tokens) × cache-read price
- **Payback:** one-time cost ÷ saving per request

For example, a fold removes 50K tokens, its summary is 3K, and 100K must be cached again. If a cache write costs 1.25×,
a read 0.1× and output 5× the input price, it pays back after about 27 requests. Newer models read the cache for less (Opus 5.6: 0.05×), so a fold takes about
twice as many requests there. That's why the instructions prefer a few
large folds. The exact formula is `computeFoldEconomics` in `vendor/acp-kernel/src/cache-report.ts`.

## 6. How strong is the evidence?

- **Real use:** 4,843 sessions and 174,327 calls over 4.5 months. The longest had 12,049 calls at about 126K tokens on
  average. The median fold shrank its content 7.9×. But this is one expert user, and answer quality wasn't measured.
- **Small experiments:** in one workload, billed tokens fell 50% against dropping old messages, with similar quality
  (81.6% vs 80.9%). With a tiny 16K window, plain compaction was cheaper.
- **Benchmark in the repo, labeled third-party** (v0.1.202): on LongMemEval-S it scored 79.2%, against 83.2% with the full
  history, at 71% lower cost. Exact recall was weak: 27% vs 69%.
- **The "28.6 billion tokens" capacity is a simulation** with optimistic compression. At the measured median rate it's
  about 5.6 billion.

The paper is a preprint by the tool's author, not peer reviewed, and its main evaluation is still only planned.

## 7. Where the paper and the code differ

- **Cache:** the paper says folding never invalidates the cached prefix. The kernel's own prompt says every fold does, from
  that point on.
- **Restoring:** the paper says `decompress` makes the originals active again. Ours returns a copy and the block stays folded.
- **Recent messages:** the paper protects 5; the kernel default is 3 messages and 5,000 tokens.

## 8. In practice

One real session folded about 320K tokens in 36 compressions. Its 32 first-level summaries were merged into 4, so 510
messages became about 7,500 characters. That is the strength and the risk: the thread survives, but exact details may need
a search or restore. The paper found that models never restored anything on their own, though it worked 6 out of 6 times
when they were told to. If an exact old detail matters, tell the model to look it up.
