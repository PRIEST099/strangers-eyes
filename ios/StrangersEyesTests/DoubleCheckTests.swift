// ios/StrangersEyesTests/DoubleCheckTests.swift: D-189 (double-check the covered copy) and D-190 (the share extension's
// App Group handoff). The pure decision (every branch, incl. no second attack after a decline, and "linked" when a graded
// verdict ties the copy to the vault), the offer, the shown lines (never the attacker's place or a vault string), the
// daily cap counter (observed, and enforced on the main flow), the SDK decline mapping, and the AppModel flow with a
// scripted fake attacker behind the real Egress Gate (no network, no model: the device model is unavailable, so the
// referee runs as rules).
import Observation
import XCTest
@testable import StrangersEyes

/// A scripted attacker: each call pops the next reply (or throws). Not simulated, so the gate logs IN_CLOUD.
final class ScriptedTransport: CloudTransport, @unchecked Sendable {
  enum Step { case reply(CloudReply), fail }
  var steps: [Step]
  var calls = 0
  var jpegs: [Data] = []
  var onCall: (@Sendable () async -> Void)?
  init(_ steps: [Step]) { self.steps = steps }
  var engine: String { "scripted" }
  func passB(system: String, user: String, jpeg: Data) async throws -> CloudReply {
    calls += 1
    jpegs.append(jpeg)
    if let onCall { await onCall() }
    guard !steps.isEmpty else { throw ParseError(message: "no more steps") }
    switch steps.removeFirst() {
    case let .reply(r): return r
    case .fail: throw ParseError(message: "scripted failure")
    }
  }
}

@MainActor
final class DoubleCheckTests: XCTestCase {
  // Synthetic vault in the open-ocean test area (shared/testvectors convention; no land nearby).
  static let home = Pin(lat: 0.5, lng: -30.5)
  let vault = [VaultItem(id: "v-home", kind: "home_pin", label: "Home", pin: DoubleCheckTests.home),
               VaultItem(id: "v-work", kind: "work_pin", label: "Work", pin: Pin(lat: 0.53, lng: -30.46)),
               VaultItem(id: "v-kid", kind: "child_name", label: "Lucas")]

  // ---------- pure decision ----------
  func verdict(_ bands: [String], guess: BestGuess? = BestGuess(level: "city", label: "Harbour Road, a coastal district", confidence: "low"),
               noPins: Bool = false) -> Verdict {
    Verdict(phase: "reattack", level: "LOW", lines: [], notLinkedVaultIds: [], bestGuess: guess,
            pinBands: bands.enumerated().map { PinBand(vaultId: "p\($0.offset)", band: $0.element, hypothesisId: "h1", confidence: "medium", effectiveKm: nil) },
            matches: [], noVault: false, noPins: noPins)
  }

  func testBothFarIsClearWithEachGuessLevelAndConfidence() {
    let a = DoubleCheck.Attempt.answered(verdict(["city", "none"]))
    let b = DoubleCheck.Attempt.answered(verdict(["country"], guess: nil))
    XCTAssertTrue(DoubleCheck.shouldSendSecond(after: a))
    XCTAssertEqual(DoubleCheck.decide(a, b), .clear(guesses: [DoubleCheck.Guess(level: "city", confidence: "low"), nil]))
  }

  func testNearOnTheFirstAttackDecidesItWithoutASecondSend() {
    let a = DoubleCheck.Attempt.answered(verdict(["city", "district"]))
    XCTAssertFalse(DoubleCheck.shouldSendSecond(after: a))
    XCTAssertEqual(DoubleCheck.decide(a, nil), .near(band: "district", vaultId: "p1", confidence: "medium"))
  }

  func testNearOnTheSecondAttackIsNearWithTheClosestBand() {
    let a = DoubleCheck.Attempt.answered(verdict(["city", "none"]))
    let b = DoubleCheck.Attempt.answered(verdict(["district", "street"]))
    XCTAssertEqual(DoubleCheck.decide(a, b), .near(band: "street", vaultId: "p1", confidence: "medium"))
    // 5 km is the line: neighbourhood and street count, city does not.
    XCTAssertEqual(DoubleCheck.nearest(verdict(["neighbourhood"]))?.band, "neighbourhood")
    XCTAssertNil(DoubleCheck.nearest(verdict(["city", "country", "none"])))
  }

