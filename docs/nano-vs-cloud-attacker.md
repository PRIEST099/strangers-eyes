# Why the attacker runs in the cloud: Nano as the attacker (Nov 28, D-193)

**Question (pre-registered in the private protocol before any harness code or run).** Could the whole check run on the device? If Gemini Nano plays the stranger on the same covered copies the cloud attacked, does it find what the cloud finds?

**Method.**
- **The copies:** the 36 covered copies saved in the held-out test ([covered-copy-attack.md](covered-copy-attack.md#held-out-test-the-double-check-on-40-photos-d-189-d-192)). The 4 photos with no saved copy are skipped.
- **The model:** Gemini Nano in Chrome on this Mac (M1, 8 GB), through Firebase AI Logic in only-on-device mode. The harness counted every request to an AI host and would have stopped on the first one; there were none.
- **The prompt:** the same attacker prompt and output schema the cloud attacker uses, with no tools.
- **The run:** one run per copy, 120 s limit, nothing retried.
- **The scoring:** the closest guess's distance band to the made-up Home pin, worked out in code exactly as for the cloud.

| | Nano on the device | Cloud attacker (`gemini-3.5-flash-lite`) |
|---|---|---|
| Copies attacked | 36 | 36 |
| Answered within 120 s | 5 (median 81 s) | 36 (median about 8 s) |
| Timed out at 120 s | 31 | 0 |
| Placed within 5 km of Home | 0 | 3 |
| Attack calls to an AI service | 0 | 36 |

- **A device-only checker would have caught none of the copies the cloud placed:** 0 of 3. On two of them Nano ran out of time; on the third it answered, but its guess was far outside even the country band.
- **By group:** held-out, Nano placed 0 and the cloud 1 (Nano answered 5 of 29); reused photos, Nano 0 and the cloud 2 (Nano answered 0 of 7).
- **On this hardware, the on-device model can't play a capable stranger.** It is slow, and the 5 answers it gave placed nothing within 5 km. That is why the split is the way it is:
  - the strong attacker runs in the cloud and only ever sees the covered copy;
  - the private steps run on the device: checking the guess against the vault, and reading the original photo.
- **What it doesn't show:** this is one Mac with 8 GB of memory and one version of Nano. A faster device or a later on-device model may do better. It is one run per copy.

Raw log: private (`raw/bench-nanoattacker-places-2026-11-28T16-30-13.json`).
