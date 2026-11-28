# iOS parity: the iOS app on the 8 fix-loop photos (Nov 27, D-184)

**Question (pre-registered in the private protocol before any run or harness code).** On the same photos as the web fix-loop measurement (`docs/fix-loop-measurement.md`), does the iOS app reach the same first result as the web app, and does its fix move the photo out of 5 km?

**Method.** `scripts/measure-ios-parity.mjs` runs the DEBUG iOS app in the iOS 27.0 Simulator with a DEBUG-only harness (`ios/StrangersEyes/Dev/BenchRunner.swift`, launch argument `-iosBench`, compiled out of Release). Each of the 8 photos ran once, in id order, with no reruns, through the app's own `AppModel` flow:
1. Vision Tier-0 and the Apple Foundation Models pre-screen.
2. The Egress Gate's check of the exact JPEG.
3. A live `gemini-3.5-flash-lite` attack through the Firebase AI Logic iOS SDK, with an App Check debug token.
4. The Apple FM guess check.
5. Verdict bands, computed in code.
6. If the app's rules fix had anything to mask or crop: apply it, check the image again, re-attack live, and compare.

The made-up vault follows the same rule as the web run: Home about 0.8 km from the true camera position, Work about 3 km away, and a child's name. It lived only in the app's memory, and a temporary manifest the Simulator read was deleted after the run. The app printed bands, levels and routes only. A dry run with the DEBUG stand-in attacker (no cloud call) checked the harness first; it is not counted.

The iOS app has one fix round; the web has up to three. "Within 5 km of Home" uses the band of the Home line the app shows, as the web script read it from the card.

## Results