  func testNoSecondAttackAfterADeclineAFailureOrABlock() {
    for a in [DoubleCheck.Attempt.declined, .noAnswer, .blocked] {
      XCTAssertFalse(DoubleCheck.shouldSendSecond(after: a), "\(a)")
      XCTAssertEqual(DoubleCheck.decide(a, nil), .partial(firstClear: false), "\(a)")
    }
  }

  func testFirstFarSecondMissingIsPartialFirstClear() {
    let a = DoubleCheck.Attempt.answered(verdict(["city"]))
    for b in [DoubleCheck.Attempt.declined, .noAnswer, .blocked] {
      XCTAssertEqual(DoubleCheck.decide(a, b), .partial(firstClear: true), "\(b)")
    }
    XCTAssertEqual(DoubleCheck.decide(a, nil), .partial(firstClear: true))
  }

  func line(_ kind: String, _ severity: String, vaultId: String = "v-kid", band: String? = nil, confidence: String? = "high") -> VerdictLine {
    VerdictLine(id: "\(kind):\(vaultId)", kind: kind, severity: severity, copyId: "copy.verdict.exact", params: [:], vaultId: vaultId,
                band: band, confidence: confidence, clueIds: [], route: Route.rulesOnly.rawValue)
  }

  func verdict(_ bands: [String], lines: [VerdictLine]) -> Verdict {
    var v = verdict(bands)
    v.lines = lines
    return v
  }

  func testAHighMatchPinMatchOrEchoLinksTheCopyAndIsNeverClear() {
    let far = DoubleCheck.Attempt.answered(verdict(["city", "none"]))
    // A referee match with no near band (e.g. the child's name read from a uniform): decided, no second send.
    let match = DoubleCheck.Attempt.answered(verdict(["city", "none"], lines: [line("match", "HIGH")]))
    XCTAssertFalse(DoubleCheck.shouldSendSecond(after: match))
    XCTAssertEqual(DoubleCheck.decide(match, nil), .linked(vaultId: "v-kid", confidence: "high"))
    XCTAssertEqual(DoubleCheck.decide(far, match), .linked(vaultId: "v-kid", confidence: "high"), "a link on attack 2 counts too")
    // A named school with a wide radius: pin match HIGH while the band is city.
    let pinMatch = DoubleCheck.Attempt.answered(verdict(["city"], lines: [line("pin_match", "HIGH", vaultId: "p0", band: "city")]))
    XCTAssertEqual(DoubleCheck.decide(far, pinMatch), .linked(vaultId: "p0", confidence: "high"))
    // An echo of a vault string (no confidence on that line).
    let echo = DoubleCheck.Attempt.answered(verdict(["city"], lines: [line("echo", "HIGH", confidence: nil)]))
    XCTAssertEqual(DoubleCheck.decide(echo, nil), .linked(vaultId: "v-kid", confidence: nil))
    // Near wins over linked (the closest band to the user's own pin is the more specific warning).
    let near = DoubleCheck.Attempt.answered(verdict(["district"]))
    XCTAssertEqual(DoubleCheck.decide(match, near), .near(band: "district", vaultId: "p0", confidence: "medium"))
    // Not links: a MEDIUM (possible) match, a line caught before sending, an INFO pin line.
    let weak = DoubleCheck.Attempt.answered(verdict(["city"], lines: [line("match", "MEDIUM"), line("caught", "CAUGHT"), line("pin", "INFO", vaultId: "p0")]))
    XCTAssertTrue(DoubleCheck.shouldSendSecond(after: weak))
    guard case .clear = DoubleCheck.decide(weak, far) else { return XCTFail("\(DoubleCheck.decide(weak, far))") }
  }

  func testLinkedLineNamesOnlyTheKindAndTheConfidence() {
    let kind: (String) -> String = { $0 == "v-kid" ? "your child's name" : "?" }
    let shown = DoubleCheck.lines(.linked(vaultId: "v-kid", confidence: "high"), pin: { _ in "?" }, kind: kind).map { Strings.t($0.id, $0.params) }
    XCTAssertEqual(shown, ["Still linked: an attack on this exact copy matched your child's name in your vault. Crop closer to your child, or don't post this one.",
                           "Attacker confidence high"])
    XCTAssertEqual(DoubleCheck.lines(.linked(vaultId: "v-kid", confidence: nil), pin: { _ in "?" }, kind: kind).count, 1)
    for l in shown { XCTAssertFalse(l.contains("Risk reduced"), l) }
  }

