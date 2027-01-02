import Foundation
import Testing
@testable import PDFMarkupCore

/// 1.0.30: a PDF changed on another device is shown as it is now, not as it was when first opened.
@MainActor
@Suite("Newest version of a PDF")
struct FreshCopyTests {
    let tmp: TempDir
    let pdf: URL
    let original = Data("%PDF-1.7 original %%EOF\n".utf8)
    let newer = Data("%PDF-1.7 newer, from another device %%EOF\n".utf8)

    init() throws {
        tmp = try TempDir()
        pdf = try tmp.file("Root/deck.pdf", contents: original)
    }

    func session(backups: PDFBackups? = nil) -> DocumentSession {
        let io = CoordinatedFileIO()
        return DocumentSession(
            document: identity(pdf, sha: PDFFingerprint.sha256Hex(of: original)), store: nil,
            ring: SidecarVersionRing(directory: tmp.url.appendingPathComponent("ring"), io: io),
            pdfFile: CoordinatedPDFFile(url: pdf, scopes: [pdf], io: io), backups: backups
        )
    }

    @Test func seesAPDFReplacedElsewhereButNotItsOwnSaves() async throws {
        let s = session()
        #expect(await !s.pdfChangedOnDisk())
        #expect(await s.savePDF(Data("%PDF-1.7 annotated here %%EOF\n".utf8)).ok)
        #expect(await !s.pdfChangedOnDisk())
        try newer.write(to: pdf)
        #expect(await s.pdfChangedOnDisk())
    }

    @Test func ignoresAMissingOrHalfWrittenPDF() async throws {
        let s = session()
        try Data("%PDF-1.7 still being wri".utf8).write(to: pdf)
        #expect(await !s.pdfChangedOnDisk())
        try FileManager.default.removeItem(at: pdf)
        #expect(await !s.pdfChangedOnDisk())
    }

    @Test func keepsTheDocumentWhileItsAnnotationsCouldNotBeSaved() async throws {
        let s = session(backups: PDFBackups(directory: tmp.url.appendingPathComponent("backups")))
        try newer.write(to: pdf)
        #expect(await !s.savePDF(Data("%PDF-1.7 annotated here %%EOF\n".utf8)).ok)
        #expect(await s.unsavedCopy != nil)
        #expect(await !s.pdfChangedOnDisk())
        #expect(try Data(contentsOf: pdf) == newer)
    }

    @Test func choosingAnOpenPDFAgainAsksForACheckAndReloadKeepsItsPlace() throws {
        let defaults = TestDefaults()
        let codec = FakeBookmarkCodec()
        let library = LibraryModel(roots: RootFolderStore(defaults: defaults.defaults, codec: codec), recents: RecentFilesStore(defaults: defaults.defaults, codec: codec), relatedItemsAllowed: true)
        let other = try tmp.file("Root/other.pdf")
        var asked: [UUID] = []
        library.onReopen = { asked.append($0) }
        library.open(pdf)
        library.open(other)
        #expect(asked.isEmpty)
        let id = try #require(library.tabs.tab(for: pdf)?.id)
        library.open(pdf)
        #expect(asked == [id])
        library.reloadTab(id)
        #expect(library.tabs.tabs.map(\.pdfURL.lastPathComponent) == ["deck.pdf", "other.pdf"])
        #expect(library.tabs.tab(id) == nil) // a new request, so the file is read again
        #expect(library.tabs.focused?.pdfURL.lastPathComponent == "deck.pdf")
    }

    @Test func readsTheSystemsAnswers() {
        func cocoa(_ code: Int, _ underlying: NSError? = nil) -> NSError {
            NSError(domain: NSCocoaErrorDomain, code: code, userInfo: underlying.map { [NSUnderlyingErrorKey: $0] } ?? [:])
        }
        #expect(LatestVersion.outcome(hasVersion: true, error: nil) == .current)
        #expect(LatestVersion.outcome(hasVersion: false, error: nil).mayBeOutdated)
        #expect(LatestVersion.outcome(hasVersion: false, error: cocoa(3328)) == .notInCloud)
        #expect(LatestVersion.outcome(hasVersion: false, error: cocoa(256, NSError(domain: "NSFileProviderErrorDomain", code: -1004))) == .offline)
        #expect(LatestVersion.outcome(hasVersion: false, error: cocoa(256)).mayBeOutdated)
    }

    @Test func aSilentProviderTimesOutAndALateAnswerIsIgnored() async {
        let outcome = await LatestVersion.firstAnswer(within: .milliseconds(20)) { answer in
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) { answer(.current) }
        }
        #expect(outcome == .timedOut)
        try? await Task.sleep(for: .milliseconds(150)) // a second resume would crash here
        #expect(await LatestVersion.firstAnswer(within: .seconds(5)) { $0(.current) } == .current)
    }

    @Test func aLocalOrMissingFileAnswersWithoutCrashing() async {
        _ = await LatestVersion.fetch(pdf, scopes: [pdf], timeout: .seconds(5))
        _ = await LatestVersion.fetch(tmp.url.appendingPathComponent("gone.pdf"), scopes: [], timeout: .seconds(5))
    }
}
