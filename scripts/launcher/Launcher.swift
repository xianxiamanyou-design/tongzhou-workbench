import AppKit
import Darwin
import Foundation
import CryptoKit

private struct LaunchSelection {
    let sourceURL: URL
    let dataURL: URL
    let nodePath: String
    let pathDirs: [String]
    let stable: Bool
}

// A preview may be stale by the time the user starts. The supervisor resolves
// the actual source/data again while holding the shared maintenance lease.
private func stableServiceLaunchArguments(_ projectURL: URL) -> [String] {
    [projectURL.appendingPathComponent("scripts/stable-service-lease.mjs").path,
     "start", "--root", projectURL.path]
}

private final class ResolverCapture {
    private let lock = NSLock()
    private var output = Data()
    private var errors = Data()
    private var overflow = false
    private var readFailed = false

    func append(_ bytes: Data, errorStream: Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let available = 64 * 1024 - (errorStream ? errors.count : output.count)
        if errorStream { errors.append(bytes.prefix(max(0, available))) }
        else { output.append(bytes.prefix(max(0, available))) }
        if bytes.count > available { overflow = true }
        return !overflow
    }

    func markReadFailure() {
        lock.lock()
        readFailed = true
        lock.unlock()
    }

    func result() -> (Data, Data, Bool, Bool) {
        lock.lock()
        defer { lock.unlock() }
        return (output, errors, overflow, readFailed)
    }
}

private final class ResolverCancellation {
    private let lock = NSLock()
    private var process: Process?
    private var cancelled = false

    func register(_ child: Process) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        process = child
        return !cancelled
    }

    func finished(_ child: Process) {
        lock.lock()
        if process === child { process = nil }
        lock.unlock()
    }

    func cancel() {
        lock.lock()
        cancelled = true
        let child = process
        lock.unlock()
        if let child, child.isRunning { child.terminate() }
    }

    func reset() {
        lock.lock()
        cancelled = false
        lock.unlock()
    }
}

private func capturedResolver(_ process: Process, deadline: TimeInterval = 30, cancellation: ResolverCancellation? = nil) throws -> (Data, Data) {
    let output = Pipe(), errors = Pipe(), capture = ResolverCapture(), readers = DispatchGroup()
    let finished = DispatchSemaphore(value: 0)
    process.standardOutput = output
    process.standardError = errors
    process.standardInput = FileHandle.nullDevice
    process.terminationHandler = { _ in finished.signal() }
    try process.run()
    defer { cancellation?.finished(process) }
    if cancellation?.register(process) == false, process.isRunning { process.terminate() }
    // Only the child owns the write ends. An inherited GUI writer must not hold EOF open.
    try? output.fileHandleForWriting.close()
    try? errors.fileHandleForWriting.close()
    for (handle, errorStream) in [(output.fileHandleForReading, false), (errors.fileHandleForReading, true)] {
        readers.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            defer { readers.leave() }
            do {
                while let bytes = try handle.read(upToCount: 4096), !bytes.isEmpty {
                    if !capture.append(bytes, errorStream: errorStream) {
                        if process.isRunning { process.terminate() }
                        break
                    }
                }
            } catch { capture.markReadFailure() }
        }
    }
    let timedOut = finished.wait(timeout: .now() + deadline) == .timedOut
    if timedOut {
        // This Process is the fixed, read-only resolver we just created; other Node/Agent processes are untouched.
        if process.isRunning { process.terminate() }
        if finished.wait(timeout: .now() + 2) == .timedOut, process.isRunning {
            kill(process.processIdentifier, SIGKILL)
            _ = finished.wait(timeout: .now() + 2)
        }
    }
    let incomplete = readers.wait(timeout: .now() + 2) == .timedOut
    try? output.fileHandleForReading.close()
    try? errors.fileHandleForReading.close()
    let (body, detail, overflow, readFailed) = capture.result()
    let message: String?
    if timedOut { message = "稳定服务检查超过 30 秒，已停止本次检查。请查看系统是否要求允许访问文稿，再重新检查；未改用当前源码。" }
    else if overflow { message = "稳定服务检查输出超过限额；未启动或改用当前源码。" }
    else if incomplete || readFailed { message = "稳定服务检查输出未完整取得；未启动或改用当前源码。" }
    else { message = nil }
    if let message { throw NSError(domain: "TongzhouLauncher", code: 4, userInfo: [NSLocalizedDescriptionKey: message]) }
    return (body, detail)
}

private func resolveLaunchSelection(_ projectURL: URL, cancellation: ResolverCancellation? = nil) throws -> LaunchSelection {
    let files = FileManager.default
    let env = ProcessInfo.processInfo.environment
    let pathDirs = ["\(NSHomeDirectory())/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"]
        + (env["PATH"] ?? "").split(separator: ":").map(String.init)
    // Finder needs no shell PATH. Verify the project-owned official executable
    // in Swift before executing even the read-only runtime resolver.
    let verifiedNode = try classicMaintenanceNode(projectURL)
    var nodePath = verifiedNode.path
    let runtimeResolver = projectURL.appendingPathComponent("scripts/launcher-runtime.mjs")
    if files.fileExists(atPath: runtimeResolver.path) {
        let probe = Process()
        probe.executableURL = verifiedNode
        probe.arguments = [runtimeResolver.path, projectURL.path]
        var probeEnvironment = env
        probeEnvironment.removeValue(forKey: "NODE_OPTIONS")
        probeEnvironment.removeValue(forKey: "NODE_PATH")
        probe.environment = probeEnvironment
        let (body, detail) = try capturedResolver(probe, cancellation: cancellation)
        guard probe.terminationStatus == 0,
              let value = try JSONSerialization.jsonObject(with: body) as? [String: Any],
              let configured = value["configured"] as? Bool else {
            throw NSError(domain: "TongzhouLauncher", code: 3, userInfo: [NSLocalizedDescriptionKey: "同舟专用运行环境核对失败；未改用其他环境。\n" + String((String(data: detail, encoding: .utf8) ?? "").suffix(2000))])
        }
        if configured {
            guard let fixed = value["nodePath"] as? String, fixed == verifiedNode.path else {
                throw NSError(domain: "TongzhouLauncher", code: 3, userInfo: [NSLocalizedDescriptionKey: "同舟专用运行环境响应无效。"])
            }
            nodePath = fixed
        } else { throw classicFailure("固定运行环境未配置；未改用 PATH 中的其他 Node。") }
    } else { throw classicFailure("固定运行环境复核程序缺失。") }
    let taskPathDirs = [(nodePath as NSString).deletingLastPathComponent] + pathDirs
    let resolver = projectURL.appendingPathComponent("scripts/resolve-stable-service.mjs")
    let supervisor = projectURL.appendingPathComponent("scripts/stable-service-lease.mjs")
    guard files.fileExists(atPath: resolver.path), files.fileExists(atPath: supervisor.path) else {
        throw NSError(domain: "TongzhouLauncher", code: 2, userInfo: [NSLocalizedDescriptionKey: "稳定服务检查程序缺失；未启动或改用当前源码。"])
    }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: nodePath)
    process.arguments = [resolver.path, "preview", "--root", projectURL.path]
    process.currentDirectoryURL = projectURL
    var childEnvironment = env
    childEnvironment.removeValue(forKey: "NODE_OPTIONS")
    childEnvironment.removeValue(forKey: "NODE_PATH")
    process.environment = childEnvironment
    let (body, detail) = try capturedResolver(process, cancellation: cancellation)
    guard process.terminationStatus == 0,
          let value = try JSONSerialization.jsonObject(with: body) as? [String: Any],
          value["state"] as? String == "preview",
          value["launchAuthorized"] as? Bool == false,
          let source = value["sourceDirectory"] as? String,
          let data = value["dataDirectory"] as? String,
          let stable = value["stable"] as? Bool else {
        let message = String(decoding: detail, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        throw NSError(domain: "TongzhouLauncher", code: 3, userInfo: [NSLocalizedDescriptionKey: message.isEmpty ? "稳定服务检查失败；未改用当前源码。" : message])
    }
    let sourceURL = URL(fileURLWithPath: source)
    let required = ["package.json", "node_modules/tsx/package.json", "apps/server/src/main.ts", "apps/web/dist/index.html"]
    guard required.allSatisfy({ files.fileExists(atPath: sourceURL.appendingPathComponent($0).path) }) else {
        throw NSError(domain: "TongzhouLauncher", code: 5, userInfo: [NSLocalizedDescriptionKey: "已选源码的依赖或页面构建缺失，请先按 README 准备；未改用当前源码。"])
    }
    return LaunchSelection(sourceURL: sourceURL, dataURL: URL(fileURLWithPath: data),
                           nodePath: nodePath, pathDirs: taskPathDirs, stable: stable)
}