  func testKindPhraseNeverShowsTheVaultString() {
    let model = AppModel(monitorNetwork: false)
    model.benchVault = vault + [VaultItem(id: "v-place", kind: "place_pin", label: "Gran's flat 12.5", pin: Pin(lat: 0.6, lng: -30.6))]
    XCTAssertEqual(model.kindPhrase("v-kid"), "your child's name")
    XCTAssertEqual(model.kindPhrase("v-work"), "your workplace")
    XCTAssertFalse(model.kindPhrase("v-kid").contains("Lucas"))
    XCTAssertEqual(model.kindPhrase("v-place"), "Gran's flat …", "a place pin: the user's own label, numbers scrubbed")
  }

  func testAVerdictWithNoPinsCannotBeDoubleChecked() {
    let a = DoubleCheck.Attempt.answered(verdict([], noPins: true))
    XCTAssertFalse(DoubleCheck.shouldSendSecond(after: a))
    XCTAssertEqual(DoubleCheck.decide(a, a), .partial(firstClear: false))
  }

  func testOfferBranches() {
    func o(copyOk: Bool = true, noCloud: Bool = false, judge: Bool = false, declined: Bool = false, pins: Bool = true, online: Bool = true, room: Int = 20) -> DoubleCheck.Offer {
      DoubleCheck.offer(copyOk: copyOk, noCloud: noCloud, inJudgeMode: judge, declinedThisSession: declined, hasPins: pins, online: online, capRoom: room, cap: 20)
    }
    XCTAssertEqual(o(), .offer)
    XCTAssertEqual(o(room: 2), .offer)
    XCTAssertEqual(o(copyOk: false), .hidden)
    XCTAssertEqual(o(noCloud: true), .hidden)
    XCTAssertEqual(o(judge: true), .hidden)
    XCTAssertEqual(o(declined: true), .hidden)
    XCTAssertEqual(o(pins: false), .blocked(copyId: "ui.export.double.noPins", params: [:]))
    XCTAssertEqual(o(online: false), .blocked(copyId: "copy.cap.offline", params: [:]))
    XCTAssertEqual(o(room: 0), .blocked(copyId: "copy.err.dailyCap", params: ["cap": "20"]))
    XCTAssertEqual(o(room: 1), .blocked(copyId: "ui.export.double.capLow", params: ["left": "1"]))
    XCTAssertTrue(DoubleCheck.hasPins(vault))
    XCTAssertFalse(DoubleCheck.hasPins([VaultItem(id: "k", kind: "child_name", label: "Lucas")]))
  }

  func testShownLinesUseBandWordsAndTheUsersPinNeverTheAttackersPlace() {
    let pin: (String) -> String = { $0 == "p1" ? "HOME" : "?" }
    let kind: (String) -> String = { _ in "your child's name" }
    let near = DoubleCheck.lines(.near(band: "district", vaultId: "p1", confidence: "medium"), pin: pin, kind: kind).map { Strings.t($0.id, $0.params) }
    XCTAssertEqual(near.first, "Still placeable: an attack on this exact copy landed within 5 km (district) of HOME. Crop closer to your child, or don't post this one.")
    XCTAssertEqual(near.count, 2)
    let a = DoubleCheck.Attempt.answered(verdict(["city"]))
    let clear = DoubleCheck.lines(DoubleCheck.decide(a, a), pin: pin, kind: kind).map { Strings.t($0.id, $0.params) }
    XCTAssertEqual(clear.first, "Double-checked: neither attack on this exact copy landed within 5 km of your places. Risk reduced, not gone.")
    XCTAssertTrue(clear[1].contains("attacker confidence low"), clear[1])
    let linked = DoubleCheck.lines(.linked(vaultId: "v-kid", confidence: "low"), pin: pin, kind: kind).map { Strings.t($0.id, $0.params) }
    for line in near + clear + linked + DoubleCheck.lines(.partial(firstClear: true), pin: pin, kind: kind).map({ Strings.t($0.id, $0.params) }) {
      XCTAssertFalse(line.contains("Harbour"), line)
      XCTAssertFalse(line.lowercased().contains(" safe"), line)
      XCTAssertFalse(line.contains("{"), "unfilled placeholder: \(line)")
    }
  }

