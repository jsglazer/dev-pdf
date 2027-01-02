import Foundation

/// Asks a file's cloud provider (Dropbox, iCloud Drive, …) for the newest version before the file is read. A coordinated read only downloads a file that is not on the device at all: when the provider already has an older local copy, that copy is what the read returns. Needs iOS 26 / macOS 26; earlier systems have no such request.
public enum LatestVersion {
    public enum Outcome: Equatable, Sendable {
        /// The file on disk is now the provider's newest version.
        case current
        /// Not a cloud file.
        case notInCloud
        /// Changes made on this device are still uploading, so the local file is left alone.
        case uploading
        /// The device has no connection to the provider.
        case offline
        case failed(String)
        case timedOut
        /// The system is too old to ask.
        case unsupported

        /// Worth telling the user that an older copy may be showing. Being offline is not: they know.
        public var mayBeOutdated: Bool {
            switch self {
            case .failed, .timedOut: true
            case .current, .notInCloud, .uploading, .offline, .unsupported: false
            }
        }
    }

    /// Waits at most `timeout`; the provider may still deliver the newer file after that.
    public static func fetch(_ url: URL, scopes: [URL], timeout: Duration) async -> Outcome {
        guard #available(iOS 26.0, macOS 26.0, *) else { return .unsupported }
        let started = scopes.map { ($0, $0.startAccessingSecurityScopedResource()) }
        defer { for (scope, didStart) in started where didStart { scope.stopAccessingSecurityScopedResource() } }
        if (try? url.resourceValues(forKeys: [.ubiquitousItemIsUploadedKey]))?.ubiquitousItemIsUploaded == false { return .uploading }
        return await firstAnswer(within: timeout) { answer in
            // The completion-handler form on purpose: the `async` one crashes when the system passes neither a version nor an error, which it does for a missing file.
            FileManager.default.fetchLatestRemoteVersionOfItem(at: url) { version, error in
                answer(outcome(hasVersion: version != nil, error: error as NSError?))
            }
        }
    }

    static func outcome(hasVersion: Bool, error: NSError?) -> Outcome {
        guard let error else { return hasVersion ? .current : .failed("no answer") }
        if error.domain == NSCocoaErrorDomain, error.code == CocoaError.featureUnsupported.rawValue { return .notInCloud }
        let chain = [error] + error.underlyingErrors.map { $0 as NSError }
        // NSFileProviderError.serverUnreachable, by value: the core package does not link FileProvider.
        if chain.contains(where: { ($0.domain == "NSFileProviderErrorDomain" && $0.code == -1004) || $0.domain == NSURLErrorDomain }) { return .offline }
        return .failed(error.localizedDescription)
    }

    /// The first answer given, or `.timedOut`. Later answers are ignored.
    static func firstAnswer(within timeout: Duration, _ ask: @Sendable (@escaping @Sendable (Outcome) -> Void) -> Void) async -> Outcome {
        await withCheckedContinuation { continuation in
            let once = Once(continuation)
            let timer = Task {
                try? await Task.sleep(for: timeout)
                once.resume(.timedOut)
            }
            ask { outcome in
                timer.cancel()
                once.resume(outcome)
            }
        }
    }

    private final class Once: @unchecked Sendable {
        private let lock = NSLock()
        private var continuation: CheckedContinuation<Outcome, Never>?

        init(_ continuation: CheckedContinuation<Outcome, Never>) { self.continuation = continuation }

        func resume(_ outcome: Outcome) {
            let waiting = lock.withLock {
                defer { continuation = nil }
                return continuation
            }
            waiting?.resume(returning: outcome)
        }
    }
}