private func classicFailure(_ message: String) -> Error {
    NSError(domain: "TongzhouClassicMaintenance", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}
private func classicMatch(_ value: String, _ pattern: String) -> Bool {
    value.range(of: pattern, options: .regularExpression) != nil
}
private func classicIdentity(_ a: stat, _ b: stat) -> Bool {
    a.st_dev == b.st_dev && a.st_ino == b.st_ino && a.st_uid == b.st_uid && a.st_gid == b.st_gid &&
    a.st_mode == b.st_mode && a.st_nlink == b.st_nlink && a.st_size == b.st_size &&
    a.st_mtimespec.tv_sec == b.st_mtimespec.tv_sec && a.st_mtimespec.tv_nsec == b.st_mtimespec.tv_nsec &&
    a.st_ctimespec.tv_sec == b.st_ctimespec.tv_sec && a.st_ctimespec.tv_nsec == b.st_ctimespec.tv_nsec
}
private func classicCanonicalDirectory(_ url: URL) throws -> URL {
    let path = url.path
    guard path.hasPrefix("/"), URL(fileURLWithPath: path).standardizedFileURL.path == path,
          !path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
          let canonical = realpath(path, nil) else { throw classicFailure("目录无法准确核对；未继续更新。") }
    defer { free(canonical) }
    guard String(cString: canonical) == path else { throw classicFailure("更新目录不能经过符号链接。") }
    var at = path
    while true {
        var info = stat()
        guard lstat(at, &info) == 0, info.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR), info.st_mode & 0o022 == 0,
              info.st_uid == getuid() || info.st_uid == 0 else { throw classicFailure("更新目录的所有权或权限不安全。") }
        if at == "/" { break }; at = (at as NSString).deletingLastPathComponent
    }
    var root = stat()
    guard lstat(path, &root) == 0, root.st_uid == getuid() else { throw classicFailure("项目目录不属于当前用户。") }
    return url
}
private func classicPrivateBytes(_ url: URL) throws -> Data {
    _ = try classicCanonicalDirectory(url.deletingLastPathComponent())
    var before = stat()
    guard lstat(url.path, &before) == 0, before.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
          before.st_uid == getuid(), before.st_mode & 0o777 == 0o600, before.st_nlink == 1,
          before.st_size >= 0, before.st_size < 4096 else { throw classicFailure("更新记录不是当前用户的准确私有文件。") }
    let fd = open(url.path, O_RDONLY | O_NOFOLLOW)
    guard fd >= 0 else { throw classicFailure("无法安全读取更新记录。") }; defer { close(fd) }
    var opened = stat(), after = stat(), atPath = stat()
    guard fstat(fd, &opened) == 0, classicIdentity(before, opened) else { throw classicFailure("更新记录已变化。") }
    var buffer = [UInt8](repeating: 0, count: 4096), data = Data()
    while true {
        let count = Darwin.read(fd, &buffer, buffer.count)
        if count < 0 && errno == EINTR { continue }
        guard count >= 0 else { throw classicFailure("更新记录读取未完成。") }
        if count == 0 { break }; data.append(contentsOf: buffer.prefix(count))
        guard data.count < 4096 else { throw classicFailure("更新记录超过限制。") }
    }
    guard fstat(fd, &after) == 0, lstat(url.path, &atPath) == 0, classicIdentity(before, after), classicIdentity(before, atPath) else { throw classicFailure("更新记录在读取时变化。") }
    return data
}
private func classicObject(_ data: Data, keys: Set<String>? = nil) throws -> [String: Any] {
    guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          keys == nil || Set(value.keys) == keys! else { throw classicFailure("更新响应格式未通过检查。") }
    return value
}
private struct ClassicRootAnchor: Decodable { let format: String; let schemaVersion: Int; let projectRoot: String }
private func classicProjectRoot(_ bundle: URL) throws -> URL {
    _ = try classicCanonicalDirectory(bundle)
    _ = try classicCanonicalDirectory(bundle.appendingPathComponent("Contents"))
    let resources = bundle.appendingPathComponent("Contents/Resources")
    var resourceDirectory = stat()
    if lstat(resources.path, &resourceDirectory) == 0 { _ = try classicCanonicalDirectory(resources) }
    else if errno != ENOENT { throw classicFailure("应用资源目录无法核对。") }
    let resource = bundle.appendingPathComponent("Contents/Resources/project-root.json")
    var info = stat()
    if lstat(resource.path, &info) != 0 {
        guard errno == ENOENT else { throw classicFailure("项目位置记录无法读取；未改用其他目录。") }
        return try classicCanonicalDirectory(bundle.deletingLastPathComponent())
    }
    let bytes = try classicPrivateBytes(resource)
    _ = try classicObject(bytes, keys: ["format", "schemaVersion", "projectRoot"])
    let record = try JSONDecoder().decode(ClassicRootAnchor.self, from: bytes)
    guard record.format == "tongzhou-classic-project-root", record.schemaVersion == 1, record.projectRoot.hasPrefix("/"),
          URL(fileURLWithPath: record.projectRoot).path == record.projectRoot else { throw classicFailure("项目位置记录无效；未改用其他目录。") }
    return try classicCanonicalDirectory(URL(fileURLWithPath: record.projectRoot))
}
private struct ClassicProjectAccessSelection {
    private(set) var approved = false
    mutating func apply(_ selected: URL?, root: URL) throws -> Bool {
        approved = false
        guard let selected else { return false }
        let expected = try classicCanonicalDirectory(root)
        let actual = try classicCanonicalDirectory(selected)
        guard actual.path == expected.path else { throw classicFailure("请选择此应用绑定的准确项目文件夹；未访问其他目录或启动程序。") }
        approved = true
        return true
    }
}
private struct ClassicCandidate: Decodable, Equatable {
    let format: String; let schemaVersion: Int; let sourceDirectory: String; let sourceRef: String; let sourceHash: String
    static func parse(_ bytes: Data) throws -> ClassicCandidate {
        _ = try classicObject(bytes, keys: ["format", "schemaVersion", "sourceDirectory", "sourceRef", "sourceHash"])
        let record = try JSONDecoder().decode(ClassicCandidate.self, from: bytes)
        guard record.format == "tongzhou-classic-upgrade-candidate", record.schemaVersion == 1,
              classicMatch(record.sourceDirectory, #"^\.local/stable-services/[A-Za-z0-9][A-Za-z0-9._-]{0,100}/source$"#),
              classicMatch(record.sourceRef, "^[a-f0-9]{40}$"), classicMatch(record.sourceHash, "^[a-f0-9]{64}$") else { throw classicFailure("候选更新记录无效；未选择其他版本。") }
        return record
    }
}
private func classicCandidate(_ root: URL) throws -> ClassicCandidate {
    try ClassicCandidate.parse(classicPrivateBytes(root.appendingPathComponent(".local/classic-upgrade-candidate.json")))
}
private func classicMaintenanceNode(_ root: URL) throws -> URL {
    struct Pin: Decodable { let format: String; let schemaVersion: Int; let relativeExecutable: String; let version: String; let sha256: String }
    let bytes = try classicPrivateBytes(root.appendingPathComponent(".local/launcher-runtime.json"))
    _ = try classicObject(bytes, keys: ["format", "schemaVersion", "relativeExecutable", "version", "sha256"])
    let pin = try JSONDecoder().decode(Pin.self, from: bytes)
    #if arch(arm64)
    let expected = "1ee75375e33b94fc34b3b19aede049e11dae90efb63b374dc96d6bdace70c4b8"
    #else
    let expected = "47483a524a057d93e246bb0e63867e2b4d189810aef53a6978d9e708a3d0f453"
    #endif
    let parts = pin.relativeExecutable.split(separator: "/", omittingEmptySubsequences: false)
    guard pin.format == "tongzhou-project-node", pin.schemaVersion == 1, pin.version == "24.16.0", pin.sha256 == expected,
          pin.relativeExecutable.hasPrefix(".local/"), pin.relativeExecutable.hasSuffix("/bin/node"), pin.relativeExecutable.utf8.count <= 1024,
          !pin.relativeExecutable.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 || $0 == "\\" }),
          parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw classicFailure("更新需要已核验的同舟固定 Node 环境。") }
    let node = root.appendingPathComponent(pin.relativeExecutable)
    _ = try classicCanonicalDirectory(node.deletingLastPathComponent())
    var before = stat(), opened = stat(), after = stat(), atPath = stat()
    guard lstat(node.path, &before) == 0, before.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG), before.st_uid == getuid(),
          before.st_nlink == 1, before.st_mode & 0o022 == 0, before.st_mode & 0o100 != 0, before.st_size <= 300 * 1024 * 1024 else { throw classicFailure("固定 Node 文件无法安全核对。") }
    let fd = open(node.path, O_RDONLY | O_NOFOLLOW); guard fd >= 0 else { throw classicFailure("固定 Node 无法读取。") }; defer { close(fd) }
    guard fstat(fd, &opened) == 0, classicIdentity(before, opened) else { throw classicFailure("固定 Node 已变化。") }
    var hash = SHA256(), buffer = [UInt8](repeating: 0, count: 1024 * 1024), readBytes: off_t = 0
    while true { let count = Darwin.read(fd, &buffer, buffer.count); if count < 0 && errno == EINTR { continue }; guard count >= 0 else { throw classicFailure("固定 Node 读取未完成。") }; if count == 0 { break }; readBytes += off_t(count); guard readBytes <= before.st_size else { throw classicFailure("固定 Node 读取期间改变。") }; hash.update(data: Data(buffer.prefix(count))) }
    guard fstat(fd, &after) == 0, lstat(node.path, &atPath) == 0, classicIdentity(before, after), classicIdentity(before, atPath),
          hash.finalize().map({ String(format: "%02x", $0) }).joined() == expected else { throw classicFailure("固定 Node 摘要不符；未改用系统 Node。") }
    guard try classicPrivateBytes(root.appendingPathComponent(".local/launcher-runtime.json")) == bytes else { throw classicFailure("固定环境记录已变化。") }
    return node
}
private func classicArguments(_ root: URL, _ command: String, fields: [String]) -> [String] {
    ["--experimental-transform-types", "--import", root.appendingPathComponent("scripts/distribution/classic-typescript-runtime.mjs").path,
     root.appendingPathComponent("scripts/distribution/classic-upgrade-cli.ts").path, command, "--root", root.path] + fields
}
private struct ClassicPreview {
    let selectorHash: String; let priorSource: String; let priorData: String
    static func parse(_ bytes: Data, root: URL, candidate: ClassicCandidate) throws -> ClassicPreview {
        let value = try classicObject(bytes)
        guard value["state"] as? String == "preview", value["command"] as? String == "preview", value["launchAuthorized"] as? Bool == false,
              value["projectRoot"] as? String == root.path, value["sourceDirectory"] as? String == candidate.sourceDirectory,
              value["sourceRef"] as? String == candidate.sourceRef, value["expectedSourceHash"] as? String == candidate.sourceHash,
              let selector = value["expectedSelectorHash"] as? String, classicMatch(selector, "^[a-f0-9]{64}$"),
              let prior = value["prior"] as? [String: Any], let source = prior["sourceDirectory"] as? String, let data = prior["dataDirectory"] as? String,
              source.hasPrefix(root.path + "/.local/"), data.hasPrefix(root.path + "/.local/daily-data/") else { throw classicFailure("候选与只读预览不一致；未执行更新。") }
        return ClassicPreview(selectorHash: selector, priorSource: source, priorData: data)
    }
}
private struct ClassicMaintenanceResult { let code: Int32; let normalExit: Bool; let body: Data; let complete: Bool }
private struct ClassicTerminal {
    let state: String; let operationId: String?
    static func parse(_ result: ClassicMaintenanceResult, command: String, root: URL) throws -> ClassicTerminal {
        guard result.complete, result.normalExit else { throw classicFailure("维护输出或退出状态未完整核实。") }
        let frame = try classicObject(result.body), state = frame["state"] as? String ?? ""
        guard ["upgrade", "recover"].contains(command), frame["command"] as? String == command,
              frame["launchAuthorized"] as? Bool == false || state == "error" else { throw classicFailure("维护响应未通过检查。") }
        var operation: String?
        if let id = frame["operationId"] as? String {
            guard classicMatch(id, "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$"),
                  frame["journalPath"] as? String == root.appendingPathComponent(".local/classic-upgrades/\(id)/intent.json").path else { throw classicFailure("作业编号与位置不一致；未猜测其他作业。") }
            operation = id
        }
        if state == "error", result.code == 1 { return ClassicTerminal(state: state, operationId: operation) }
        guard operation != nil, (result.code == 0 && state == "published") ||
              (result.code == 2 && (state == "rescued" || command == "recover" && ["recovered", "cancelled"].contains(state))) else { throw classicFailure("维护终态未准确取得。") }
        return ClassicTerminal(state: state, operationId: operation)
    }
}
/** No deadline, signal, retry or cancellation of a mutating maintenance child.
 * Output is bounded but continuously drained; completion requires real exit
 * and both pipe EOFs. A timer is only a user-facing observation reminder. */
