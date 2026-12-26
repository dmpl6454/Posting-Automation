import XCTest
@testable import PostAutomation

/// Platform features added on the web after build 5: Pinterest boards and test
/// mode, Instagram people tags, the premium-platform gate, Snapchat.
final class PlatformParityTests: XCTestCase {
    private let decoder = JSONDecoder()

    private func channel(_ id: String, _ platform: String) -> Channel {
        try! decoder.decode(Channel.self, from: Data(#"{"id":"\#(id)","platform":"\#(platform)","name":"\#(id)","isActive":true}"#.utf8))
    }
    private func draft(_ channels: [Channel], _ kinds: [ComposeAttachment.Kind] = []) -> ComposeDraft {
        var d = ComposeDraft()
        d.content = "x"
        d.channels = channels
        d.mediaKinds = kinds
        d.mediaIds = kinds.indices.map { "m\($0)" }
        return d
    }
    private func json(_ d: ComposeDraft) -> [String: Any] {
        let data = try! JSONEncoder().encode(ComposeRules.makeInput(d, action: .draft))
        return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
    private func boards(_ s: String) -> PinterestBoardsResult { try! decoder.decode(PinterestBoardsResult.self, from: Data(s.utf8)) }
    private let twoBoards = #"{"boards":[{"id":"1","name":"A","secret":false},{"id":"2","name":"B","secret":true}],"truncated":false,"defaultBoardId":"1","sandbox":true}"#

    // MARK: Pinterest

    func testPinterestNeedsABoardAndExactlyOneImage() {
        var d = draft([channel("p", "PINTEREST")], [.image])
        XCTAssertEqual(ComposeRules.blockReason(d, action: .publishNow), "Loading boards for p (Pinterest)…")
        d.pinterestErrors["p"] = "Reconnect"
        XCTAssertEqual(ComposeRules.blockReason(d, action: .publishNow), "p (Pinterest): Reconnect")
        d.pinterestErrors = [:]
        d.pinterestBoards["p"] = boards(#"{"boards":[{"id":"1","name":"A"}],"defaultBoardId":"99"}"#)
        XCTAssertEqual(ComposeRules.blockReason(d, action: .publishNow), "Choose a board for p (Pinterest).")
        XCTAssertNil(ComposeRules.blockReason(d, action: .draft))
        d.pinterestBoards["p"] = boards(twoBoards)
        XCTAssertNil(ComposeRules.blockReason(d, action: .publishNow))
        for kinds: [ComposeAttachment.Kind] in [[], [.video], [.image, .image], [.image, .video]] {
            d.mediaKinds = kinds
            XCTAssertEqual(ComposeRules.blockReason(d, action: .publishNow), PinterestRules.oneImage)
        }
    }

    func testPinterestSendsOnlyAChosenBoardOfASelectedChannel() {
        var d = draft([channel("p", "PINTEREST")], [.image])
        let result = boards(twoBoards)
        d.pinterestBoards["p"] = result
        XCTAssertNil(json(d)["pinterest"], "the connected default is the server's job")
        d.pinterestChoices = ["p": PinterestChoice(result.boards[1]), "gone": PinterestChoice(result.boards[0])]
        let byChannel = (json(d)["pinterest"] as? [String: Any])?["byChannel"] as? [String: [String: String]]
        XCTAssertEqual(byChannel, ["p": ["boardId": "2", "boardName": "B"]])
    }

    func testTestPinIsMarkedOnlyWhenTheWorkerSaidSo() throws {
        func target(_ metadata: String) throws -> PostTarget {
            try decoder.decode(PostTarget.self, from: Data(#"{"id":"t","status":"PUBLISHED","publishedUrl":"","channel":{"id":"p","platform":"PINTEREST","name":"p","isActive":true},"metadata":\#(metadata)}"#.utf8))
        }
        let test = try target(#"{"id":"77","pinterestSandbox":true}"#)
        XCTAssertTrue(test.isTestPin)
        XCTAssertNil(test.publishedURL, "a test Pin has no public link")
        XCTAssertFalse(try target(#"{"id":"77"}"#).isTestPin)
        XCTAssertFalse(try target("null").isTestPin)
    }

    // MARK: Instagram tags

    func testInstagramTagsOnPosts() {
        var d = draft([channel("i", "INSTAGRAM")], [.image])
        XCTAssertNil(json(d)["instagramTags"])
        d.storyMentions = ["a.b", "c"]
        XCTAssertEqual(json(d)["instagramTags"] as? [String], ["a.b", "c"])
        d.mode = .story
        XCTAssertNil(json(d)["instagramTags"], "a story sends its own mentions")
        d.mode = .post
        d.storyMentions = (0..<21).map { "u\($0)" }
        XCTAssertEqual(ComposeRules.blockReason(d, action: .draft), "A post can tag at most 20 people.")
        d.channels = [channel("f", "FACEBOOK")]
        XCTAssertNil(json(d)["instagramTags"])
        XCTAssertNil(ComposeRules.blockReason(d, action: .draft))
    }

    // MARK: Plan gate

    private func gate(_ access: String, _ ends: Date? = nil) -> PlatformGate {
        PlatformGate(access: access, trialEndsAt: ends, freePlatforms: ["FACEBOOK", "INSTAGRAM", "THREADS"])
    }

    func testLockedWorkspaceIsStoppedForPaidPlatformsEvenOnDrafts() {
        var d = draft([channel("f", "FACEBOOK"), channel("t", "TWITTER"), channel("t2", "TWITTER")])
        XCTAssertNil(ComposeRules.blockReason(d, action: .draft), "not loaded: the server decides")
        for access in ["gate_off", "super_admin", "paid", "trial"] {
            d.gate = gate(access)
            XCTAssertNil(ComposeRules.blockReason(d, action: .publishNow), access)
        }
        d.gate = gate("locked", Date(timeIntervalSince1970: 1))
        for action: SubmitAction in [.draft, .publishNow] {
            XCTAssertEqual(ComposeRules.blockReason(d, action: action),
                           "This workspace's free trial has ended. X (Twitter) isn't included. Remove it to continue — Facebook, Instagram and Threads still work.")
        }
        d.channels = [channel("f", "FACEBOOK")]
        XCTAssertNil(ComposeRules.blockReason(d, action: .publishNow))
    }

    func testTrialCountdown() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertEqual(gate("trial", now.addingTimeInterval(2.2 * 86_400)).trialLine(now: now), "Free trial: 3 days left")
        XCTAssertEqual(gate("trial", now.addingTimeInterval(3600)).trialLine(now: now), "Free trial: last day")
        XCTAssertNil(gate("trial", now).trialLine(now: now))
        XCTAssertNil(gate("paid").trialLine(now: now))
    }

    func testCurrentPlanSurvivesAMissingOrChangedGate() throws {
        XCTAssertNil(try decoder.decode(CurrentPlan.self, from: Data(#"{"plan":"FREE"}"#.utf8)).platformGate)
        XCTAssertNil(try decoder.decode(CurrentPlan.self, from: Data(#"{"plan":"FREE","platformGate":7}"#.utf8)).platformGate)
    }

    // MARK: Snapchat

    func testSnapchatTakesExactlyOneFile() {
        for (kinds, ok): ([ComposeAttachment.Kind], Bool) in [([], false), ([.image], true), ([.video], true), ([.image, .image], false)] {
            XCTAssertEqual(ComposeRules.blockReason(draft([channel("s", "SNAPCHAT")], kinds), action: .publishNow) == nil, ok)
        }
    }

    func testEveryPlatformIconExists() {
        for p in ["TWITTER","INSTAGRAM","FACEBOOK","LINKEDIN","YOUTUBE","TIKTOK","REDDIT","PINTEREST","THREADS","TELEGRAM","DISCORD","SLACK","MASTODON","BLUESKY","MEDIUM","DEVTO","WORDPRESS","SNAPCHAT"] {
            XCTAssertNotNil(UIImage(systemName: Platform(raw: p).systemImage), p)
        }
    }
}
