import Foundation
import PDFKit
import Testing
@testable import PDFMarkupCore

@Suite("Update015: file info and paths")
struct Update015Tests {
    @Test func readsTheFileAndTheDocumentInsideIt() throws {
        let tmp = try TempDir()
        let url = tmp.url.appendingPathComponent("deck.pdf")
        let edited = Date(timeIntervalSince1970: 1_700_000_000)
        let document = PDFDocument()
        document.insert(PDFPage(), at: 0)
        document.insert(PDFPage(), at: 1)
        document.documentAttributes = [PDFDocumentAttribute.titleAttribute: "Slides", PDFDocumentAttribute.authorAttribute: "  "]
        #expect(document.write(to: url))
        let bytes = try Data(contentsOf: url)
        try FileManager.default.setAttributes([.modificationDate: edited], ofItemAtPath: url.path)

        let info = try PDFFileInfo.read(url, scopes: [url])
        #expect(info.name == "deck.pdf")
        #expect(info.path == url.path)
        #expect(info.size == Int64(bytes.count))
        #expect(info.modified == edited)
        #expect(info.created != nil)
        #expect(info.pageCount == 2)
        #expect(info.title == "Slides")
        #expect(info.author == nil) // blank
        // PDFKit stamps the date inside the document when it writes it; it isn't the file's date.
        let inside = try #require(info.edited)
        #expect(abs(inside.timeIntervalSinceNow) < 120)
    }

    @Test func aFileThatIsNotAPDFStillHasItsFileDetails() throws {
        let tmp = try TempDir()
        let url = try tmp.file("broken.pdf", contents: Data("not a PDF".utf8))
        let info = try PDFFileInfo.read(url, scopes: [])
        #expect(info.size == 9)
        #expect(info.pageCount == nil)
        #expect(info.edited == nil)
    }

    @Test func aMissingFileIsAnError() throws {
        let tmp = try TempDir()
        #expect(throws: (any Error).self) { try PDFFileInfo.read(tmp.url.appendingPathComponent("gone.pdf"), scopes: []) }
    }

    @Test func pathsShowTheHomeFolderAsATilde() {
        #expect(FilePaths.display(URL(fileURLWithPath: "/Home/me/a b/deck.pdf"), home: "/Home/me") == "~" + "/a b/deck.pdf")
        #expect(FilePaths.display(URL(fileURLWithPath: "/Home/me2/deck.pdf"), home: "/Home/me") == "/Home/me2/deck.pdf")
        #expect(FilePaths.display(URL(fileURLWithPath: "/Volumes/X/deck.pdf"), home: "/Home/me") == "/Volumes/X/deck.pdf")
    }

    @Test func devFilesLinksCarryAnyFileName() throws {
        let path = "/Home/me/R&D 50% + more/é #1?.pdf"
        let link = try #require(FilePaths.devFilesLink(URL(fileURLWithPath: path)))
        #expect(link.scheme == "devfiles")
        #expect(link.host() == "show")
        let items = try #require(URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems)
        #expect(items.count == 1)
        #expect(items.first?.name == "file")
        #expect(items.first?.value?.precomposedStringWithCanonicalMapping == path.precomposedStringWithCanonicalMapping)
    }
}