private final class ClassicMaintenanceObservation {
    let process: Process
    init(_ process: Process) { self.process = process }
    func start(completion: @escaping (ClassicMaintenanceResult) -> Void) throws {
        let output = Pipe(), errors = Pipe(), capture = ResolverCapture(), readers = DispatchGroup(), ended = DispatchSemaphore(value: 0)
        process.standardInput = FileHandle.nullDevice; process.standardOutput = output; process.standardError = errors
        process.terminationHandler = { _ in ended.signal() }
        try process.run(); try? output.fileHandleForWriting.close(); try? errors.fileHandleForWriting.close()
        for (handle, errorStream) in [(output.fileHandleForReading, false), (errors.fileHandleForReading, true)] {
            readers.enter(); DispatchQueue.global(qos: .userInitiated).async {
                defer { try? handle.close(); readers.leave() }
                do { while let bytes = try handle.read(upToCount: 4096), !bytes.isEmpty { if !errorStream { _ = capture.append(bytes, errorStream: false) } } }
                catch { capture.markReadFailure() }
            }
        }
        DispatchQueue.global(qos: .userInitiated).async {
            ended.wait(); readers.wait(); let (body, _, overflow, readFailed) = capture.result()
            completion(ClassicMaintenanceResult(code: self.process.terminationStatus, normalExit: self.process.terminationReason == .exit, body: body, complete: !overflow && !readFailed))
        }
    }
}