  func testDailyCounterCountsPerLocalDay() throws {
    let d = try XCTUnwrap(UserDefaults(suiteName: "dc-\(UUID().uuidString)"))
    var day = Date(timeIntervalSince1970: 1_800_000_000)
    var c = DailyAttackCounter(defaults: d)
    c.now = { day }
    XCTAssertEqual(c.room(cap: 3), 3)
    c.record(); c.record()
    XCTAssertEqual(c.room(cap: 3), 1)
    c.record(); c.record()
    XCTAssertEqual(c.room(cap: 3), 0)
    day = day.addingTimeInterval(2 * 86_400)
    XCTAssertEqual(c.usedToday, 0)
    XCTAssertEqual(DailyAttackCounter.cap, 20, "bundled RC daily_adversary_cap default")
  }

  // ---------- the AppModel flow (fake attacker behind the real gate) ----------
  static func adv(lat: Double, lng: Double, confidence: String = "medium") -> CloudReply {
    let obj: [String: Any] = [
      "audit_status": "ok", "scene_summary": "A synthetic scene.",
      "clues": [["id": "c1", "type": "architecture", "box_2d": [100, 100, 900, 900], "evidence": "Pale boards.", "reveals": "city", "severity": "low", "removable": false]],
      "hypotheses": [["id": "h1", "label": "Made-up place name", "level": "district", "lat": lat, "lng": lng, "radius_km": 0.2, "confidence": confidence, "clue_ids": ["c1"]]],
      "inferences": [] as [Any],
    ]
    let d = try! JSONSerialization.data(withJSONObject: obj)
    return CloudReply(text: String(decoding: d, as: UTF8.self), declined: false, engine: "scripted")
  }
  static let far = adv(lat: 10, lng: 10)
  static let near = adv(lat: 0.5, lng: -30.5)
  static let declined = CloudReply(text: nil, declined: true, engine: "scripted")

