import Foundation

/// The premium-platform gate from `billing.currentPlan` (web: ComposeTab's
/// premiumBlock). Facebook, Instagram and Threads are free; other platforms need
/// a paid plan or an active 7-day trial. The server enforces it; this only says
/// so before a request that would certainly be refused.
///
/// The wording deliberately has no price, link or "upgrade on the web" prompt:
/// App Store guideline 3.1.1 restricts steering to an outside purchase.
struct PlatformGate: Decodable, Equatable {
    let access: String              // gate_off | super_admin | paid | trial | locked
    var trialEndsAt: Date? = nil    // while locked: when the trial ended
    var freePlatforms: [String]? = nil

    func isLocked(_ platform: String) -> Bool {
        guard access == "locked", let freePlatforms else { return false }
        return !freePlatforms.contains(platform)
    }

    func blockReason(_ channels: [Channel]) -> String? {
        var names: [String] = []
        for ch in channels where isLocked(ch.platform.raw) && !names.contains(ch.platform.displayName) {
            names.append(ch.platform.displayName)
        }
        guard !names.isEmpty else { return nil }
        let why = trialEndsAt == nil ? "This workspace is on the Free plan." : "This workspace's free trial has ended."
        return "\(why) \(names.joined(separator: ", ")) \(names.count == 1 ? "isn't" : "aren't") included. Remove \(names.count == 1 ? "it" : "them") to continue — Facebook, Instagram and Threads still work."
    }

    /// "Free trial: 3 days left", or nil when there is no running trial.
    func trialLine(now: Date = Date()) -> String? {
        guard access == "trial", let end = trialEndsAt, end > now else { return nil }
        let days = Int((end.timeIntervalSince(now) / 86_400).rounded(.up))
        return days <= 1 ? "Free trial: last day" : "Free trial: \(days) days left"
    }
}

struct CurrentPlan: Decodable {
    let plan: String
    var platformGate: PlatformGate?

    enum CodingKeys: String, CodingKey { case plan, platformGate }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        plan = try c.decode(String.self, forKey: .plan)
        platformGate = try? c.decodeIfPresent(PlatformGate.self, forKey: .platformGate)
    }
}