// This is a local registration conversation, never a command terminal. Only
// two directory answers are supplied from native pickers; every file/approval
// answer remains an explicit line entered by the person.
private struct ClassicWorkspaceDirectories {
    private(set) var original: URL?
    private(set) var copyRoot: URL?
    mutating func selectOriginal(_ value: URL?) throws -> Bool {
        original = nil; copyRoot = nil
        guard let value else { return false }
        original = try selectedDirectory(value); return true
    }
    mutating func selectCopy(_ value: URL?) throws -> Bool {
        copyRoot = nil
        guard let value, let original else { self.original = nil; return false }
        let selected = try selectedDirectory(value)
        guard selected.path != original.path, !selected.path.hasPrefix(original.path + "/"), !original.path.hasPrefix(selected.path + "/") else {
            throw classicFailure("原目录和工作副本根必须分开，不能互相包含。")
        }
        copyRoot = selected; return true
    }
    private func selectedDirectory(_ value:URL) throws -> URL {
        let selected = try classicCanonicalDirectory(value)
        // The existing register CLI trims its line answers. Refuse a path it
        // would reinterpret rather than silently selecting a different folder.
        let trimmed = selected.path.trimmingCharacters(in:.whitespacesAndNewlines.union(CharacterSet(charactersIn:"\u{FEFF}")))
        guard trimmed == selected.path else { throw classicFailure("目录名末尾的空白无法由当前登记入口准确表示；请选择其他目录。") }
        return selected
    }
}
private struct ClassicWorkspacePromptRelay {
    let original: String
    let copyRoot: String
    private(set) var answers = 0
    mutating func answer(_ transcript: String) -> String? {
        if answers == 0, transcript.contains("原目录绝对路径：") { answers = 1; return original + "\n" }
        if answers == 1, transcript.contains("工作副本根绝对路径（已存在、与原目录分开）：") { answers = 2; return copyRoot + "\n" }
        return nil
    }
}
private enum ClassicWorkspaceAction: String {
    case register, receive, writeback
    var title:String { switch self {
        case .register:return "本机工作副本"
        case .receive:return "取回已采纳文稿"
        case .writeback:return "写回已准备副本"
    } }
    var instructions:String { switch self {
        case .register:return "目录已选择。逐项填写文件白名单；登记和上传均需你明确确认，不启动 Agent。"
        case .receive:return "按提示选择已登记目录和准确已采纳版本；只建立工作副本，原件不变。所有编号与确认均由你输入，不启动 Agent。"
        case .writeback:return "按提示选择已准备副本、核对固定差异，再明确确认写回。此窗口不会自动选择副本或回答确认，不启动 Agent。"
    } }
}
private struct ClassicWorkspacePreview: Decodable {
    let format: String; let schemaVersion: Int; let state: String
    let projectRoot: String; let sourceDirectory: String; let dataDirectory: String
    let executorParent: String; let executorDirectory: String
    let selectorHash: String; let leaseHash: String; let bindingHash: String
    let launchAuthorized: Bool; let message: String
    let availableActions: [String]?
    func supports(_ action:ClassicWorkspaceAction)->Bool { availableActions?.contains(action.rawValue) ?? (action == .register) }
    static func parse(_ data: Data, root: URL) throws -> ClassicWorkspacePreview {
        let fields=try classicObject(data)
        var keys:Set<String> = ["format","schemaVersion","state","projectRoot","sourceDirectory","dataDirectory","executorParent","executorDirectory","selectorHash","leaseHash","bindingHash","launchAuthorized","message"]
        if fields["availableActions"] != nil { keys.insert("availableActions") }; _ = try classicObject(data,keys:keys)
        let value = try JSONDecoder().decode(Self.self, from: data)
        guard value.format == "tongzhou-classic-workspace-entry", value.schemaVersion == 1,
              ["ready","needs-device"].contains(value.state), !value.launchAuthorized, value.projectRoot == root.path,
              value.sourceDirectory.hasPrefix(root.path + "/.local/"),
              value.dataDirectory == root.appendingPathComponent(".local").path || value.dataDirectory.hasPrefix(root.path + "/.local/daily-data/"),
              value.executorParent == root.appendingPathComponent(".local").path,
              value.executorDirectory == root.appendingPathComponent(".local/executor-device").path,
              [value.selectorHash,value.leaseHash,value.bindingHash].allSatisfy({ classicMatch($0,"^[a-f0-9]{64}$") }),
              value.availableActions == nil || value.availableActions == ["register"] || value.availableActions == ["register","receive","writeback"] else {
            throw classicFailure("本机工作副本响应未绑定当前日常版本；未打开登记。")
        }
        return value
    }
}
private func classicWorkspaceArguments(_ root: URL, bindingHash: String? = nil, action:ClassicWorkspaceAction = .register) -> [String] {
    ["--experimental-transform-types", "--import", root.appendingPathComponent("scripts/distribution/classic-typescript-runtime.mjs").path,
     root.appendingPathComponent("scripts/distribution/classic-workspace-cli.ts").path,
     bindingHash == nil ? "--inspect" : "--run", "--root", root.path] + (bindingHash.map { ["--expected-binding-hash",$0] } ?? []) + (bindingHash != nil && action != .register ? ["--action",action.rawValue] : [])
}
private final class ClassicWorkspaceSession {
    let process: Process
    private var master: Int32 = -1
    private var stopped = false
    private var relay: ClassicWorkspacePromptRelay?
    private var transcript = Data()
    private var complete = true
    init(process: Process, original: URL, copyRoot: URL) {
        self.process = process; self.relay = ClassicWorkspacePromptRelay(original: original.path, copyRoot: copyRoot.path)
    }
    init(process:Process) { self.process=process; self.relay=nil }
    func start(output: @escaping (String) -> Void, completion: @escaping (Int32, Bool) -> Void) throws {
        var slave: Int32 = -1
        guard openpty(&master, &slave, nil, nil, nil) == 0 else { throw classicFailure("本机交互窗未准备好；尚未登记。") }
        _ = fcntl(master, F_SETFD, FD_CLOEXEC); _ = fcntl(slave, F_SETFD, FD_CLOEXEC)
        let input = FileHandle(fileDescriptor: slave, closeOnDealloc: true), done = DispatchGroup()
        process.standardInput = input; process.standardOutput = input; process.standardError = input
        done.enter(); process.terminationHandler = { _ in done.leave() }
        do { try process.run() } catch { done.leave(); try? input.close(); Darwin.close(master); master = -1; throw error }
        try? input.close()
        let fd = master
        done.enter()
        DispatchQueue.global(qos:.userInitiated).async {
            defer { done.leave() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while true {
                let count = Darwin.read(fd, &buffer, buffer.count)
                if count < 0 && errno == EINTR { continue }
                if count == 0 || count < 0 && errno == EIO { break }
                if count < 0 { DispatchQueue.main.async { self.complete = false }; break }
                let bytes = Data(buffer.prefix(count))
                DispatchQueue.main.async {
                    guard self.transcript.count + bytes.count <= 512 * 1024 else { self.complete = false; return }
                    self.transcript.append(bytes)
                    let text = String(decoding:self.transcript,as:UTF8.self)
                    output(String(text.suffix(30_000)))
                    if let answer = self.relay?.answer(text) { self.send(answer) }
                }
            }
        }
        done.notify(queue:.main) {
            Darwin.close(fd); self.master = -1
            completion(self.process.terminationStatus, self.complete && self.process.terminationReason == .exit)
        }
    }
    func send(_ value: String) {
        guard master >= 0, process.isRunning, let bytes = value.data(using:.utf8) else { return }
        bytes.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var written = 0
            while written < bytes.count {
                let count = Darwin.write(master,base.advanced(by:written),bytes.count-written)
                if count < 0 && errno == EINTR { continue }
                if count <= 0 { complete = false; break }; written += count
            }
        }
    }
    func submit(_ line: String) throws {
        guard line.utf8.count <= 4096, !line.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else { throw classicFailure("请每次输入一行文件名或确认文字。") }
        guard relay == nil || relay?.answers == 2 else { throw classicFailure("正在等待固定目录提示，请稍候。") }
        send(line + "\n")
    }
    func cancel() { guard process.isRunning, !stopped else { return }; stopped = true; process.interrupt() }
}