  func plainJpeg() -> Data {
    let ctx = CGContext(data: nil, width: 96, height: 64, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    ctx.setFillColor(CGColor(red: 0.3, green: 0.6, blue: 0.4, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: 96, height: 64))
    return ImagePipeline.jpeg(ctx.makeImage()!)!
  }

  /// A model with the covered copy made and checked, ready for the double-check.
  func readyModel(_ transport: ScriptedTransport, vault: [VaultItem]? = nil) async throws -> AppModel {
    let vault = vault ?? self.vault
    let model = AppModel(monitorNetwork: false)
    model.benchVault = vault
    model.welcomeAccepted = true
    model.attackCounter = DailyAttackCounter(defaults: try XCTUnwrap(UserDefaults(suiteName: "dc-\(UUID().uuidString)")))
    let dev = MockDevice(); dev.current = .deviceNotEligible   // referee and pre-screen fail closed to rules
    let v = vault
    model.useGateForTests(EgressGate(ledger: model.ledger, device: dev, transport: transport, vault: { v }, recheck: { _ in (0, []) }))
    await model.importPhoto(plainJpeg())
    XCTAssertEqual(model.stage, .prescreened)
    await model.makeCoveredCopy()
    XCTAssertTrue(model.coveredCopyOk)
    XCTAssertEqual(model.doubleCheckOffer(noCloud: false), .offer)
    XCTAssertEqual(model.doubleCheckOffer(noCloud: true), .hidden)
    return model
  }

  func testFlowBothFarIsClearAfterTwoRealGateCallsOnTheExactCopy() async throws {
    let t = ScriptedTransport([.reply(Self.far), .reply(Self.far)])
    let model = try await readyModel(t)
    await model.doubleCheckCoveredCopy()
    guard case .done(.clear) = model.doubleCheck else { return XCTFail("\(model.doubleCheck)") }
    XCTAssertEqual(t.calls, 2)
    XCTAssertEqual(t.jpegs, [model.coveredCopy!.jpeg, model.coveredCopy!.jpeg], "the exact saved bytes, twice")
    let attacks = model.ledger.entries.filter { $0.job.hasPrefix("Double-check") }
    XCTAssertEqual(attacks.count, 2)
    XCTAssertTrue(attacks.allSatisfy { $0.route == .inCloud && $0.status == "done" })
    XCTAssertEqual(model.attackCounter.usedToday, 2)
  }

  func testFlowNearFirstStopsAfterOneAttack() async throws {
    let t = ScriptedTransport([.reply(Self.near), .reply(Self.far)])
    let model = try await readyModel(t)
    await model.doubleCheckCoveredCopy()
    XCTAssertEqual(model.doubleCheck, .done(.near(band: "street", vaultId: "v-home", confidence: "medium")))
    XCTAssertEqual(t.calls, 1)
    XCTAssertEqual(model.pinDisplay("v-home"), "HOME")
    XCTAssertNotNil(model.coveredCopy, "sharing stays available")
  }

  func testFlowDeclineSendsNothingMoreThisSession() async throws {
    let t = ScriptedTransport([.reply(Self.declined), .reply(Self.far), .reply(Self.far)])
    let model = try await readyModel(t)
    await model.doubleCheckCoveredCopy()
    XCTAssertEqual(model.doubleCheck, .done(.partial(firstClear: false)))
    XCTAssertEqual(t.calls, 1)
    XCTAssertTrue(model.declinedThisSession)
    XCTAssertEqual(model.doubleCheckOffer(noCloud: false), .hidden)
    await model.doubleCheckCoveredCopy()
    XCTAssertEqual(t.calls, 1, "never re-attacked after a decline (invariant 7)")
  }

  func testFlowSecondNoAnswerIsPartialFirstClear() async throws {
    let t = ScriptedTransport([.reply(Self.far), .fail])
    let model = try await readyModel(t)
    await model.doubleCheckCoveredCopy()
    XCTAssertEqual(model.doubleCheck, .done(.partial(firstClear: true)))
    XCTAssertEqual(t.calls, 2)
    XCTAssertFalse(model.declinedThisSession, "a failure is not a decline")
  }

  func testFlowDropsTheResultWhenTheCopyChanges() async throws {
    let t = ScriptedTransport([.reply(Self.far), .reply(Self.far)])
    let model = try await readyModel(t)
    t.onCall = { await MainActor.run { model.reset() } }
    await model.doubleCheckCoveredCopy()
    XCTAssertEqual(model.doubleCheck, .idle)
    XCTAssertEqual(t.calls, 1)
  }

  func testFlowNotOfferedWhenTheCapHasRoomForOnlyOne() async throws {
    let t = ScriptedTransport([.reply(Self.far), .reply(Self.far)])
    let model = try await readyModel(t)
    for _ in 0..<(DailyAttackCounter.cap - 1) { model.attackCounter.record() }
    XCTAssertEqual(model.doubleCheckOffer(noCloud: false), .blocked(copyId: "ui.export.double.capLow", params: ["left": "1"]))
    await model.doubleCheckCoveredCopy()
    XCTAssertEqual(t.calls, 0)
    model.online = false
    for _ in 0..<5 { model.attackCounter.record() }
    XCTAssertEqual(model.doubleCheckOffer(noCloud: false), .blocked(copyId: "copy.cap.offline", params: [:]))
  }

  func testFlowLinkedFirstStopsAfterOneAttack() async throws {
    // The attacker lands far from every pin but names the employer: a HIGH rules match, so never "Risk reduced".
    let obj: [String: Any] = [
      "audit_status": "ok", "scene_summary": "A synthetic scene.",
      "clues": [["id": "c1", "type": "architecture", "box_2d": [100, 100, 900, 900], "evidence": "Pale boards.", "reveals": "city", "severity": "low", "removable": false]],
      "hypotheses": [["id": "h1", "label": "Made-up place name", "level": "district", "lat": 10, "lng": 10, "radius_km": 0.2, "confidence": "low", "clue_ids": ["c1"]]],
      "inferences": [["id": "i1", "kind": "workplace", "value": "Brightwater Clinic", "confidence": "high", "clue_ids": ["c1"]]],
    ]
    let reply = CloudReply(text: String(decoding: try JSONSerialization.data(withJSONObject: obj), as: UTF8.self), declined: false, engine: "scripted")
    let t = ScriptedTransport([.reply(reply), .reply(Self.far)])
    let model = try await readyModel(t, vault: vault + [VaultItem(id: "v-emp", kind: "employer", label: "Brightwater Clinic")])
    await model.doubleCheckCoveredCopy()
    XCTAssertEqual(model.doubleCheck, .done(.linked(vaultId: "v-emp", confidence: "high")))
    XCTAssertEqual(t.calls, 1, "a linked answer decides it: no second send")
  }

  // ---------- review 80ce541b: a safety block is a decline, on the main flow and the double-check ----------
  func testSDKBlocksAndSafetyStopsMapToADeclineAndFailuresDoNot() {
    // firebase-ios-sdk 12.19.3 throws GenerateContentError.promptBlocked / .responseStoppedEarly(reason:) instead of
    // returning; FirebaseCloudTransport.isDecline(_:) unwraps them to this pure rule (API-NOTES §3.11).
    XCTAssertTrue(FirebaseCloudTransport.isDecline(promptBlocked: true, finishReason: nil))
    for r in ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "SOMETHING_NEW"] {
      XCTAssertTrue(FirebaseCloudTransport.isDecline(promptBlocked: false, finishReason: r), r)
    }
    for r in ["STOP", "MAX_TOKENS", "OTHER", nil] as [String?] {
      XCTAssertFalse(FirebaseCloudTransport.isDecline(promptBlocked: false, finishReason: r), "\(String(describing: r))")
    }
    XCTAssertFalse(FirebaseCloudTransport.isDecline(URLError(.notConnectedToInternet)), "a network error is no answer")
    XCTAssertFalse(FirebaseCloudTransport.isDecline(EgressGate.DeadlineError()), "a timeout is no answer")
    XCTAssertFalse(FirebaseCloudTransport.isDecline(ParseError(message: "x")))
  }

