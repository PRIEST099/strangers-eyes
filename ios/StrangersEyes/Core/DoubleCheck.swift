// ios/StrangersEyes/Core/DoubleCheck.swift: D-189, the double-check of the covered copy (SPEC SCR-12; web twin built in
// parallel). The saved copy counts as "Risk reduced" only when the EXACT saved JPEG was attacked twice, BOTH answers
// landed beyond 5 km of every vault pin, and NEITHER graded verdict links the copy to the vault (a HIGH match, pin match
// or echo line: the verdict the rest of the app would call RED). Pure decisions only: the bands come from code (Geo,
// invariant 5), never from a model, and the attacker's guessed place is never part of an outcome (only the user's own
// vault item kind and a band word).
import Foundation

enum DoubleCheck {
  /// One attack on the covered copy, as graded on this device.
  enum Attempt: Equatable, Sendable {
    /// The attacker answered; the verdict was built on device (referee S0 + code bands).
    case answered(Verdict)
    /// A model decline or safety block. Final: nothing more is sent this session (invariant 7).
    case declined
    /// No usable answer: a failed or timed-out call, or output that could not be read.
    case noAnswer
    /// The Egress Gate refused to send (a check failed on the exact bytes).
    case blocked
  }

  struct Guess: Equatable, Sendable { var level: String; var confidence: String }

  /// The same states as the web's `doubleState` (web/src/ui/check/doubleCheck.ts).
  enum Outcome: Equatable, Sendable {
    /// Both attacks answered, neither landed within 5 km of any pin and neither verdict links the copy to the vault:
    /// each attack's best-guess precision level and confidence (nil: no guess). Never its place.
    case clear(guesses: [Guess?])
    /// An answer landed within 5 km of a pin: the closest band over both, that pin's vault id, the band's confidence.
    case near(band: String, vaultId: String, confidence: String?)
    /// No answer within 5 km, but a graded verdict links the copy to a vault item (a HIGH-severity match, pin match or
    /// echo line, e.g. a child's name read from a uniform or a named school with a wide radius): that item's vault id
    /// (only its KIND is shown) and the line's confidence. Never "Risk reduced".
    case linked(vaultId: String, confidence: String?)
    /// Not double-checked. `firstClear`: attack 1 answered beyond 5 km but attack 2 brought no gradable answer.
    case partial(firstClear: Bool)
  }

  /// "Within 5 km": the code bands up to district (Geo.defaultBands.district = 5000 m), as CoveredCopyCard.near.
  static let nearBands: Set<String> = ["street", "neighbourhood", "district"]

  /// A graded answer with pins to measure against (a verdict with no pins cannot be double-checked).
  private static func gradable(_ a: Attempt?) -> Verdict? {
    if case let .answered(v)? = a, !v.noPins { return v }
    return nil
  }

  /// The closest pin band within 5 km in a verdict, if any (ties: the first pin in vault order).
  static func nearest(_ v: Verdict) -> PinBand? {
    var best: PinBand?
    for p in v.pinBands where nearBands.contains(p.band) {
      if best == nil || Geo.bandRank(p.band) < Geo.bandRank(best!.band) { best = p }
    }
    return best
  }

  /// Verdict line kinds that tie the answer to a vault item (VerdictEngine.build): a referee match, a match with a pin
  /// band, the attacker echoing a vault string.
  static let linkKinds: Set<String> = ["match", "pin_match", "echo"]

  /// The first HIGH-severity line linking a verdict to a vault item, if any (verdict line order).
  static func linking(_ v: Verdict) -> VerdictLine? {
    v.lines.first { $0.severity == "HIGH" && linkKinds.contains($0.kind) && $0.vaultId != nil }
  }

  /// Attack 2 only after a gradable attack-1 result that is neither near nor linked (either decides it; a second send
  /// would only add exposure). Never after a decline (invariant 7), a failure, a block or an ungradable answer.
  static func shouldSendSecond(after first: Attempt) -> Bool {
    guard let v = gradable(first) else { return false }
    return nearest(v) == nil && linking(v) == nil
  }

  static func decide(_ first: Attempt, _ second: Attempt?) -> Outcome {
    var best: PinBand?
    for v in [gradable(first), gradable(second)].compactMap({ $0 }) {
      if let p = nearest(v), best == nil || Geo.bandRank(p.band) < Geo.bandRank(best!.band) { best = p }
    }
    if let b = best { return .near(band: b.band, vaultId: b.vaultId, confidence: b.confidence) }
    for v in [gradable(first), gradable(second)].compactMap({ $0 }) {
      if let l = linking(v), let id = l.vaultId { return .linked(vaultId: id, confidence: l.confidence ?? l.bandConfidence) }
    }
    if let a = gradable(first), let b = gradable(second) {
      let g = { (v: Verdict) in v.bestGuess.map { Guess(level: $0.level, confidence: $0.confidence) } }
      return .clear(guesses: [g(a), g(b)])
    }
    return .partial(firstClear: gradable(first) != nil)
  }