final class Launcher: NSObject, NSApplicationDelegate, NSWindowDelegate {
    // A separate control window must never start, own or stop the daily service.
    private let workspaceOnly = CommandLine.arguments.contains("--workspace-only") || Bundle.main.object(forInfoDictionaryKey:"TongzhouWorkspaceOnly") as? Bool == true
    private let pageURL = URL(string: "http://127.0.0.1:4317/")!
    private let healthURL = URL(string: "http://127.0.0.1:4317/api/bootstrap-status")!
    private var projectURL = Bundle.main.bundleURL.deletingLastPathComponent()
    private var window: NSWindow!
    private var statusLabel: NSTextField!
    private var outputView: NSTextView!
    private var startButton: NSButton!
    private var stopButton: NSButton!
    private var updateButton: NSButton!
    private var recoveryButton: NSButton!
    private var workspaceButton: NSButton!
    private var workspaceReceiveButton: NSButton!
    private var workspaceWritebackButton: NSButton!
    private var selectingWorkspace = false
    private var workspaceSession: ClassicWorkspaceSession?
    private var workspacePanel: NSPanel?
    private var workspaceOutput: NSTextView?
    private var workspaceInput: NSTextField?
    private var workspaceSend: NSButton?
    private var workspaceCancel: NSButton?
    private var server: Process?
    private var outputPipe: Pipe?
    private var waitingToQuit = false
    private var closingRequested = false
    private var preparing = false
    private let resolverCancellation = ResolverCancellation()
    private var openedPage = false
    private var maintenance: ClassicMaintenanceObservation?
    private var maintenanceUnverified = false
    private var knownOperationId: String?
    private var afterOwnedStop: (() -> Void)?
    private var serviceStopRequested = false
    private var locationReady = false
    private var projectAccess = ClassicProjectAccessSelection()
    private var selectingProjectAccess = false
    private var selectedProjectAccessURL: URL?
    private var selectedProjectAccessScoped = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        makeWindow()
        do {
            projectURL = try classicProjectRoot(Bundle.main.bundleURL)
            let home = try classicCanonicalDirectory(URL(fileURLWithPath: NSHomeDirectory()))
            guard FileManager.default.changeCurrentDirectoryPath(home.path) else { throw classicFailure("无法进入本人的主目录；未启动程序。") }
            locationReady = true
            requestProjectAccess()
        } catch {
            setStatus("项目位置检查未通过")
            appendOutput("\(error.localizedDescription)\n")
            startButton.isEnabled = false; updateButton.isEnabled = false; recoveryButton.isEnabled = false
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if selectingWorkspace || workspaceSession != nil {
            showNotice("本机目录选择或登记交互仍在进行。请先在该窗口取消或等待准确结束；不会重复登记或强制关闭。")
            return .terminateCancel
        }
        if maintenance != nil {
            showNotice("维护仍在进行，结果尚未核实。请保留窗口或最小化；不会强制终止、重试或重新迁移。")
            return .terminateCancel
        }
        if workspaceOnly { return .terminateNow }
        afterOwnedStop = nil
        closingRequested = true
        resolverCancellation.cancel()
        guard let server, server.isRunning else { return .terminateNow }
        waitingToQuit = true
        setStatus("正在停止协作台…")
        requestOwnedStop(server)
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            guard let self, self.waitingToQuit else { return }
            self.waitingToQuit = false
            self.closingRequested = false
            self.setStatus("尚未确认服务已停止；请稍后再试")
            NSApp.reply(toApplicationShouldTerminate: false)
        }
        return .terminateLater
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        NSApp.terminate(nil)
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        if selectedProjectAccessScoped { selectedProjectAccessURL?.stopAccessingSecurityScopedResource() }
    }

    @objc private func openPage() {
        if !NSWorkspace.shared.open(pageURL) {
            appendOutput("无法自动打开浏览器。可手动访问 http://127.0.0.1:4317/\n")
        }
    }

    @objc private func startAgain() {
        guard locationReady, server == nil, maintenance == nil, !maintenanceUnverified else { return }
        if workspaceOnly { if !projectAccess.approved { requestProjectAccess() }; return }
        if projectAccess.approved { beginStartup() } else { requestProjectAccess() }
    }

    private func requestProjectAccess() {
        guard locationReady, !preparing, !selectingProjectAccess, server == nil, maintenance == nil else { return }
        selectingProjectAccess = true
        setStatus("选择项目文件夹以继续；尚未读取项目配置")
        maintenanceControls()
        let panel = NSOpenPanel()
        panel.title = "选择同舟项目文件夹"
        panel.message = "仅选择此应用绑定的项目文件夹，供本次打开使用。不会修改系统文稿访问权限。\n\(projectURL.path)"
        panel.prompt = "选择此项目"
        panel.canChooseFiles = false; panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false; panel.canCreateDirectories = false; panel.resolvesAliases = false
        panel.canDownloadUbiquitousContents = false; panel.canResolveUbiquitousConflicts = false
        panel.directoryURL = projectURL
        panel.beginSheetModal(for: window) { [weak self] response in
            panel.orderOut(nil)
            guard let self, !self.closingRequested else { return }
            self.selectingProjectAccess = false
            let selected = response == .OK ? panel.url : nil
            let scoped = selected?.startAccessingSecurityScopedResource() ?? false
            do {
                guard try self.projectAccess.apply(selected, root: self.projectURL) else {
                    self.setStatus("尚未选择项目；点击“选择项目文件夹…”可继续")
                    self.maintenanceControls(); return
                }
                self.selectedProjectAccessURL = selected; self.selectedProjectAccessScoped = scoped
                self.maintenanceControls()
                if self.workspaceOnly { self.setStatus("仅工作副本窗口；不会启动或停止日常服务") }
                else { self.beginStartup() }
            } catch {
                if scoped { selected?.stopAccessingSecurityScopedResource() }
                self.setStatus("项目选择未通过；尚未启动")
                self.appendOutput("\(error.localizedDescription)\n"); self.maintenanceControls()
            }
        }
    }

    @objc private func stopServer() {
        guard !workspaceOnly, maintenance == nil, let server, server.isRunning else { return }
        stopButton.isEnabled = false
        setStatus("正在停止协作台…")
        requestOwnedStop(server)
    }
    private func requestOwnedStop(_ process: Process) {
        guard server === process, process.isRunning, !serviceStopRequested else { return }
        serviceStopRequested = true; process.terminate()
    }
    private func showNotice(_ message: String) {
        let alert = NSAlert(); alert.messageText = "同舟日常更新"; alert.informativeText = message; alert.runModal()
    }
    private func confirm(_ title: String, _ message: String, action: String) -> Bool {
        let alert = NSAlert(); alert.messageText = title; alert.informativeText = message
        alert.addButton(withTitle: action); alert.addButton(withTitle: "取消")
        return alert.runModal() == .alertFirstButtonReturn
    }
    private func maintenanceControls() {
        let free = locationReady && !selectingProjectAccess && !selectingWorkspace && workspaceSession == nil && !preparing && maintenance == nil && afterOwnedStop == nil
        startButton.title = projectAccess.approved ? (workspaceOnly ? "仅工作副本窗口" : "重新检查并启动") : "选择项目文件夹…"
        updateButton.isEnabled = !workspaceOnly && free && projectAccess.approved && !maintenanceUnverified
        recoveryButton.isEnabled = !workspaceOnly && free && projectAccess.approved
        startButton.isEnabled = free && server == nil && !maintenanceUnverified && (!workspaceOnly || !projectAccess.approved)
        stopButton.isEnabled = !workspaceOnly && free && server?.isRunning == true && !serviceStopRequested
        workspaceButton.isEnabled = free && projectAccess.approved && !maintenanceUnverified
        workspaceReceiveButton.isEnabled = workspaceButton.isEnabled
        workspaceWritebackButton.isEnabled = workspaceButton.isEnabled
    }
    @objc private func chooseWorkspace() {
        guard workspaceButton.isEnabled, workspacePanel == nil else { return }
        selectingWorkspace = true; maintenanceControls()
        var selected = ClassicWorkspaceDirectories()
        workspaceFolder("选择原目录", message:"仅暂存你选择的路径，不登记、不读取正文。取消即可返回。") { [weak self] original in
            guard let self else { return }
            do {
                guard try selected.selectOriginal(original) else { self.finishWorkspaceSelection(); return }
                self.workspaceFolder("选择独立工作副本根", message:"选择一个已存在、与原目录分开的文件夹。随后逐项选择文件并确认，不会启动 Agent。") { [weak self] copy in
                    guard let self else { return }
                    do {
                        guard try selected.selectCopy(copy), let original = selected.original, let copies = selected.copyRoot else { self.finishWorkspaceSelection(); return }
                        self.selectingWorkspace = false
                        self.inspectWorkspace(action:.register,original:original,copyRoot:copies)
                    } catch { self.finishWorkspaceSelection(); self.showNotice(error.localizedDescription) }
                }
            } catch { self.finishWorkspaceSelection(); self.showNotice(error.localizedDescription) }
        }
    }
    @objc private func receiveWorkspace() {
        guard workspaceReceiveButton.isEnabled, workspacePanel == nil else { return }
        inspectWorkspace(action:.receive)
    }
    @objc private func writebackWorkspace() {
        guard workspaceWritebackButton.isEnabled, workspacePanel == nil else { return }
        inspectWorkspace(action:.writeback)
    }
    private func workspaceFolder(_ title:String,message:String,completion:@escaping (URL?)->Void) {
        let picker = NSOpenPanel(); picker.title = title; picker.message = message; picker.prompt = "选择此目录"
        picker.canChooseFiles = false; picker.canChooseDirectories = true; picker.allowsMultipleSelection = false
        picker.canCreateDirectories = false; picker.resolvesAliases = false
        picker.canDownloadUbiquitousContents = false; picker.canResolveUbiquitousConflicts = false
        picker.beginSheetModal(for:window) { response in picker.orderOut(nil); completion(response == .OK ? picker.url : nil) }
    }
    private func finishWorkspaceSelection() {
        selectingWorkspace = false; setStatus("本机目录选择已取消；未登记、上传或修改原件")
        maintenanceControls()
    }
    private func workspaceEnvironment(_ node:URL)->[String:String] {
        ["HOME":NSHomeDirectory(),"USER":NSUserName(),"LOGNAME":NSUserName(),
         "PATH":node.deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin",
         "LANG":"zh_CN.UTF-8","NODE_NO_WARNINGS":"1","TERM":"dumb"]
    }
    private func inspectWorkspace(action:ClassicWorkspaceAction,original:URL?=nil,copyRoot:URL?=nil) {
        guard !preparing, maintenance == nil, workspaceSession == nil else { return }
        preparing = true; maintenanceControls(); setStatus("正在只读核对当前日常版本和原本机身份…")
        let root = projectURL
        DispatchQueue.global(qos:.userInitiated).async { [weak self] in
            do {
                let node = try classicMaintenanceNode(root), probe = Process()
                probe.executableURL = node; probe.arguments = classicWorkspaceArguments(root)
                probe.currentDirectoryURL = root; probe.environment = self?.workspaceEnvironment(node)
                let (body,_) = try capturedResolver(probe)
                guard probe.terminationReason == .exit, [Int32(0),Int32(2)].contains(probe.terminationStatus) else { throw classicFailure("本机工作副本检查未完成；未打开登记或创建身份。") }
                let preview = try ClassicWorkspacePreview.parse(body,root:root)
                DispatchQueue.main.async {
                    guard let self else { return }; self.preparing = false
                    if preview.state == "needs-device" { self.setStatus("此经典安装尚无本机设备身份"); self.showNotice(preview.message); self.maintenanceControls(); return }
                    guard preview.supports(action) else {
                        self.setStatus("当前日常版尚不支持这项操作")
                        self.showNotice("请先正常更新日常版，再取回已采纳文稿或选择副本写回；未执行旧版命令或自动重试。")
                        self.maintenanceControls(); return
                    }
                    do { try self.openWorkspaceInteraction(node:node,preview:preview,action:action,original:original,copyRoot:copyRoot) }
                    catch { self.workspaceSession = nil; self.setStatus("本机工作副本交互未启动"); self.showNotice(error.localizedDescription) }
                    self.maintenanceControls()
                }
            } catch {
                DispatchQueue.main.async {
                    guard let self else { return }; self.preparing = false; self.setStatus("本机工作副本检查未通过")
                    self.showNotice(error.localizedDescription); self.maintenanceControls()
                }
            }
        }
    }
    private func openWorkspaceInteraction(node:URL,preview:ClassicWorkspacePreview,action:ClassicWorkspaceAction,original:URL?,copyRoot:URL?) throws {
        guard workspaceSession == nil, workspacePanel == nil else { throw classicFailure("本机登记交互已经打开；请先核实原结果。") }
        let panel = NSPanel(contentRect:NSRect(x:0,y:0,width:690,height:460),styleMask:[.titled],backing:.buffered,defer:false)
        panel.title = action.title + " · 本人确认"
        guard let view = panel.contentView else { throw classicFailure("本机交互窗未准备好。") }
        let hint = NSTextField(wrappingLabelWithString:action.instructions)
        hint.frame = NSRect(x:18,y:398,width:654,height:48); view.addSubview(hint)
        let scroll = NSScrollView(frame:NSRect(x:18,y:113,width:654,height:275)); scroll.hasVerticalScroller = true; scroll.borderType = .bezelBorder
        let output = NSTextView(frame:scroll.bounds); output.isEditable = false; output.isRichText = false; output.font = .monospacedSystemFont(ofSize:12,weight:.regular)
        scroll.documentView = output; view.addSubview(scroll)
        let input = NSTextField(frame:NSRect(x:18,y:71,width:522,height:28)); input.placeholderString = "每次输入一行编号、文件名或确认文字；留空也须点发送"
        input.target = self; input.action = #selector(sendWorkspaceLine); view.addSubview(input)
        let send = NSButton(title:"发送这一行",target:self,action:#selector(sendWorkspaceLine)); send.frame = NSRect(x:548,y:68,width:125,height:32); send.bezelStyle = .rounded; view.addSubview(send)
        let cancel = NSButton(title:"取消本次交互",target:self,action:#selector(cancelWorkspaceInteraction)); cancel.frame = NSRect(x:18,y:20,width:160,height:32); cancel.bezelStyle = .rounded; view.addSubview(cancel)
        let process = Process(); process.executableURL = node
        process.arguments = classicWorkspaceArguments(projectURL,bindingHash:preview.bindingHash,action:action)
        process.currentDirectoryURL = projectURL; process.environment = workspaceEnvironment(node)
        let session:ClassicWorkspaceSession
        if action == .register {
            guard let original, let copyRoot else { throw classicFailure("登记目录尚未准确选择；未开始交互。") }
            session=ClassicWorkspaceSession(process:process,original:original,copyRoot:copyRoot)
        } else { session=ClassicWorkspaceSession(process:process) }
        workspacePanel = panel; workspaceOutput = output; workspaceInput = input; workspaceSend = send; workspaceCancel = cancel; workspaceSession = session
        do {
            try session.start(output:{ [weak self] text in
                guard let self, self.workspaceSession === session else { return }
                self.workspaceOutput?.string = text; self.workspaceOutput?.scrollToEndOfDocument(nil)
            },completion:{ [weak self] code,complete in
                guard let self, self.workspaceSession === session else { return }
                self.workspaceSession = nil; self.workspaceInput?.isEnabled = false; self.workspaceSend?.isEnabled = false
                self.workspaceCancel?.title = "关闭交互窗"; self.workspaceCancel?.action = #selector(Launcher.closeWorkspaceInteraction)
                self.workspaceCancel?.isEnabled = true
                self.workspaceOutput?.string += complete && code == 0 ? "\n交互已正常结束；是否登记、取回或写回以上方明确结果为准。" : "\n本次交互未正常完成或已取消；保留已有结果，不自动重试。"
                self.setStatus(complete && code == 0 ? "本机工作副本交互已结束" : "本机工作副本结果请核实；未重试")
                self.maintenanceControls()
            })
            window.beginSheet(panel); setStatus(action.title + "：请逐项核对并本人确认")
        } catch { workspaceSession = nil; workspacePanel = nil; throw error }
    }
    @objc private func sendWorkspaceLine() {
        guard let session = workspaceSession, let input = workspaceInput else { return }
        do { try session.submit(input.stringValue); input.stringValue = "" }
        catch { showNotice(error.localizedDescription) }
    }
    @objc private func cancelWorkspaceInteraction() {
        workspaceSession?.cancel(); workspaceSend?.isEnabled = false; workspaceInput?.isEnabled = false
        workspaceCancel?.isEnabled = false; setStatus("已请求取消本次登记交互；等待准确退出，不重复发送")
    }
    @objc private func closeWorkspaceInteraction() {
        guard workspaceSession == nil, let panel = workspacePanel else { return }
        window.endSheet(panel); panel.orderOut(nil); workspacePanel = nil
        workspaceOutput = nil; workspaceInput = nil; workspaceSend = nil; workspaceCancel = nil; maintenanceControls()
    }
    private func runClassic(_ command: String, fields: [String], completion: @escaping (ClassicMaintenanceResult) -> Void) {
        guard !workspaceOnly, locationReady, projectAccess.approved, !selectingProjectAccess, maintenance == nil, !preparing, afterOwnedStop == nil else { return }
        preparing = true; maintenanceControls(); setStatus(command == "preview" ? "正在只读预览更新…" : command == "status" ? "正在只读核对指定作业…" : "正在核对固定维护环境…")
        let root = projectURL
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let checked = Result { try classicMaintenanceNode(root) }
            DispatchQueue.main.async {
                guard let self, !self.closingRequested else { return }
                self.preparing = false
                do {
                    let node = try checked.get(), process = Process()
                    process.executableURL = node; process.arguments = classicArguments(root, command, fields: fields)
                    process.currentDirectoryURL = URL(fileURLWithPath: NSHomeDirectory())
                    process.environment = ["HOME": NSHomeDirectory(), "USER": NSUserName(), "LOGNAME": NSUserName(),
                        "PATH": node.deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin",
                        "NODE_NO_WARNINGS": "1", "LANG": "en_US.UTF-8"]
                    let observation = ClassicMaintenanceObservation(process); self.maintenance = observation; self.maintenanceControls()
                    if command == "upgrade" { self.knownOperationId = nil }
                    self.setStatus(command == "upgrade" ? "正在备份、核验并更新；请保留窗口…" : command == "recover" ? "正在核实原作业并安全救援；不会重跑升级…" : "正在只读核对…")
                    try observation.start { [weak self] result in
                        DispatchQueue.main.async {
                            guard let self, self.maintenance === observation else { return }
                            self.maintenance = nil; completion(result); self.maintenanceControls()
                        }
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
                        guard let self, self.maintenance === observation else { return }
                        self.setStatus("操作仍在进行，结果待核实；未终止或重试")
                    }
                } catch {
                    self.maintenance = nil; self.setStatus("维护检查未完成")
                    self.appendOutput("\(error.localizedDescription)\n"); self.maintenanceControls()
                }
            }
        }
    }
    @objc private func updateDaily() {
        guard !workspaceOnly, projectAccess.approved, !selectingProjectAccess, !maintenanceUnverified, server == nil || server?.isRunning == true else { return }
        do { previewUpdate(try classicCandidate(projectURL)) }
        catch { showNotice(error.localizedDescription) }
    }
    private func previewUpdate(_ candidate: ClassicCandidate) {
        runClassic("preview", fields: ["--source", candidate.sourceDirectory, "--source-ref", candidate.sourceRef]) { [weak self] result in
            guard let self else { return }
            do {
                guard result.complete, result.normalExit, result.code == 0, try classicCandidate(self.projectURL) == candidate else { throw classicFailure("候选预览未完整取得或版本已变化；未执行更新。") }
                let preview = try ClassicPreview.parse(result.body, root: self.projectURL, candidate: candidate)
                let details = "原程序：\(preview.priorSource)\n原资料：\(preview.priorData)\n新程序：\(self.projectURL.appendingPathComponent(candidate.sourceDirectory).path)\n\n原件保留，更新使用独立副本；失败会保留作业供核实。"
                if let owned = self.server, owned.isRunning {
                    guard self.confirm("先正常停止本窗口的服务？", details + "\n\n只停止本窗口持有的服务；实际退出后重新预览，再确认更新。", action: "正常停止并重新预览") else { return }
                    self.afterOwnedStop = { [weak self] in self?.previewUpdate(candidate) }
                    self.setStatus("正在等待本窗口服务正常保存并退出…"); self.maintenanceControls(); self.requestOwnedStop(owned)
                    return
                }
                self.checkHealth { [weak self] ready in
                    guard let self else { return }
                    if ready { self.showNotice("日常服务由其他窗口启动。请先在原窗口正常停止；这里不会按端口或进程号结束它。"); return }
                    guard self.confirm("确认更新日常工作台？", details + "\n\n此次只按当前预览的准确版本执行，不调用 Agent 或重放旧任务。", action: "确认更新") else { return }
                    do { guard try classicCandidate(self.projectURL) == candidate else { throw classicFailure("候选已变化，请重新预览。") } }
                    catch { self.showNotice(error.localizedDescription); return }
                    self.runClassic("upgrade", fields: ["--source", candidate.sourceDirectory, "--source-ref", candidate.sourceRef,
                        "--expected-selector-hash", preview.selectorHash, "--expected-source-hash", candidate.sourceHash, "--confirm-upgrade"]) { [weak self] in self?.finishClassic($0, command: "upgrade") }
                }
            } catch { self.setStatus("只读预览未通过"); self.showNotice(error.localizedDescription) }
        }
    }
    private func finishClassic(_ result: ClassicMaintenanceResult, command: String) {
        do {
            let terminal = try ClassicTerminal.parse(result, command: command, root: projectURL)
            if let operation = terminal.operationId {
                knownOperationId = operation; appendOutput("准确作业编号：\(operation)\n")
            }
            let state = terminal.state
            guard state != "error" else { throw classicFailure("操作未完成。请保留原资料，只读查看准确作业状态；不要重复更新。") }
            maintenanceUnverified = false
            setStatus(state == "published" ? "更新结果已核实，重新检查启动…" : state == "cancelled" ? "原作业已取消，重新检查启动…" : "已核实原版本救援副本，重新检查启动…")
            beginStartup()
        } catch {
            maintenanceUnverified = true; setStatus("维护结果待核实；未重试或重新启动")
            showNotice(error.localizedDescription + (knownOperationId.map { "\n作业编号：\($0)\n可点击“查看/恢复作业…”只读核对。" } ?? "\n没有准确作业编号，不能猜测或扫描最新作业。"))
        }
    }
    @objc private func inspectMaintenance() {
        guard !workspaceOnly, projectAccess.approved, !selectingProjectAccess, maintenance == nil, !preparing else { return }
        let alert = NSAlert(); alert.messageText = "查看准确更新作业"; alert.informativeText = "输入此前返回的作业编号。这里只查询该作业，不查找或重跑最新作业。"
        let input = NSTextField(string: knownOperationId ?? ""); input.frame = NSRect(x: 0, y: 0, width: 370, height: 24); alert.accessoryView = input
        alert.addButton(withTitle: "只读查看"); alert.addButton(withTitle: "取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let operation = input.stringValue.lowercased()
        guard classicMatch(operation, "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$") else { showNotice("请输入完整准确的作业编号。"); return }
        runClassic("status", fields: ["--operation-id", operation]) { [weak self] result in
            guard let self else { return }
            do {
                guard result.complete, result.normalExit, result.code == 0 else { throw classicFailure("作业状态未完整取得；未恢复或重试。") }
                let frame = try classicObject(result.body)
                guard frame["state"] as? String == "status", frame["command"] as? String == "status", frame["operationId"] as? String == operation,
                      frame["launchAuthorized"] as? Bool == false, let journal = frame["journalHash"] as? String,
                      let selector = frame["currentSelectorHash"] as? String, classicMatch(journal, "^[a-f0-9]{64}$"), classicMatch(selector, "^[a-f0-9]{64}$") else { throw classicFailure("作业状态与编号不一致。") }
                self.knownOperationId = operation
                let phase = frame["phase"] as? String ?? "未知"
                self.appendOutput("作业 \(operation)：\(phase)（只读查看，不代表可以启动）\n")
                guard frame["leaseState"] as? String == "unknown", frame["leaseBelongsToOperation"] as? Bool == true,
                      let lease = frame["currentLeaseHash"] as? String, classicMatch(lease, "^[a-f0-9]{64}$") else { self.showNotice("当前阶段：\(phase)。未取得可用于明确救援的准确租约状态；不会重跑。若原操作仍在运行，请保留其窗口。"); return }
                guard self.confirm("明确核实并救援这次作业？", "编号：\(operation)\n阶段：\(phase)\n\n先核实原进程已退出；已发布的结果只确认，未完成的升级只救援原版本。不会重新迁移候选、重放任务或调用 Agent。状态不明时会拒绝。", action: "确认核实与救援") else { return }
                self.runClassic("recover", fields: ["--operation-id", operation, "--expected-journal-hash", journal, "--expected-lease-hash", lease,
                    "--expected-selector-hash", selector, "--confirm-recovery"]) { [weak self] in self?.finishClassic($0, command: "recover") }
            } catch { self.showNotice(error.localizedDescription) }
        }
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    private func makeWindow() {
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 660, height: 650),
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = workspaceOnly ? "同舟 · 本机工作副本（独立窗口）" : "启动协作台"
        window.backgroundColor = .windowBackgroundColor
        window.center()
        window.delegate = self
        guard let content = window.contentView else { return }
        let accent = NSColor(calibratedRed:0.13,green:0.43,blue:0.35,alpha:1)
        let mark = NSImageView(frame:NSRect(x:28,y:571,width:48,height:48))
        mark.image = NSImage(systemSymbolName:"square.stack.3d.up.fill",accessibilityDescription:"同舟")
        mark.contentTintColor = accent; mark.imageScaling = .scaleProportionallyUpOrDown; content.addSubview(mark)
        let title = NSTextField(labelWithString: "同舟 · 本地工作台")
        title.font = .systemFont(ofSize: 26, weight: .semibold)
        title.frame = NSRect(x: 92, y: 593, width: 530, height: 34)
        content.addSubview(title)
        let subtitle = NSTextField(labelWithString:"从这里，回到你的聊天、项目和成果。")
        subtitle.font = .systemFont(ofSize:13); subtitle.textColor = .secondaryLabelColor
        subtitle.frame = NSRect(x:94,y:567,width:526,height:25); content.addSubview(subtitle)
        let card = NSBox(frame:NSRect(x:24,y:396,width:612,height:151))
        card.boxType = .custom; card.titlePosition = .noTitle; card.cornerRadius = 18; card.borderWidth = 1
        card.fillColor = .controlBackgroundColor; card.borderColor = .separatorColor; content.addSubview(card)
        let stateHeading = NSTextField(labelWithString:"工作台状态")
        stateHeading.font = .systemFont(ofSize:12,weight:.semibold); stateHeading.textColor = .secondaryLabelColor
        stateHeading.frame = NSRect(x:44,y:512,width:570,height:22); content.addSubview(stateHeading)
        statusLabel = NSTextField(wrappingLabelWithString: "")
        statusLabel.font = .systemFont(ofSize: 19,weight:.semibold); statusLabel.isSelectable = true
        statusLabel.frame = NSRect(x: 44, y: 457, width: 570, height: 49); content.addSubview(statusLabel)

        startButton = button("重新检查并启动", x: 236, width: 210, action: #selector(startAgain))
        stopButton = button("停止服务", x: 454, width: 160, action: #selector(stopServer))
        let openButton = button("打开工作台", x: 42, width: 185, action: #selector(openPage))
        openButton.bezelColor = accent; openButton.contentTintColor = .white
        for item in [startButton!, stopButton!, openButton] { item.frame.origin.y = 411; content.addSubview(item) }

        let tabs = NSTabView(frame:NSRect(x:24,y:87,width:612,height:289)); tabs.font = .systemFont(ofSize:13,weight:.medium); content.addSubview(tabs)
        func page(_ title:String) -> NSView {
            let item = NSTabViewItem(identifier:title); item.label = title
            let pane = NSView(frame:NSRect(x:0,y:0,width:580,height:247)); item.view = pane; tabs.addTabViewItem(item); return pane
        }
        let diagnostics = page("运行记录")
        let hint = NSTextField(wrappingLabelWithString: workspaceOnly ? "仅本机工作副本；退出不停止已有服务，不自动启动 Agent。" : "保持这个窗口打开；退出时会停止由它启动的服务。")
        hint.font = .systemFont(ofSize:12)
        hint.textColor = .secondaryLabelColor
        hint.frame = NSRect(x: 18, y: 197, width: 544, height: 35)
        diagnostics.addSubview(hint)
        let scroll = NSScrollView(frame: NSRect(x: 16, y: 17, width: 548, height: 174))
        scroll.hasVerticalScroller = true; scroll.autohidesScrollers = true
        scroll.borderType = .noBorder
        outputView = NSTextView(frame: scroll.bounds)
        outputView.isEditable = false
        outputView.isRichText = false
        outputView.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        outputView.textColor = .labelColor; outputView.backgroundColor = .textBackgroundColor
        outputView.textContainerInset = NSSize(width:8,height:10)
        outputView.string = "启动信息只显示在本机，不会自动发送给 AI。\n"
        scroll.documentView = outputView
        diagnostics.addSubview(scroll)
        let localFiles = page("本机文件")
        let fileHint = NSTextField(wrappingLabelWithString:"原件与工作副本分开。先选择本机目录，再取回成果；写回原件仍需本人确认。")
        fileHint.frame = NSRect(x:18,y:180,width:544,height:50); fileHint.font = .systemFont(ofSize:13); fileHint.textColor = .secondaryLabelColor; localFiles.addSubview(fileHint)
        workspaceButton = button("本机工作副本…",x:14,width:550,action:#selector(chooseWorkspace))
        workspaceButton.frame.origin.y = 126; workspaceButton.isEnabled = false; localFiles.addSubview(workspaceButton)
        workspaceReceiveButton=button("取回已采纳文稿…",x:14,width:270,action:#selector(receiveWorkspace))
        workspaceWritebackButton=button("写回已准备副本…",x:294,width:270,action:#selector(writebackWorkspace))
        workspaceReceiveButton.frame.origin.y=69;workspaceWritebackButton.frame.origin.y=69
        workspaceReceiveButton.isEnabled=false;workspaceWritebackButton.isEnabled=false
        localFiles.addSubview(workspaceReceiveButton);localFiles.addSubview(workspaceWritebackButton)
        let maintenance = page("版本与维护")
        let maintenanceHint = NSTextField(wrappingLabelWithString:"日常启动无需使用这些工具。更新前先核对并备份；未完成的作业从原记录继续处理。")
        maintenanceHint.frame = NSRect(x:18,y:176,width:544,height:54); maintenanceHint.font = .systemFont(ofSize:13); maintenanceHint.textColor = .secondaryLabelColor; maintenance.addSubview(maintenanceHint)
        updateButton = button("更新日常版…", x: 14, width: 550, action: #selector(updateDaily))
        recoveryButton = button("查看/恢复作业…", x: 14, width: 550, action: #selector(inspectMaintenance))
        updateButton.frame.origin.y = 120; recoveryButton.frame.origin.y = 63
        maintenance.addSubview(updateButton); maintenance.addSubview(recoveryButton)
        let footer = NSTextField(wrappingLabelWithString:"账号、项目与成果保留在本机。\n运行记录可选中复制，方便核对问题。")
        footer.frame = NSRect(x:28,y:22,width:470,height:44); footer.font = .systemFont(ofSize:11); footer.textColor = .secondaryLabelColor; content.addSubview(footer)
        let quitButton = button("退出", x: 520, width: 116, action: #selector(quitApp)); content.addSubview(quitButton)
        startButton.isEnabled = false
        stopButton.isEnabled = false

        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func button(_ title: String, x: CGFloat, width: CGFloat, action: Selector) -> NSButton {
        let result = NSButton(title: title, target: self, action: action)
        result.frame = NSRect(x: x, y: 25, width: width, height: 38)
        result.bezelStyle = .rounded
        result.controlSize = .large
        result.font = .systemFont(ofSize:14,weight:.medium)
        return result
    }

    private func setStatus(_ text: String) {
        statusLabel.stringValue = text
    }

    private func appendOutput(_ text: String) {
        let previous = outputView.string
        outputView.string = String((previous + text).suffix(20_000))
        outputView.scrollToEndOfDocument(nil)
    }

    private func checkHealth(_ completion: @escaping (Bool) -> Void) {
        var request = URLRequest(url: healthURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        request.httpMethod = "GET"
        URLSession.shared.dataTask(with: request) { data, response, _ in
            let validResponse = (response as? HTTPURLResponse)?.statusCode == 200
            let validBody = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["needed"] is Bool
            DispatchQueue.main.async { completion(validResponse && validBody) }
        }.resume()
    }

    private func startServer(_ selection: LaunchSelection) {
        guard !workspaceOnly else { return }
        let env = ProcessInfo.processInfo.environment
        let process = Process()
        process.executableURL = URL(fileURLWithPath: selection.nodePath)
        process.arguments = stableServiceLaunchArguments(projectURL)
        process.currentDirectoryURL = projectURL
        var childEnvironment = env
        childEnvironment.removeValue(forKey: "NODE_OPTIONS")
        childEnvironment.removeValue(forKey: "NODE_PATH")
        childEnvironment["PATH"] = selection.pathDirs.joined(separator: ":")
        childEnvironment.removeValue(forKey: "RELAY_DATA_DIR")
        process.environment = childEnvironment

        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            let message = String(decoding: data, as: UTF8.self)
            DispatchQueue.main.async { self?.appendOutput(message) }
        }
        process.terminationHandler = { [weak self] finished in
            DispatchQueue.main.async {
                guard let self, self.server === finished else { return }
                let continuation = self.afterOwnedStop; self.afterOwnedStop = nil
                self.server = nil
                self.serviceStopRequested = false
                self.outputPipe = nil
                self.stopButton.isEnabled = false
                if self.waitingToQuit {
                    self.waitingToQuit = false
                    NSApp.reply(toApplicationShouldTerminate: true)
                } else {
                    self.setStatus("服务已停止（退出码 \(finished.terminationStatus)）")
                    self.startButton.isEnabled = true
                    if let continuation {
                        if finished.terminationReason == .exit && finished.terminationStatus == 0 { continuation() }
                        else { self.maintenanceUnverified = true; self.showNotice("原服务退出未正常确认；没有继续预览或更新。请先核实原启动状态。") }
                    }
                }
                self.maintenanceControls()
            }
        }

        do {
            try process.run()
            server = process
            serviceStopRequested = false
            outputPipe = pipe
            setStatus(selection.stable ? "正在启动已固定的稳定协作台…" : "正在启动协作台…")
            startButton.isEnabled = false
            stopButton.isEnabled = true
            pollReady(attempt: 0)
            maintenanceControls()
        } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            setStatus("无法启动协作台")
            appendOutput("启动失败：\(error.localizedDescription)\n")
            startButton.isEnabled = true
        }
    }

    private func beginStartup() {
        guard !workspaceOnly else { return }
        guard locationReady, projectAccess.approved, !selectingProjectAccess, !preparing, !closingRequested, server == nil, maintenance == nil, !maintenanceUnverified else { return }
        preparing = true
        resolverCancellation.reset()
        startButton.isEnabled = false
        stopButton.isEnabled = false
        setStatus("正在核验启动源码…")
        maintenanceControls()
        let root = projectURL
        let cancellation = resolverCancellation
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = Result { try resolveLaunchSelection(root, cancellation: cancellation) }
            DispatchQueue.main.async {
                guard let self, !self.closingRequested else { return }
                switch result {
                case .failure(let error):
                    self.preparing = false
                    self.setStatus("稳定服务检查未通过")
                    self.appendOutput("\(error.localizedDescription)\n")
                    self.startButton.isEnabled = true
                    self.maintenanceControls()
                case .success(let selection):
                    if selection.stable { self.appendOutput("已核验本机稳定源码；候选更新不会替换本次启动目录。\n") }
                    self.checkHealth { [weak self] ready in
                        guard let self, !self.closingRequested else { return }
                        self.preparing = false
                        if ready {
                            self.setStatus("协作台已在运行（由其他窗口启动）")
                            self.startButton.isEnabled = true
                            self.openPage()
                        } else {
                            self.openedPage = false
                            self.startServer(selection)
                        }
                        self.maintenanceControls()
                    }
                }
            }
        }
    }

    private func pollReady(attempt: Int) {
        guard server != nil else { return }
        checkHealth { [weak self] ready in
            guard let self, self.server != nil else { return }
            if ready {
                self.setStatus("协作台正在运行")
                if !self.openedPage {
                    self.openedPage = true
                    self.openPage()
                }
            } else if attempt < 40 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                    self?.pollReady(attempt: attempt + 1)
                }
            } else {
                self.setStatus("启动超时：请查看下方信息")
            }
        }
    }
}

#if !CLASSIC_LAUNCHER_UI_TEST
if CommandLine.arguments.contains("--check") {
    let bundle = Bundle.main.bundleURL
    print("应用包：\(bundle.path)")
    do {
        let root = try classicProjectRoot(bundle)
        print("项目目录：\(root.path)")
        let selection = try resolveLaunchSelection(root)
        let required = ["package.json", "node_modules/tsx/package.json", "apps/server/src/main.ts", "apps/web/dist/index.html"]
        let present = required.allSatisfy { FileManager.default.fileExists(atPath: selection.sourceURL.appendingPathComponent($0).path) }
        print("启动源码：\(selection.sourceURL.path)")
        print("资料目录：\(selection.dataURL.path)")
        print("稳定选择：\(selection.stable ? "已固定并核验" : "未配置，沿用当前源码")")
        print("项目文件：\(present ? "齐全" : "缺失")")
        print("Node.js：\(selection.nodePath)")
        exit(bundle.pathExtension == "app" && present ? 0 : 1)
    } catch {
        print(error.localizedDescription)
        exit(1)
    }
}

let app = NSApplication.shared
let launcher = Launcher()
app.delegate = launcher
app.setActivationPolicy(.regular)
app.run()
#endif