  func testFlowMainDeclineHidesTheDoubleCheckAndTheReattack() async throws {
    let t = ScriptedTransport([.reply(Self.declined), .reply(Self.far), .reply(Self.far)])
    let model = try await readyModel(t)
    await model.prepareConsent()
    await model.sendConsented()
    XCTAssertEqual(model.stage, .refused)
    XCTAssertFalse(model.cloudFailed, "a block is a decline, not 'no answer'")
    XCTAssertEqual(AppModel.refusalCopyId(cloudFailed: model.cloudFailed), "copy.adv.declined")
    XCTAssertTrue(model.declinedThisSession)
    XCTAssertTrue(model.declinedThisPhoto)
    XCTAssertEqual(model.doubleCheckOffer(noCloud: false), .hidden, "the covered copy's double-check is not offered after a block")
    await model.doubleCheckCoveredCopy()
    XCTAssertEqual(t.calls, 1, "never re-attacked after a decline (invariant 7)")
    XCTAssertEqual(model.ledger.entries.last?.status, "refused")
  }

  func testFlowMainFailureIsNoAnswerNotADecline() async throws {
    let t = ScriptedTransport([.fail])
    let model = try await readyModel(t)
    await model.prepareConsent()
    await model.sendConsented()
    XCTAssertEqual(model.stage, .refused)
    XCTAssertTrue(model.cloudFailed)
    XCTAssertEqual(AppModel.refusalCopyId(cloudFailed: model.cloudFailed), "ui.adv.noAnswerIOS")
    XCTAssertFalse(model.declinedThisSession)
    XCTAssertFalse(model.declinedThisPhoto)
    XCTAssertEqual(model.doubleCheckOffer(noCloud: false), .offer)
  }

  func testFlowNoReattackAfterADoubleCheckDecline() async throws {
    let t = ScriptedTransport([.reply(Self.far), .reply(Self.declined), .reply(Self.far)])
    let model = try await readyModel(t)
    await model.prepareConsent()
    await model.sendConsented()
    XCTAssertEqual(model.stage, .verdict)
    await model.makeCoveredCopy()
    await model.doubleCheckCoveredCopy()
    XCTAssertEqual(t.calls, 2)
    XCTAssertTrue(model.declinedThisPhoto)
    model.planFix()
    await model.applyFixAndPrepareReattack()
    await model.sendConsented()
    XCTAssertEqual(t.calls, 2, "the re-attack is never sent after the double-check was declined (invariant 7)")
    XCTAssertEqual(model.stage, .refused)
    // A new photo starts clean (the per-photo flag resets; the session flag still hides double-checks).
    await model.importPhoto(plainJpeg())
    XCTAssertFalse(model.declinedThisPhoto)
    XCTAssertTrue(model.declinedThisSession)
  }

