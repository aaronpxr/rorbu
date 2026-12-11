import CryptoKit
import ExpoModulesCore
import Foundation
import Security

/// Mirrors `PinnedRequest` in ../index.ts.
struct PinnedRequestOptions: Record {
  @Field var method: String = "GET"
  @Field var url: String = ""
  @Field var headers: [String: String] = [:]
  @Field var body: String? = nil
  @Field var bodyFile: String? = nil
  @Field var pin: String = ""
  @Field var timeoutMs: Double = 30_000
  @Field var stream: Bool = false
}

/// HTTPS requests that trust exactly one certificate, named by the SHA-256 of
/// its DER bytes. See ../index.ts for why this exists at all.
public class RorbuPinnedFetchModule: Module {
  private let tasks = PinnedTasks()
  private var session: URLSession?

  public func definition() -> ModuleDefinition {
    Name("RorbuPinnedFetch")

    Events("onChunk", "onEnd")

    OnCreate {
      self.tasks.emit = { [weak self] name, body in
        self?.sendEvent(name, body)
      }
      // Ephemeral: no cookie jar, no cache, no credential store. Every request
      // carries its own bearer token, and nothing of a chat should land in
      // URLCache on disk.
      let configuration = URLSessionConfiguration.ephemeral
      configuration.urlCache = nil
      configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
      configuration.httpCookieStorage = nil
      configuration.httpShouldSetCookies = false
      configuration.waitsForConnectivity = false
      self.session = URLSession(configuration: configuration, delegate: self.tasks, delegateQueue: self.tasks.queue)
    }

    OnDestroy {
      self.session?.invalidateAndCancel()
      self.session = nil
    }

    AsyncFunction("request") { (id: String, options: PinnedRequestOptions, promise: Promise) in
      guard let session = self.session else {
        promise.reject("ERR_NETWORK", "The pinned session is not available")
        return
      }
      guard let url = URL(string: options.url), url.scheme == "https" else {
        promise.reject("ERR_BAD_REQUEST", "Only https URLs are allowed: \(options.url)")
        return
      }
      let pin = options.pin.lowercased()
      guard pin.count == 64, pin.allSatisfy({ $0.isHexDigit }) else {
        promise.reject("ERR_BAD_REQUEST", "The pin must be 64 hex characters")
        return
      }

      var request = URLRequest(url: url)
      request.httpMethod = options.method
      // For a stream this is the longest silence tolerated between two reads,
      // not a cap on the whole response — URLSession's request timeout is an
      // idle timeout, which is what a long-lived event stream needs.
      request.timeoutInterval = max(1, options.timeoutMs / 1000)
      for (name, value) in options.headers {
        request.setValue(value, forHTTPHeaderField: name)
      }

      let task: URLSessionDataTask
      if let file = options.bodyFile {
        guard let fileURL = URL(string: file), fileURL.isFileURL else {
          promise.reject("ERR_BAD_REQUEST", "bodyFile must be a file:// URI")
          return
        }
        task = session.uploadTask(with: request, fromFile: fileURL)
      } else {
        if let body = options.body {
          request.httpBody = Data(body.utf8)
        }
        task = session.dataTask(with: request)
      }

      self.tasks.add(task: task, state: PinnedTaskState(id: id, pin: pin, stream: options.stream, promise: promise))
      task.resume()
    }

    Function("cancel") { (id: String) in
      self.tasks.cancel(id: id)
    }
  }
}

final class PinnedTaskState {
  let id: String
  let pin: String
  let stream: Bool
  let promise: Promise
  var body = Data()
  var status = 0
  var headers: [String: String] = [:]
  /// The promise has been settled (for a stream: the head was delivered).
  var settled = false
  /// The fingerprint of a certificate that did not match, if one was offered.
  var mismatch: String?
  var cancelled = false

  init(id: String, pin: String, stream: Bool, promise: Promise) {
    self.id = id
    self.pin = pin
    self.stream = stream
    self.promise = promise
  }
}

