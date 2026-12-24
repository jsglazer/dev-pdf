import Foundation
import PDFKit

/// What File ▸ File Info… shows about a PDF (Update015): the file's own details, and those stored inside the document.
public struct PDFFileInfo: Equatable, Sendable {
    public let name: String
    public let path: String
    /// In bytes.
    public var size: Int64?
    public var created: Date?
    public var modified: Date?
    /// The modification date inside the PDF, set by the program that last edited it. It survives copying and downloading; the file's dates may not.
    public var edited: Date?
    /// nil when the PDF can't be read, or is locked with a password.
    public var pageCount: Int?
    public var title: String?
    public var author: String?

    /// Reads the file, so call it off the main actor. Details that can't be read are nil.
    /// - Parameter scopes: security-scoped URLs that give access to the file.
    public static func read(_ url: URL, scopes: [URL]) throws -> PDFFileInfo {
        let started = scopes.map { ($0, $0.startAccessingSecurityScopedResource()) }
        defer { for (scope, didStart) in started where didStart { scope.stopAccessingSecurityScopedResource() } }
        // Symlinks are followed: the details are those of the PDF, not of a link to it.
        let attributes = try FileManager.default.attributesOfItem(atPath: url.resolvingSymlinksInPath().path)
        var info = PDFFileInfo(name: url.lastPathComponent, path: url.path)
        info.size = (attributes[.size] as? NSNumber)?.int64Value
        info.created = attributes[.creationDate] as? Date
        info.modified = attributes[.modificationDate] as? Date
        if let document = PDFDocument(url: url), !document.isLocked {
            info.pageCount = document.pageCount
            let details = document.documentAttributes ?? [:]
            info.edited = details[PDFDocumentAttribute.modificationDateAttribute] as? Date
            info.title = text(details[PDFDocumentAttribute.titleAttribute])
            info.author = text(details[PDFDocumentAttribute.authorAttribute])
        }
        return info
    }

    private init(name: String, path: String) {
        self.name = name
        self.path = path
    }

    private static func text(_ value: Any?) -> String? {
        let text = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return text?.isEmpty == false ? text : nil
    }
}

/// How file paths are shown and handed to DevFiles (Update015).
public enum FilePaths {
    /// The full path, with the home folder as `~`.
    public static func display(_ url: URL, home: String = userHome) -> String {
        let path = url.path
        guard !home.isEmpty, path == home || path.hasPrefix(home + "/") else { return path }
        return "~" + path.dropFirst(home.count)
    }

    /// The user's own home folder. In the sandbox, `NSHomeDirectory()` is the app's container instead.
    public static let userHome: String = {
        guard let entry = getpwuid(getuid()), let directory = entry.pointee.pw_dir else { return NSHomeDirectory() }
        return String(cString: directory)
    }()

    /// `devfiles://show?file=<full path>`: asks DevFiles to show the file in its folder.
    public static func devFilesLink(_ url: URL) -> URL? {
        // Only these stay as they are, so `&`, `+`, `#` and `%` in a name can't be read as part of the link.
        let plain = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~/")
        return url.path.addingPercentEncoding(withAllowedCharacters: plain).flatMap { URL(string: "devfiles://show?file=\($0)") }
    }
}