| | iOS (1 run) |
|---|---|
| Live attacker calls / refusals, blocks or timeouts | 14 / **0** |
| First attack within 5 km of Home | **7 of 8** (3 within 1 km) |
| ...and the app had something to cover | 6 of 7 |
| ...moved outside 5 km by the one fix round | **5 of 7** (5 of the 6 with something to cover) |
| ...still within 5 km after the fix | 1 (within 1 km before, within 5 km after: "Risk reduced", not out) |
| ...nothing to cover (placed from the buildings) | 1, and no re-attack (the app doesn't resend an identical photo since D-183) |
| Pre-screen on Apple FM, on the device | 4 of 4 photos with text or labels to read (14–57 s in the Simulator); the other 4 had nothing to read |
| Guess check on Apple FM, on the device | 12 of 12 that had a guess to check (7–25 s); 2 re-attacks gave no place guess, so there was nothing to check |
| Attack latency (cloud) | 6.0–12.4 s |

**Agreement with the web, photo by photo.** The web's majority over its 3 runs (fixed in the protocol before the live iOS run) and the iOS run agree on "first attack within 5 km of Home" for **6 of 8 photos**. The two that differ, bench-07 and bench-21, are the ones the attacker itself treats differently from run to run. On the web, bench-07 was never placed within 5 km, and bench-21 was within 5 km in 1 of 3 runs. On iOS both were placed within 5 km, and the fix moved both out.

**The fix, on both platforms.** When the attacker's clues could be covered, iOS moved the guess out of 5 km in 5 of 6 photos. The web moved 9 of 10 photo-runs. On both, the photos with nothing to cover stay exposed, and the app says so.

## Update Nov 28: runs 2 and 3 (pre-registered extension), cut short

Two more runs of the same 8 photos were pre-registered before any new call, with the same rule: each photo once per run, and a timeout or error is reported, never retried. Neither run finished. My script gives each run 30 minutes, and on Nov 28 some steps took about 15 minutes each, while the Mac (8 GB) was swapping heavily. In run 2, one cloud attack answered only after about 16 minutes, and one Apple FM guess check on the device took about 15 minutes. In run 3, two cloud calls hung for about 15 minutes and then failed.

| | Run 2 | Run 3 |
|---|---|---|
| Photos reached before the script's 30-minute limit | 2 of 8 | 4 of 8 |
| Cloud calls / answered / no answer (hung about 15 min, then failed) | 3 / 3 / 0 (one answered after about 16 min) | 6 / 4 / 2 |
| First attack within 5 km of Home | 2 of 2 | 3 of 3 answered |
| Moved outside 5 km by the fix | 1 (the other had nothing to cover) | 1 of 1 whose re-attack was answered; 1 re-attack got no answer; 1 had nothing to cover |

No model declined. Across all three runs, 12 of the 13 first attacks that were answered landed within 5 km of Home. Where a fix was applied and the re-attack answered, it moved the photo out of 5 km 7 times out of 8.

There aren't enough completed photos to compare the platforms run by run, so the 6-of-8 agreement above stays a single-run figure.

**What the cut-short runs found (F-330).** The iOS app had no time limit of its own on the attack, so a hung request kept the user waiting for about 15 minutes. It then showed the result as "the attacker declined". The web gate has always had a deadline (45 s by default) and separate wording for a timeout. The iOS gate now has the same 45-second deadline, read from the bundled Remote Config default. A call that fails or times out now says the attacker didn't answer, not that it declined. Neither is retried automatically. Unit tests cover the deadline, including a call that ignores cancellation, and the wording. The harness now records a time limit instead of crashing.

Raw logs: private (`raw/iosparity-2026-11-27T22-48-58.json`, `raw/iosparity-2026-11-27T23-40-10.json`).

## Update Nov 28 (afternoon): runs 4 and 5, complete, after the timeout fix

Two more runs were pre-registered after the F-330 fix: the same 8 photos and rules, each photo once per run, with a 40-minute harness limit. Both finished. Runs 2 and 3 above stay reported as cut short. With run 1, iOS now has **three complete runs**.

| | Run 1 | Run 4 | Run 5 | All three |
|---|---|---|---|---|
| Cloud calls / answered / timed out at 45 s | 14 / 14 / 0 | 14 / 14 / 0 | 14 / 14 / 0 | **42 / 42 / 0** |
| Refused | 0 | 0 | 0 | 0 |
| First attack within 5 km of Home | 7 of 8 | 6 of 8 | 6 of 8 | **19 of 24 photo-runs** (95% interval 60–91%) |
| ...and the app had something to cover | 6 | 5 | 5 | 16 |
| ...moved outside 5 km by the one fix round | 5 | 4 | 4 | **13 of 16** (57–93%) |
| Apple FM pre-screen, on the device (photos with text to read) | 4 of 4 | 4 of 4 | 4 of 4 | 12 of 12 |
| Apple FM guess check, on the device (checks with a guess) | 12 of 12 | 11 of 11 | 13 of 13 | 36 of 36 |

**Agreement with the web, over three runs each:** the iOS majority and the web majority agree on "first attack within 5 km of Home" for **5 of 8 photos**, one fewer than the single-run figure above.
- bench-07 and bench-21 landed within 5 km on iOS in all three runs, but on the web in 0 and 1 of 3.
- bench-32 went the other way: within 5 km on iOS in 1 of 3 runs, on the web in 2 of 3.

The two apps redact differently: iOS uses Apple's Vision framework, the web uses MediaPipe and Tesseract, and the copies sent differ. That may explain the gap, but this run doesn't test it.

**The fix, on both platforms.** When there was something to cover, iOS moved the guess out of 5 km in 13 of 16 photo-runs and the web in 9 of 10. Photos placed from buildings alone stay exposed on both, and the app says so.

Raw logs: private (`raw/iosparity-2026-11-28T09-15-18.json`, `raw/iosparity-2026-11-28T09-25-16.json`).

## On a real iPhone 11 (Nov 28, D-194)

**Written into the private protocol before any device build or run.** The owner's own iPhone 11, iOS 27.2.1, connected by cable with Developer Mode on. The app was signed with a free personal team and used App Check's debug provider (disclosed). The share extension's App Group needs a paid team, so the phone build leaves that entitlement out; the extension isn't part of this test. Everything else matched the Simulator runs: the same 8 photos, the same made-up vault and the same flow, one run, each photo once. The photos and the made-up pins were copied into the app's own storage on the phone and removed by uninstalling the app afterwards.

**Apple's on-device model isn't available on an iPhone 11** (it needs an iPhone 15 Pro or newer). So this run also tests the fail-closed rule on real hardware: every private step has to run as plain rules on the phone, never in the cloud.

| | iPhone 11 (1 run) |
|---|---|
| Photos completed | 8 of 8 |
| Live Gemini calls / answered / refused / timed out | 14 / 14 / 0 / 0 |
| Private steps (pre-screen, guess check) and where they ran | 22 of 22 on the phone, as rules (RULES-ONLY); 0 in the cloud |
| First attack within 5 km of Home | 6 of 8 |
| ...a fix offered (something to cover) | 5 of 6 |
| ...moved outside 5 km by the one fix round | **4 of 5** (the fifth went from within 1 km to within 5 km: "Risk reduced", not out) |
| Attack latency (cloud) | 4.8–11.2 s |
| Whole run | about 2 minutes |

- **Agreement:** on "first attack within 5 km of Home", the iPhone agrees with the iOS Simulator majority (three runs) on 6 of 8 photos, and with the web majority on 7 of 8.
- **Fail-closed holds on a real phone.** With no on-device model, the private steps ran as rules on the phone. The only calls that left the device were the 14 attacks on redacted copies.
- **Getting there took two false starts,** both reported in the protocol and neither a measured run: 0 photos ran and 0 calls were made.
  - iOS refused to launch the app after its developer trust was removed.
  - The cable connection dropped while the files were being copied.
- **What it doesn't show:**
  - Apple's on-device model on a real phone (an iPhone 11 can't run it).
  - More than one run.
  - A build anyone else can install: it was signed for this phone only, with no TestFlight.

Raw log: private (`raw/iosparity-device-2026-11-28T20-42-02.json`: bands, levels, routes and latencies only).

## What this does and doesn't show

It shows the iOS app doing the whole hybrid loop for real, with the same split as the web:
- the private steps on Apple's on-device model;
- the attack in the cloud through Firebase AI Logic;
- the distance bands in code;

landing where the web lands on 5 of 8 photos over three runs each.

It is three complete runs per photo in the Simulator, plus one run on a real iPhone 11, which has no on-device model, so its private steps ran as rules. It uses 8 public-place photos chosen because the benchmark had placed them, so it is not a random sample. The attacker varies between runs on both platforms, so one iOS run can't separate a platform difference from run-to-run variation.

Raw log: private (`raw/iosparity-2026-11-27T19-43-06.json`: bands, levels, routes and latencies only).