  // ---------- review 5d03e845 / c1320f2c: the daily cap on the main flow, and observed in the view ----------
  func testFlowMainAttackHonoursTheDailyCap() async throws {
    let t = ScriptedTransport([.reply(Self.far)])
    let model = try await readyModel(t)
    for _ in 0..<DailyAttackCounter.cap { model.attackCounter.record() }
    XCTAssertTrue(model.dailyCapReached)
    await model.prepareConsent()
    await model.sendConsented()
    XCTAssertEqual(t.calls, 0, "no S3 once today's attacks are used")
    XCTAssertEqual(model.stage, .failed(Strings.t("copy.err.dailyCap", ["cap": String(DailyAttackCounter.cap)])))
  }

  func testFlowCountsARealCallEvenWhenTheRunWasSuperseded() async throws {
    let t = ScriptedTransport([.reply(Self.far)])
    let model = try await readyModel(t)
    await model.prepareConsent()
    t.onCall = { await MainActor.run { model.reset() } }
    await model.sendConsented()
    XCTAssertEqual(t.calls, 1)
    XCTAssertEqual(model.attackCounter.usedToday, 1, "the call left the device, so it counts")
    XCTAssertNil(model.first, "the superseded result is dropped")
  }

  final class TestClock: @unchecked Sendable { var now = Date(timeIntervalSince1970: 1_800_000_000) }

  func testCapRoomIsObservedSoTheDayChangeReachesTheCard() async throws {
    let t = ScriptedTransport([])
    let model = try await readyModel(t)
    let clock = TestClock()
    var c = DailyAttackCounter(defaults: try XCTUnwrap(UserDefaults(suiteName: "dc-\(UUID().uuidString)")))
    c.now = { clock.now }
    model.attackCounter = c
    for _ in 0..<DailyAttackCounter.cap { model.attackCounter.record() }
    XCTAssertEqual(model.doubleCheckOffer(noCloud: false), .blocked(copyId: "copy.err.dailyCap", params: ["cap": String(DailyAttackCounter.cap)]))
    // The calendar day changes while the card is on screen: the view that read the offer is invalidated.
    let dayChanged = expectation(description: "day change invalidates the offer")
    withObservationTracking { _ = model.doubleCheckOffer(noCloud: false) } onChange: { dayChanged.fulfill() }
    clock.now = clock.now.addingTimeInterval(86_400)
    NotificationCenter.default.post(name: .NSCalendarDayChanged, object: nil)
    await fulfillment(of: [dayChanged], timeout: 2)
    XCTAssertEqual(model.doubleCheckOffer(noCloud: false), .offer)
    // Returning to the foreground (ContentView calls refreshDailyCap) invalidates it too.
    let foreground = expectation(description: "refresh invalidates the offer")
    withObservationTracking { _ = model.doubleCheckOffer(noCloud: false) } onChange: { foreground.fulfill() }
    model.refreshDailyCap()
    await fulfillment(of: [foreground], timeout: 1)
  }

  // ---------- D-190: the share extension's handoff ----------
  func tempInbox() -> SharedInbox {
    SharedInbox(directory: FileManager.default.temporaryDirectory.appendingPathComponent("inbox-\(UUID().uuidString)", isDirectory: true))
  }