  /// The card's lines for a finished double-check (copy ids + params): band words to the user's OWN pin, the KIND of a
  /// linked vault item and the attacker's confidence only, never the attacker's place, an address, a map or the vault
  /// string itself. `pin`: the display words for a pin's vault id; `kind`: the kind phrase for a vault id ("your
  /// child's name", or the user's own label for a place pin).
  @MainActor static func lines(_ o: Outcome, pin: (String) -> String, kind: (String) -> String) -> [(id: String, params: [String: String])] {
    switch o {
    case let .near(band, vaultId, confidence):
      var out: [(id: String, params: [String: String])] = [("ui.export.double.near", ["band": Geo.bandWords(band), "pin": pin(vaultId)])]
      if let c = confidence { out.append(("ui.export.double.nearConf", ["confidence": c])) }
      return out
    case let .linked(vaultId, confidence):
      var out: [(id: String, params: [String: String])] = [("ui.export.double.linked", ["kind": kind(vaultId)])]
      if let c = confidence { out.append(("ui.export.double.nearConf", ["confidence": c])) }
      return out
    case let .clear(guesses):
      let g = { (i: Int) -> String in
        guard i < guesses.count, let x = guesses[i] else { return Strings.t("ui.compare.noGuess") }
        return Strings.t("ui.compare.guessLevelConf", ["level": x.level, "confidence": x.confidence])
      }
      return [("ui.export.double.clear", [:]), ("ui.export.double.conf", ["a": g(0), "b": g(1)])]
    case let .partial(firstClear):
      return [(firstClear ? "ui.export.double.partialOne" : "ui.export.double.partial", [:])]
    }
  }

  /// Whether the double-check section shows, and what it shows instead of the button (the web's `doubleOffer`).
  enum Offer: Equatable, Sendable { case hidden, blocked(copyId: String, params: [String: String]), offer }

  static let attacks = 2

  /// Hidden on the pre-screen's no-cloud card, in Judge Mode (recordings only, so no real check is possible), when the
  /// copy did not pass its local check, and after a decline or safety block this session (invariant 7). Otherwise the
  /// button, or the reason instead of it: no pins to measure from, offline, or too few attacks left today.
  static func offer(copyOk: Bool, noCloud: Bool, inJudgeMode: Bool, declinedThisSession: Bool, hasPins: Bool, online: Bool,
                    capRoom: Int, cap: Int) -> Offer {
    if !copyOk || noCloud || inJudgeMode || declinedThisSession { return .hidden }
    if !hasPins { return .blocked(copyId: "ui.export.double.noPins", params: [:]) }
    if !online { return .blocked(copyId: "copy.cap.offline", params: [:]) }
    if capRoom <= 0 { return .blocked(copyId: "copy.err.dailyCap", params: ["cap": String(cap)]) }
    if capRoom < attacks { return .blocked(copyId: "ui.export.double.capLow", params: ["left": String(capRoom)]) }
    return .offer
  }

  static func hasPins(_ vault: [VaultItem]) -> Bool { vault.contains { isPinKind($0.kind) && $0.pin != nil } }
}

/// The client-side daily attack cap (RC `daily_adversary_cap`, bundled default 20, clamped 1–200): real attacks per
/// LOCAL day on this installation. Holds a date and a count only (no image, vault or result data).
struct DailyAttackCounter {
  let defaults: UserDefaults
  var now: () -> Date = Date.init
  static let key = "attacks.today.v1"

  static let cap: Int = {
    guard let url = Bundle.main.url(forResource: "remoteconfig.template", withExtension: "json"),
          let d = try? Data(contentsOf: url), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
          let p = (o["parameters"] as? [String: Any])?["daily_adversary_cap"] as? [String: Any],
          let v = (p["defaultValue"] as? [String: Any])?["value"] as? String, let n = Int(v) else { return 20 }
    return min(max(n, 1), 200)
  }()

  private var today: String {
    let f = DateFormatter(); f.calendar = Calendar(identifier: .gregorian); f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = .current; f.dateFormat = "yyyy-MM-dd"
    return f.string(from: now())
  }

  var usedToday: Int {
    guard let d = defaults.dictionary(forKey: Self.key), d["day"] as? String == today else { return 0 }
    return d["n"] as? Int ?? 0
  }

  func room(cap: Int = DailyAttackCounter.cap) -> Int { max(0, cap - usedToday) }

  func record() { defaults.set(["day": today, "n": usedToday + 1], forKey: Self.key) }
}
