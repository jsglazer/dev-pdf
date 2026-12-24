import PDFMarkupCore
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// File ▸ File Info… (⌘I) and the tab's context menu (Update015): the details of one open PDF. Every value can be selected and copied.
struct FileInfoView: View {
    let request: LibraryModel.OpenRequest
    @State private var info: PDFFileInfo?
    @State private var failure: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("File Info").font(.headline)
            ScrollView {
                if let info {
                    Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 8) {
                        row("Name", info.name)
                        row("Path", info.path)
                        row("Size", info.size.map(Self.size))
                        row("Created", info.created.map(Self.date))
                        row("Modified", info.modified.map(Self.date))
                        row("Edited", info.edited.map(Self.date))
                            .help("The date stored inside the PDF by the program that last edited it")
                        row("Pages", info.pageCount.map { $0.formatted() })
                        row("Title", info.title)
                        row("Author", info.author)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else if let failure {
                    Text("Could not read this file: \(failure)")
                } else {
                    ProgressView().frame(maxWidth: .infinity)
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            HStack {
                #if os(macOS)
                Button("Show in Finder") { FileReveal.inFinder(request.pdfURL) }
                #endif
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        #if os(macOS)
        .frame(width: 480, height: 390)
        .onExitCommand { dismiss() }
        #else
        .presentationDetents([.medium, .large])
        #endif
        .task {
            let url = request.pdfURL
            var scopes = [url]
            if case let .sibling(root) = request.plan { scopes.append(root) }
            let access = scopes
            do {
                info = try await Task.detached { try PDFFileInfo.read(url, scopes: access) }.value
            } catch {
                failure = error.localizedDescription
            }
        }
    }

    /// A detail the file doesn't have is left out.
    @ViewBuilder
    private func row(_ label: String, _ value: String?) -> some View {
        if let value {
            GridRow {
                Text(label).foregroundStyle(.secondary).gridColumnAlignment(.trailing)
                Text(value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private static func size(_ bytes: Int64) -> String {
        "\(bytes.formatted(.byteCount(style: .file))) (\(bytes.formatted()) bytes)"
    }

    private static func date(_ date: Date) -> String {
        date.formatted(date: .long, time: .shortened)
    }
}

#if os(macOS)
/// Shows a PDF in its folder, in Finder or in DevFiles (Update015).
@MainActor
enum FileReveal {
    static func inFinder(_ url: URL) {
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    /// Whether the installed DevFiles accepts `devfiles://` links. Older versions don't.
    static var devFilesIsAvailable: Bool {
        URL(string: "devfiles://show").flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) } != nil
    }

    static func inDevFiles(_ url: URL) {
        if let link = FilePaths.devFilesLink(url) { NSWorkspace.shared.open(link) }
    }
}
#endif