/// The session delegate. Every callback runs on `queue`, which is serial, so
/// the dictionaries need no lock as long as `add` and `cancel` hop onto it too.
final class PinnedTasks: NSObject, URLSessionDataDelegate {
  let queue: OperationQueue = {
    let q = OperationQueue()
    q.maxConcurrentOperationCount = 1
    q.name = "rorbu.pinned-fetch"
    return q
  }()
  var emit: ((String, [String: Any?]) -> Void)?
  private var byTask: [Int: PinnedTaskState] = [:]
  private var byId: [String: URLSessionTask] = [:]

  func add(task: URLSessionTask, state: PinnedTaskState) {
    queue.addOperation {
      self.byTask[task.taskIdentifier] = state
      self.byId[state.id] = task
    }
  }

  func cancel(id: String) {
    queue.addOperation {
      guard let task = self.byId[id] else { return }
      self.byTask[task.taskIdentifier]?.cancelled = true
      task.cancel()
    }
  }

  // Implemented at task level only, on purpose: without a session-level
  // handler URLSession routes server-trust challenges here, where we know
  // which pin applies to which request.
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust else {
      completionHandler(.performDefaultHandling, nil)
      return
    }
    guard
      let state = byTask[task.taskIdentifier],
      let trust = challenge.protectionSpace.serverTrust,
      let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
      let leaf = chain.first
    else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    let seen = Self.sha256Hex(SecCertificateCopyData(leaf) as Data)
    if Self.constantTimeEquals(seen, state.pin) {
      // The system's own evaluation would reject a self-signed certificate;
      // the pin is the evaluation here.
      completionHandler(.useCredential, URLCredential(trust: trust))
    } else {
      state.mismatch = seen
      completionHandler(.cancelAuthenticationChallenge, nil)
    }
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let state = byTask[dataTask.taskIdentifier] else {
      completionHandler(.cancel)
      return
    }
    if let http = response as? HTTPURLResponse {
      state.status = http.statusCode
      var headers: [String: String] = [:]
      for (key, value) in http.allHeaderFields {
        headers[String(describing: key).lowercased()] = String(describing: value)
      }
      state.headers = headers
    }
    if state.stream {
      state.settled = true
      state.promise.resolve(["status": state.status, "headers": state.headers, "body": nil] as [String: Any?])
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let state = byTask[dataTask.taskIdentifier] else { return }
    if state.stream {
      emit?("onChunk", ["id": state.id, "data": data.base64EncodedString()])
    } else {
      state.body.append(data)
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let state = byTask.removeValue(forKey: task.taskIdentifier) else { return }
    byId.removeValue(forKey: state.id)

    let failure = error.map { Self.describe($0, state: state) }
    if state.stream && state.settled {
      emit?("onEnd", ["id": state.id, "error": failure?.message, "code": failure?.code])
      return
    }
    if let failure {
      state.promise.reject(failure.code, failure.message)
      return
    }
    state.promise.resolve([
      "status": state.status,
      "headers": state.headers,
      "body": String(decoding: state.body, as: UTF8.self)
    ] as [String: Any?])
  }

  private static func describe(_ error: Error, state: PinnedTaskState) -> (code: String, message: String) {
    if let seen = state.mismatch {
      return ("ERR_PIN_MISMATCH", "The desktop presented a different certificate (\(seen))")
    }
    let nsError = error as NSError
    if state.cancelled || (nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled) {
      return ("ERR_CANCELLED", "Cancelled")
    }
    if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorTimedOut {
      return ("ERR_TIMEOUT", nsError.localizedDescription)
    }
    return ("ERR_NETWORK", nsError.localizedDescription)
  }

  static func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  static func constantTimeEquals(_ a: String, _ b: String) -> Bool {
    let x = Array(a.utf8)
    let y = Array(b.utf8)
    guard x.count == y.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<x.count {
      diff |= x[i] ^ y[i]
    }
    return diff == 0
  }
}
