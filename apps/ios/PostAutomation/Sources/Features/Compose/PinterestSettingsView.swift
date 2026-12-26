import SwiftUI

// Pinterest board per post — the web's PinterestBoardPicker + lib/pinterest-post.ts.

struct PinterestBoard: Decodable, Equatable, Identifiable {
    let id: String
    let name: String
    var secret: Bool? = nil
}

/// `pinterest.boards`.
struct PinterestBoardsResult: Decodable, Equatable {
    var boards: [PinterestBoard]
    var truncated: Bool? = nil
    var defaultBoardId: String? = nil
    /// The server is posting to Pinterest's test environment.
    var sandbox: Bool? = nil
}

struct PinterestChoice: Encodable, Equatable {
    let boardId: String
    let boardName: String
    init(_ b: PinterestBoard) {
        boardId = b.id
        boardName = String(b.name.prefix(200))
    }
}

struct PinterestInput: Encodable, Equatable { let byChannel: [String: PinterestChoice] }

enum PinterestRules {
    static let oneImage = "Pinterest posts need exactly one image. Videos aren't supported yet."
    static let testMode = "Test mode: Pinterest hasn't approved this app for public posting yet. Pins are created in Pinterest's test environment, and only the account that made them can see them."
    static let boardNameMax = 50

    /// The board a Pin will land on: the user's choice, else the connected
    /// default — and only if the account still has it.
    static func effectiveBoardId(_ choice: PinterestChoice?, _ result: PinterestBoardsResult?) -> String? {
        guard let id = choice?.boardId ?? result?.defaultBoardId,
              result?.boards.contains(where: { $0.id == id }) == true else { return nil }
        return id
    }

    static func blockReason(_ d: ComposeDraft, channel ch: Channel) -> String? {
        if let error = d.pinterestErrors[ch.id] { return "\(ch.name) (Pinterest): \(error)" }
        guard let result = d.pinterestBoards[ch.id] else { return "Loading boards for \(ch.name) (Pinterest)…" }
        guard effectiveBoardId(d.pinterestChoices[ch.id], result) != nil else {
            return "Choose a board for \(ch.name) (Pinterest)."
        }
        if d.mediaKinds != [.image] { return oneImage }
        return nil
    }
}

struct PinterestChannelSettings: View {
    let channel: Channel
    let result: PinterestBoardsResult?
    let loadError: String?
    @Binding var choice: PinterestChoice?
    let onRetry: () -> Void
    let onCreate: (String) async -> String?

    @State private var newName = "PostAutomation"
    @State private var creating = false
    @State private var createError: String?

    var body: some View {
        Section {
            if let loadError {
                Text(loadError).font(.footnote).foregroundStyle(.orange)
                Button("Try again", action: onRetry)
            } else if let result {
                if result.sandbox == true {
                    Label(PinterestRules.testMode, systemImage: "exclamationmark.triangle")
                        .font(.footnote).foregroundStyle(.orange)
                }
                if result.boards.isEmpty { createRows } else { picker(result) }
            } else {
                HStack { ProgressView(); Text("Loading boards…").foregroundStyle(.secondary) }
            }
        } header: {
            Text("Pinterest board · \(channel.name)")
        } footer: {
            if result?.truncated == true, let n = result?.boards.count { Text("Showing the first \(n) boards.") }
        }
    }

    private func picker(_ result: PinterestBoardsResult) -> some View {
        Picker("Board", selection: Binding(
            get: { PinterestRules.effectiveBoardId(choice, result) ?? "" },
            set: { id in if let b = result.boards.first(where: { $0.id == id }) { choice = PinterestChoice(b) } }
        )) {
            if PinterestRules.effectiveBoardId(choice, result) == nil { Text("Choose a board").tag("") }
            ForEach(result.boards) { b in Text(b.secret == true ? "\(b.name) (secret)" : b.name).tag(b.id) }
        }
        .pickerStyle(.navigationLink)
        .accessibilityIdentifier("compose.pinterestBoard")
    }

    @ViewBuilder
    private var createRows: some View {
        Text("No boards found for this account. Create one to save the Pin to.")
            .font(.footnote).foregroundStyle(.secondary)
        TextField("New board name", text: $newName)
            .onChange(of: newName) { _, v in
                if v.count > PinterestRules.boardNameMax { newName = String(v.prefix(PinterestRules.boardNameMax)) }
            }
        Button(creating ? "Creating…" : "Create board") {
            let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
            creating = true
            createError = nil
            Task {
                createError = await onCreate(name)
                creating = false
            }
        }
        .disabled(creating || newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        if let createError { Text(createError).font(.footnote).foregroundStyle(.red) }
        Button("Reload boards", action: onRetry)
    }
}