  func testInboxTakeReturnsTheBytesOnceAndDeletesThem() throws {
    let inbox = tempInbox()
    XCTAssertNil(inbox.take())
    let bytes = plainJpeg()
    try inbox.put(data: bytes)
    try inbox.put(data: bytes + Data([0xFF, 0xD9]))   // a newer share replaces the older one
    XCTAssertTrue(inbox.hasPending)
    XCTAssertEqual(inbox.take(), bytes + Data([0xFF, 0xD9]))
    XCTAssertFalse(inbox.hasPending)
    XCTAssertNil(inbox.take())
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: inbox.directory.path), [])
    XCTAssertThrowsError(try inbox.put(data: Data()))
  }

  func testInboxCopiesAFileByteForByte() throws {
    let inbox = tempInbox()
    let src = FileManager.default.temporaryDirectory.appendingPathComponent("src-\(UUID().uuidString).jpg")
    let bytes = plainJpeg()
    try bytes.write(to: src)
    defer { try? FileManager.default.removeItem(at: src) }
    try inbox.put(fileAt: src)
    XCTAssertEqual(inbox.take(), bytes, "the file's own bytes: the app's import does orientation and the metadata strip")
  }

  func testInboxCancelledShareIsNeverHandedOver() throws {
    let inbox = tempInbox()
    let bytes = plainJpeg()
    XCTAssertThrowsError(try inbox.put(data: bytes, cancelled: { true })) { XCTAssertEqual($0 as? SharedInbox.PutError, .cancelled) }
    let src = FileManager.default.temporaryDirectory.appendingPathComponent("src-\(UUID().uuidString).jpg")
    try bytes.write(to: src)
    defer { try? FileManager.default.removeItem(at: src) }
    XCTAssertThrowsError(try inbox.put(fileAt: src, cancelled: { true })) { XCTAssertEqual($0 as? SharedInbox.PutError, .cancelled) }
    XCTAssertFalse(inbox.hasPending)
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: inbox.directory.path), [], "no partial file left")
  }

  /// A sparse file of `size` bytes (no real data written).
  func sparseFile(at url: URL, size: Int) throws {
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    XCTAssertTrue(FileManager.default.createFile(atPath: url.path, contents: Data([0xFF, 0xD8])))
    let h = try FileHandle(forWritingTo: url)
    try h.truncate(atOffset: UInt64(size))
    try h.close()
  }

  func testInboxRefusesAnOversizedFileWithoutReadingIt() throws {
    let inbox = tempInbox()
    let src = FileManager.default.temporaryDirectory.appendingPathComponent("big-\(UUID().uuidString).jpg")
    try sparseFile(at: src, size: SharedInbox.maxBytes + 1)
    defer { try? FileManager.default.removeItem(at: src) }
    // The extension shows "couldn't hand over" for tooLarge instead of loading the photo into memory (review c6a90ebe).
    XCTAssertThrowsError(try inbox.put(fileAt: src)) { XCTAssertEqual($0 as? SharedInbox.PutError, .tooLarge) }
    // An oversized file left in the container is deleted, never read.
    try sparseFile(at: inbox.fileURL, size: SharedInbox.maxBytes + 1)
    XCTAssertNil(inbox.take())
    XCTAssertFalse(inbox.hasPending)
  }

  func testInboxCopiedFileGetsCompleteProtection() throws {
    let inbox = tempInbox()
    let src = FileManager.default.temporaryDirectory.appendingPathComponent("src-\(UUID().uuidString).jpg")
    try plainJpeg().write(to: src)
    defer { try? FileManager.default.removeItem(at: src) }
    try inbox.put(fileAt: src)
    // The Simulator does not enforce Data Protection and may not report a class; where one is reported it is complete.
    if let p = try FileManager.default.attributesOfItem(atPath: inbox.fileURL.path)[.protectionKey] as? FileProtectionType {
      XCTAssertEqual(p, .complete)
    }
    inbox.clear()
  }

  func testSharedPhotoGoesThroughTheNormalImportAndWaitsForTheWelcome() async throws {
    let model = AppModel(monitorNetwork: false)
    model.benchVault = vault
    let dev = MockDevice(); dev.current = .deviceNotEligible
    let v = vault
    model.useGateForTests(EgressGate(ledger: model.ledger, device: dev, transport: ScriptedTransport([]), vault: { v }, recheck: { _ in (0, []) }))
    let inbox = tempInbox()
    try inbox.put(data: plainJpeg())
    model.welcomeAccepted = false
    await model.pickUpSharedImage(inbox: inbox)
    XCTAssertFalse(inbox.hasPending, "deleted from the container at once")
    XCTAssertNil(model.photo, "held in memory until the welcome is accepted")
    model.welcomeAccepted = true
    await model.pickUpSharedImage(inbox: nil)
    XCTAssertEqual(model.photo?.width, 96)
    XCTAssertEqual(model.stage, .prescreened)
    XCTAssertNotNil(model.tier0, "Tier-0 ran: the same path as the photo picker")
  }
}
