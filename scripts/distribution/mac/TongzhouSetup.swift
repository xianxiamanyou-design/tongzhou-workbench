import AppKit
import CryptoKit
import CoreFoundation
import Darwin
import UniformTypeIdentifiers

enum SetupError: Error { case message(String) }
func fail(_ text: String) -> SetupError { .message(text) }
let files = FileManager.default
let nodeVersion = "24.16.0"
#if arch(arm64)
let target = "darwin-arm64"
let archiveName = "node-v24.16.0-darwin-arm64.tar.gz"
let archiveHash = "39189dab4eeb15706c424af0ac08a3044c9e48f7db12a7d77f6b7aafc7dd5df6"
#else
let target = "darwin-x64"
let archiveName = "node-v24.16.0-darwin-x64.tar.gz"
let archiveHash = "298b4c7b3cb80765c8703e42b90324a4ece3b6634947b89e769c3c980ab55185"
#endif
func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format:"%02x",$0) }.joined() }
// Keep system paths and proxy preferences; inherited interpreter options must
// never run code before the verified control entry.
func cleanProcessEnvironment(_ inherited: [String:String] = ProcessInfo.processInfo.environment) -> [String:String] {
    let blocked = Set(["OPENSSL_CONF", "OPENSSL_MODULES"])
    return inherited.filter { key, _ in
        let name = key.uppercased()
        return !blocked.contains(name) && !name.hasPrefix("NODE_") && !name.hasPrefix("LD_") && !name.hasPrefix("DYLD_") &&
               !name.hasPrefix("SSL_CERT_") && !name.hasPrefix("NPM_CONFIG_") && !name.hasPrefix("RELAY_") && !name.hasPrefix("TZ_")
    }
}
// Terminal is opened only by the person's button. Each value is one literal
// shell argument; inherited Node preloads and shell expansion cannot alter it.
func workspaceShellQuote(_ value:String) -> String { "'" + value.replacingOccurrences(of:"'",with:"'\"'\"'") + "'" }
func workspaceAppleScriptQuote(_ value:String) -> String {
    "\"" + value.replacingOccurrences(of:"\\",with:"\\\\").replacingOccurrences(of:"\"",with:"\\\"").replacingOccurrences(of:"\r",with:"\\r").replacingOccurrences(of:"\n",with:"\\n") + "\""
}
func workspaceTerminalShellCommand(_ node:URL,_ control:URL,_ root:URL,_ inherited:[String:String] = ProcessInfo.processInfo.environment) -> String {
    let allowed = Set(["HOME","TMPDIR","TEMP","TMP","HTTP_PROXY","HTTPS_PROXY","NO_PROXY","http_proxy","https_proxy","no_proxy"])
    var environment = inherited.filter { allowed.contains($0.key) }
    environment["PATH"] = node.deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin"
    let settings = environment.keys.sorted().map { "\($0)=\(environment[$0]!)" }
    return (["/usr/bin/env","-i"] + settings + [node.path,control.path,"workspace-choose","--root",root.path,"--runtime",node.path]).map(workspaceShellQuote).joined(separator:" ")
}
func protectedUpgradeReason(_ value:String) -> Bool {
    value == "旧准备回执缺少完整执行保护；请保留旧版本并准备新版安装包" ||
    value == "旧启用记录缺少完整执行保护；请保留旧版本并准备新版安装包" ||
    value == "完整执行依赖已变化；未启动或切换，请保留现场并准备新版本"
}
func stableServiceAdoptionArguments(_ plan:[String:Any],project:URL,targetRoot:URL) throws -> [String] {
    guard plan["state"] as? String == "preview", plan["projectRoot"] as? String == project.path,
          plan["targetRoot"] as? String == targetRoot.path,
          let hash = plan["expectedSelectorHash"] as? String, hash.range(of:"^[a-f0-9]{64}$",options:.regularExpression) != nil,
          let data = plan["dataDirectory"] as? String, data.hasPrefix("/"), !data.contains("\n"), !data.contains("\r"),
          plan.keys.contains("expectedTargetActivationId") else { throw fail("旧工作台预览不完整；未开始导入。") }
    let expected: String
    if plan["expectedTargetActivationId"] is NSNull { expected = "none" }
    else if let value = plan["expectedTargetActivationId"] as? String,
            value.range(of:"^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$",options:.regularExpression) != nil { expected = value }
    else { throw fail("目标版本状态不明确；未开始导入。") }
    return ["--legacy-project",project.path,"--expected-legacy-selector",hash,"--expected-current",expected]
}
func formatConnectNotice(_ data:[String:Any],command:String) throws -> String {
    let allowed = Set(["awaiting_confirmation", "confirmed", "registered", "not_joined", "unverified", "revoked"])
    guard data["state"] as? String == "connect", let stage = data["stage"] as? String, allowed.contains(stage) else { throw fail("接入结果格式不兼容，结果待核实。") }
    let notice = data["message"] as? String ?? "接入状态已更新。"
    guard notice.count <= 500, !notice.contains("\n"), !notice.contains("\r") else { throw fail("接入结果格式不兼容，结果待核实。") }
    var display = notice
    if let code = data["confirmationCode"] as? String {
        guard stage == "awaiting_confirmation", code.range(of:"^[A-F0-9]{8}$",options:.regularExpression) != nil else { throw fail("设备核对码格式无效，结果待核实。") }
        display = "设备核对码：\(code)\n请本人回网页“我的设备”核对并确认，再点击“网页确认后完成登记”。"
    } else if command == "connect-join" && stage == "awaiting_confirmation" { throw fail("接入未返回有效设备核对码，结果待核实；请查看接入状态，不重复登记。") }
    if let code = data["diagnosticCode"] as? String, code.range(of:"^TZ_CONNECT_[A-Z0-9_]{1,48}$",options:.regularExpression) != nil { display += "\n诊断：\(code)" }
    if let exitCode = data["exitCode"] as? Int { display += " · 退出码 \(exitCode)" }
    return display
}
// The supervisor owns these fixed diagnostics. Never display an arbitrary
// error body or treat a verified error receipt as successful registration.
func formatConnectControlError(_ data:[String:Any],command:String) throws -> String {
    let keys = Set(["state", "stage", "diagnosticCode", "childStarted", "exitCode", "message"])
    guard Set(data.keys) == keys, ["connect-join", "connect-status", "connect-finish"].contains(command),
          data["state"] as? String == "error", let stage = data["stage"] as? String,
          let code = data["diagnosticCode"] as? String, let notice = data["message"] as? String,
          let startedValue = data["childStarted"] as? NSNumber, CFGetTypeID(startedValue) == CFBooleanGetTypeID(),
          let exitCode = data["exitCode"] as? NSNumber, CFGetTypeID(exitCode) != CFBooleanGetTypeID(),
          ["c", "s", "i", "l", "q", "C", "S", "I", "L", "Q"].contains(String(cString:exitCode.objCType)), exitCode.intValue == 1 else {
        throw fail("接入错误回执格式不兼容，结果待核实；请保留记录，不重复登记。")
    }
    let started = startedValue.boolValue
    guard stage == (started ? "unverified" : "preflight") else { throw fail("接入错误回执格式不兼容，结果待核实；请保留记录，不重复登记。") }
    var expected = Set<String>()
    if started {
        let operationCode = command == "connect-join" ? "TZ_CONNECT_JOIN" : command == "connect-finish" ? "TZ_CONNECT_REGISTRATION_PENDING" : "TZ_CONNECT_STATUS"
        guard code == operationCode || code == "TZ_CONNECT_CONTEXT" else { throw fail("接入错误回执格式不兼容，结果待核实；请保留记录，不重复登记。") }
        if code == "TZ_CONNECT_CONTEXT" {
            expected.insert("接入来源、Agent 或安装版本已变化（\(code)）；设备接入子进程已启动，该次结果待核实。保留原记录并只读查看状态，不自动重复申请或登记。")
        } else if command == "connect-status" {
            expected.insert("设备接入子进程已启动，但状态结果未通过核对（\(code)）；本次查询结果待核实。保留身份和记录，不自动申请或登记。")
        } else {
            expected.insert("设备接入子进程已启动，但返回结果未通过核对（\(code)）；该次申请或登记结果待核实。保留身份和记录，先只读查看状态，不自动重复申请或登记。")
        }
    } else {
        switch code {
        case "TZ_CONNECT_ARGUMENTS": expected.insert("接入入口参数未通过检查（\(code)）；设备接入子进程未启动。保留原记录，不自动重试。")
        case "TZ_CONNECT_CONTEXT": expected.insert("接入来源、Agent 或安装版本已变化（\(code)）；设备接入子进程未启动。保留原记录，未自动继续。")
        case "TZ_CONNECT_LOCAL":
            expected.insert("另一个安装、启动或回退正在进行（\(code)）；设备接入子进程未启动。保留原窗口，不重复接入。")
            expected.insert("本机接入预检未通过（\(code)）；请核对固定运行环境、安装及当前版本记录。设备接入子进程未启动，不表示设备尚未登记。保留原记录，不自动重试。")
        default: throw fail("接入错误回执格式不兼容，结果待核实；请保留记录，不重复登记。")
        }
    }
    guard expected.contains(notice) else { throw fail("接入错误回执格式不兼容，结果待核实；请保留记录，不重复登记。") }
    return notice
}
// Only inode metadata is needed here. Foundation's attributesOfItem may also
// read extended attributes; lstat keeps this check small and never follows links.
func posixMetadata(_ url: URL) throws -> stat {
    guard url.isFileURL else { throw fail("文件路径无效") }
    var metadata = stat()
    guard url.path.withCString({ Darwin.lstat($0,&metadata) }) == 0 else { throw fail("文件信息无法读取，请保留目录并重新核实") }
    return metadata
}
func safeDirectory(_ url: URL) throws {
    var at = url.standardizedFileURL
    while true {
        let attributes = try posixMetadata(at)
        guard attributes.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR) else { throw fail("安装路径不能经过链接或特殊文件") }
        if at.path == "/" { break }
        let parent = at.deletingLastPathComponent().standardizedFileURL
        if parent.path == at.path { break }; at = parent
    }
}
func privateDirectory(_ url: URL) throws {
    try files.createDirectory(at:url,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
    try safeDirectory(url)
    let attributes = try posixMetadata(url)
    guard attributes.st_uid == getuid(), attributes.st_mode & 0o077 == 0 else { throw fail("同舟目录须仅本人可访问") }
}
// A person selects a parent folder, never an executable or an existing daily
// data directory. Only our private child is created; other contents stay put.
func independentInstallationRoot(in parent:URL,daily:URL,package:URL) throws -> URL {
    let chosen = parent.standardizedFileURL
    guard chosen.isFileURL else { throw fail("请选择本机文件夹") }
    let candidate = chosen.appendingPathComponent("同舟独立试用",isDirectory:true).standardizedFileURL
    func overlaps(_ a:URL,_ b:URL) -> Bool {
        // Be conservative on both case-sensitive and case-insensitive volumes.
        let left = a.standardizedFileURL.path.precomposedStringWithCanonicalMapping.lowercased()
        let right = b.standardizedFileURL.path.precomposedStringWithCanonicalMapping.lowercased()
        return left == right || left.hasPrefix(right+"/") || right.hasPrefix(left+"/")
    }
    guard !overlaps(candidate,daily), !overlaps(candidate,package) else {
        throw fail("独立试用目录不能与日常安装或准备包重叠，请选择另一个文件夹")
    }
    try safeDirectory(chosen)
    let attributes = try posixMetadata(chosen)
    guard attributes.st_uid == getuid(), attributes.st_mode & 0o022 == 0 else {
        throw fail("请选择自己拥有、其他账号不能修改的本机文件夹")
    }
    try privateDirectory(candidate)
    let marker = candidate.appendingPathComponent("independent-trial.json")
    if files.fileExists(atPath:marker.path) {
        let info = try posixMetadata(marker)
        guard info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG), info.st_nlink == 1,
              info.st_uid == getuid(), info.st_mode & 0o077 == 0, info.st_size <= 1024,
              let declaration = try JSONSerialization.jsonObject(with:Data(contentsOf:marker)) as? [String:Any],
              Set(declaration.keys) == Set(["format","schemaVersion","port"]),
              declaration["format"] as? String == "tongzhou-independent-trial",
              declaration["schemaVersion"] as? Int == 1, declaration["port"] as? Int == 4382 else {
            throw fail("独立试用记录无效，请保留该文件夹并选择另一个位置")
        }
    } else {
        guard try files.contentsOfDirectory(atPath:candidate.path).isEmpty else {
            throw fail("所选试用目录已有其他资料；请保留并选择另一个文件夹，不会导入日常账号")
        }
        let declaration = try JSONSerialization.data(withJSONObject:["format":"tongzhou-independent-trial","schemaVersion":1,"port":4382],options:[.sortedKeys])
        try declaration.write(to:marker,options:.withoutOverwriting)
        try files.setAttributes([.posixPermissions:0o600],ofItemAtPath:marker.path)
    }
    return candidate
}
func workbenchAddress(_ address:String,port:Int) -> URL? {
    guard let components = URLComponents(string:address), let url = components.url,
          components.percentEncodedPath == "/" || components.percentEncodedPath.isEmpty,
          url.scheme == "http", url.host == "127.0.0.1", url.port == port,
          url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
          url.path == "/" || url.path.isEmpty else { return nil }
    return url
}
private final class CommandCapture {
    private let lock = NSLock()
    private var body = Data(), overflow = false
    func append(_ data: Data) { lock.lock(); defer { lock.unlock() }; let room = 4*1024*1024-body.count; body.append(data.prefix(max(0, room))); if data.count > room { overflow = true } }
    func result() -> (Data, Bool) { lock.lock(); defer { lock.unlock() }; return (body, overflow) }
}
private final class PendingCommands {
    static let shared = PendingCommands()
    private let lock = NSLock()
    private var children = [ObjectIdentifier:Process]()
    func add(_ process: Process) { lock.lock(); children[ObjectIdentifier(process)] = process; lock.unlock() }
    func remove(_ process: Process) { lock.lock(); children.removeValue(forKey:ObjectIdentifier(process)); lock.unlock() }
    func running() -> Bool { lock.lock(); defer { lock.unlock() }; return children.values.contains(where: { $0.isRunning }) }
}
private struct LaunchCompletion {
    let succeeded: Bool
    let lateExitCode: Int32?
    var lateExitNotice: String? {
        lateExitCode.map { "上次操作的进程已结束（退出码 \($0)）。结果仍待核实；请查看版本记录或接入状态。没有自动重试或启动。" }
    }
}
// Observes an already-started, owned child. It never starts, stops or retries a
// process; only the GUI's matching operation may consume its bounded output.
private final class ShortOperationObservation {
    private let process: Process, deadline: DispatchTime
    private let lock = NSLock()
    private var timedOut = false, exited = false
    private var timeoutTimer: DispatchSourceTimer?
    init(_ process: Process, timeout: TimeInterval) { self.process = process; deadline = .now()+timeout }
    private func noteTimeoutIfRunning() -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard !exited, DispatchTime.now() >= deadline, process.isRunning else { return false }
        timedOut = true; return true
    }
    private func acceptsFrame() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if !exited && DispatchTime.now() >= deadline { timedOut = true }
        return !timedOut
    }
    private func finished(malformed: Bool, partial: Bool) -> LaunchCompletion {
        lock.lock(); defer { lock.unlock() }
        timedOut = timedOut || DispatchTime.now() >= deadline; exited = true
        return LaunchCompletion(succeeded: !timedOut && process.terminationStatus == 0 && !malformed && !partial,
                                lateExitCode: timedOut ? process.terminationStatus : nil)
    }
    func observe(_ output: Pipe, isCurrent: @escaping(ShortOperationObservation)->Bool, onTimeout: @escaping()->Void,
                 onFrame: @escaping([String:Any])->Void, onExit: @escaping(LaunchCompletion)->Void) {
        let timer = DispatchSource.makeTimerSource(queue:.main); timeoutTimer = timer
        timer.schedule(deadline:deadline)
        timer.setEventHandler { [weak self] in
            guard let self, isCurrent(self), self.noteTimeoutIfRunning() else { return }; onTimeout()
        }
        timer.resume()
        DispatchQueue.global(qos:.userInitiated).async {
            var buffer = Data(), malformed = false
            var bytes = [UInt8](repeating:0,count:4096)
            while true {
                // Foundation may wait to fill its requested buffer while the
                // child stays alive. Deliver each available short progress
                // chunk, retaining the same deadline and late-frame policy.
                let count = bytes.withUnsafeMutableBytes { Darwin.read(output.fileHandleForReading.fileDescriptor,$0.baseAddress,$0.count) }
                if count < 0 && errno == EINTR { continue }
                if count < 0 { malformed = true; break }
                if count == 0 { break }
                // After the deadline only drain bounded chunks. Do not parse or
                // queue late bodies, credentials or confirmation codes for UI.
                if !self.acceptsFrame() { buffer.removeAll(); continue }
                buffer.append(contentsOf:bytes.prefix(count))
                while let newline = buffer.firstIndex(of:10) {
                    let line = buffer.prefix(upTo:newline); buffer.removeSubrange(...newline)
                    if line.count > 65536 { malformed = true }
                    if !malformed, self.acceptsFrame(), let json = try? JSONSerialization.jsonObject(with:line) as? [String:Any] {
                        DispatchQueue.main.async { if isCurrent(self), self.acceptsFrame() { onFrame(json) } }
                    }
                }
                if buffer.count > 65536 { malformed = true; buffer.removeAll() }
            }
            self.process.waitUntilExit(); try? output.fileHandleForReading.close()
            let result = self.finished(malformed:malformed,partial:!buffer.isEmpty)
            DispatchQueue.main.async {
                self.timeoutTimer?.setEventHandler {}; self.timeoutTimer?.cancel(); self.timeoutTimer = nil
                if isCurrent(self) { onExit(result) }
            }
        }
    }
}
func command(_ executable: String, _ arguments: [String], directory: URL? = nil) throws -> String {
    let process = Process(), pipe = Pipe(), capture = CommandCapture(), readers = DispatchGroup(), finished = DispatchSemaphore(value:0)
    process.executableURL = URL(fileURLWithPath:executable); process.arguments = arguments
    process.environment = cleanProcessEnvironment()
    process.currentDirectoryURL = directory; process.standardOutput = pipe; process.standardError = FileHandle.nullDevice; process.standardInput = FileHandle.nullDevice
    process.terminationHandler = { child in PendingCommands.shared.remove(child); finished.signal() }
    PendingCommands.shared.add(process)
    do { try process.run() } catch { PendingCommands.shared.remove(process); throw error }
    // The GUI must not retain a writer and prevent EOF after the child exits.
    try? pipe.fileHandleForWriting.close()
    readers.enter()
    DispatchQueue.global(qos:.userInitiated).async {
        defer { try? pipe.fileHandleForReading.close(); readers.leave() }
        while let bytes = try? pipe.fileHandleForReading.read(upToCount:4096), !bytes.isEmpty { capture.append(bytes) }
    }
    // On uncertainty retain and observe our child. A claim/preparation is never
    // forcibly terminated or retried just because the native window timed out.
    guard finished.wait(timeout:.now()+30) == .success else { throw fail("检查仍可能进行中，结果待核实。请保留窗口和目录，稍后查看状态；没有自动重试。") }
    guard readers.wait(timeout:.now()+2) == .success else { throw fail("检查输出未完整取得，结果待核实；没有自动重试。") }
    let (bytes, overflow) = capture.result()
    if process.terminationStatus != 0, !overflow,
       let frame = try? JSONSerialization.jsonObject(with:bytes) as? [String:Any], frame["state"] as? String == "error",
       let message = frame["message"] as? String, protectedUpgradeReason(message) { throw fail(message) }
    guard process.terminationStatus == 0, !overflow else { throw fail("环境检查未完成，原版本和数据已保留") }
    return String(data:bytes,encoding:.utf8) ?? ""
}
// Keep only the folder explicitly selected in this app session. A file's
// existence or the app's launch path is not proof of user-selected access.
final class PackageAccessSession {
    private(set) var selected: URL?
    private var started = false
    private let start: (URL) -> Bool
    private let stop: (URL) -> Void
    init(start: @escaping (URL) -> Bool = { $0.startAccessingSecurityScopedResource() },
         stop: @escaping (URL) -> Void = { $0.stopAccessingSecurityScopedResource() }) {
        self.start = start; self.stop = stop
    }
    func contains(_ root: URL) -> Bool { selected?.standardizedFileURL == root.standardizedFileURL }
    func accept(_ url: URL) throws {
        guard url.isFileURL else { throw fail("请选择本机的完整准备包文件夹") }
        if contains(url) { return }
        let scoped = start(url)
        do { try safeDirectory(url) } catch { if scoped { stop(url) }; throw error }
        reset(); selected = url; started = scoped
    }
    func reset() { if started, let url = selected { stop(url) }; selected = nil; started = false }
}
// Cancellation and advancing to environment preparation compete under one
// lock. A late read can never start preparation after the person cancels it.
final class PackageReadGate {
    private let lock = NSLock()
    private var active: UUID?
    private var cancelled = false
    func begin() throws -> UUID {
        lock.lock(); defer { lock.unlock() }
        guard active == nil else { throw fail("上次准备包读取仍在结束，请等待或正常关闭窗口") }
        let token = UUID(); active = token; cancelled = false; return token
    }
    func needed(_ token: UUID) -> Bool { lock.lock(); defer { lock.unlock() }; return active == token && !cancelled }
    var canCancel: Bool { lock.lock(); defer { lock.unlock() }; return active != nil && !cancelled }
    func cancel() -> Bool { lock.lock(); defer { lock.unlock() }; guard active != nil else { return false }; cancelled = true; return true }
    func wasCancelled(_ token: UUID) -> Bool { lock.lock(); defer { lock.unlock() }; return active == token && cancelled }
    func claimPreparation(_ token: UUID) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard active == token && !cancelled else { return false }; active = nil; return true
    }
    func finish(_ token: UUID) { lock.lock(); defer { lock.unlock() }; if active == token { active = nil; cancelled = false } }
}
func ordinaryBytes(_ url: URL, limit: Int = 4*1024*1024) throws -> Data {
    try safeDirectory(url.deletingLastPathComponent())
    let attributes = try posixMetadata(url)
    guard attributes.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG), attributes.st_nlink == 1,
          attributes.st_size <= off_t(limit) else { throw fail("准备包包含链接或超大文件") }
    return try Data(contentsOf:url)
}
func packageManifest(_ root: URL, needed: () -> Bool = { true }) throws -> [String:Any] {
    guard needed() else { throw fail("准备包读取已取消，未开始环境准备或接入") }
    try safeDirectory(root)
    guard let manifest = try JSONSerialization.jsonObject(with:ordinaryBytes(root.appendingPathComponent("release-manifest.json"))) as? [String:Any],
          manifest["format"] as? String == "tongzhou-platform-release", manifest["schemaVersion"] as? Int == 1,
          manifest["target"] as? String == target,
          let release = manifest["releaseId"] as? String, release.range(of:"^[a-z0-9][a-z0-9.-]{0,99}$",options:.regularExpression) != nil,
          let version = manifest["version"] as? String, version.range(of:"^[0-9]+\\.[0-9]+\\.[0-9]+(?:-[a-z0-9.-]+)?$",options:.regularExpression) != nil,
          let sourceHash = manifest["sourceHash"] as? String, sourceHash.range(of:"^[a-f0-9]{64}$",options:.regularExpression) != nil,
          let node = manifest["node"] as? [String:Any], node["version"] as? String == nodeVersion,
          node["archive"] as? String == archiveName, node["sha256"] as? String == archiveHash,
          node["url"] as? String == "https://nodejs.org/dist/v\(nodeVersion)/\(archiveName)",
          let entries = manifest["files"] as? [[String:Any]], !entries.isEmpty, entries.count <= 3000 else { throw fail("请选择这台 Mac 对应的完整准备包") }
    var expected = Set<String>(), portable = Set<String>(), directories = Set<String>(), total = 0
    let prohibited = CharacterSet(charactersIn:"\\:<>\"|?*").union(.controlCharacters)
    for entry in entries {
        guard needed() else { throw fail("准备包读取已取消，未开始环境准备或接入") }
        guard let path = entry["path"] as? String, !path.isEmpty, path.count <= 500, !path.hasPrefix("/"),
              path.rangeOfCharacter(from:prohibited) == nil, path != "release-manifest.json",
              let size = entry["size"] as? Int, size >= 0, size <= 4*1024*1024,
              let hash = entry["sha256"] as? String, hash.range(of:"^[a-f0-9]{64}$",options:.regularExpression) != nil,
              let mode = entry["mode"] as? Int, mode == 0o644 || mode == 0o755 else { throw fail("准备包文件清单无效") }
        let parts = path.split(separator:"/",omittingEmptySubsequences:false).map(String.init)
        guard parts.allSatisfy({!$0.isEmpty && !$0.hasPrefix(".") && !$0.hasSuffix(".") && !$0.hasSuffix(" ")}),
              portable.insert(path.precomposedStringWithCanonicalMapping.lowercased()).inserted else { throw fail("准备包文件路径重复或无效") }
        for count in 1..<parts.count { directories.insert(parts.prefix(count).joined(separator:"/")) }
        total += size; guard total <= 100*1024*1024 else { throw fail("准备包大小超限") }
        let url = root.appendingPathComponent(path), bytes = try ordinaryBytes(url)
        guard bytes.count == size, digest(bytes) == hash else { throw fail("准备包文件缺失或校验失败，请重新取得完整包") }
        if mode == 0o755 {
            let attributes = try posixMetadata(url)
            guard attributes.st_mode & 0o111 == 0o111 else { throw fail("Mac 入口缺少执行权限，请重新解压") }
        }
        expected.insert(path)
    }
    guard let entrypoint = manifest["entrypoint"] as? String, expected.contains(entrypoint),
          expected.contains("source/package.json"), expected.contains("source/scripts/distribution/control.mjs") else { throw fail("准备包入口不完整") }
    guard let iterator = files.enumerator(at:root,includingPropertiesForKeys:[],options:[]) else { throw fail("准备包目录无法读取") }
    for case let file as URL in iterator {
        guard needed() else { throw fail("准备包读取已取消，未开始环境准备或接入") }
        let path = String(file.path.dropFirst(root.path.count+1)), attributes = try posixMetadata(file)
        if path == "release-manifest.json" { continue }
        if path == ".DS_Store" { _ = try ordinaryBytes(file,limit:1024*1024); continue }
        if attributes.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR) {
            guard directories.contains(path) else { throw fail("准备包包含清单之外的目录") }
        } else { guard expected.contains(path), attributes.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else { throw fail("准备包包含清单之外的文件或链接") } }
    }
    guard needed() else { throw fail("准备包读取已取消，未开始环境准备或接入") }
    return manifest
}

final class Download: NSObject, URLSessionDownloadDelegate {
    let destination: URL; let completed = DispatchSemaphore(value:0)
    var failure: Error?; var session: URLSession!
    init(_ destination: URL) { self.destination = destination }
    func fetch() throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 60; configuration.timeoutIntervalForResource = 600
        session = URLSession(configuration:configuration,delegate:self,delegateQueue:nil)
        session.downloadTask(with:URL(string:"https://nodejs.org/dist/v\(nodeVersion)/\(archiveName)")!).resume()
        completed.wait(); session.invalidateAndCancel()
        if let error = failure { throw error }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if totalBytesWritten > 80*1024*1024 || totalBytesExpectedToWrite > 80*1024*1024 { downloadTask.cancel() }
    }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        do {
            guard (downloadTask.response as? HTTPURLResponse)?.statusCode == 200,
                  try posixMetadata(location).st_size <= off_t(80*1024*1024) else { throw fail("官方下载没有返回可用的运行环境") }
            let bytes = try Data(contentsOf:location)
            guard digest(bytes) == archiveHash else { throw fail("运行环境校验失败，未安装该文件") }
            try bytes.write(to:destination,options:.withoutOverwriting)
        } catch { failure = error }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error = error { failure = error }; completed.signal()
    }
}

func runtimeFiles(_ root: URL) throws -> [[String:Any]] {
    guard let iterator = files.enumerator(at:root,includingPropertiesForKeys:[],options:[]) else { throw fail("运行环境文件无法读取") }
    var result = [[String:Any]]()
    for case let file as URL in iterator {
        let attributes = try posixMetadata(file)
        let name = String(file.path.dropFirst(root.path.count+1))
        if attributes.st_mode & mode_t(S_IFMT) == mode_t(S_IFLNK) {
            let resolved = file.resolvingSymlinksInPath().path
            guard resolved.hasPrefix(root.path+"/") else { throw fail("运行环境存在越界链接") }
            result.append(["path":name,"link":try files.destinationOfSymbolicLink(atPath:file.path)])
        } else if attributes.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) {
            // The pinned official Node executable exceeds 100 MiB on arm64.
            // Keep the ordinary-file limit for every other runtime entry.
            let maximumSize = name == "bin/node" ? 256*1024*1024 : 100*1024*1024
            guard attributes.st_nlink == 1, attributes.st_size < off_t(maximumSize) else { throw fail("运行环境文件类型无效") }
            result.append(["path":name,"sha256":digest(try Data(contentsOf:file))])
        } else if attributes.st_mode & mode_t(S_IFMT) != mode_t(S_IFDIR) { throw fail("运行环境包含特殊文件") }
    }
    return result.sorted { ($0["path"] as! String) < ($1["path"] as! String) }
}

func runtimeEntryExists(_ url:URL) throws -> Bool {
    var metadata=stat()
    if url.path.withCString({Darwin.lstat($0,&metadata)}) == 0 { return true }
    guard errno == ENOENT else { throw fail("运行环境状态无法读取，请保留目录并重新核实") }
    return false
}
func runtimeReceiptBytes(_ url:URL) throws -> Data {
    let info=try posixMetadata(url)
    guard info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG), info.st_nlink == 1,
          info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { throw fail("运行环境清单类型或权限无效，请保留现场") }
    return try ordinaryBytes(url,limit:8*1024*1024)
}
func syncRuntimeEntry(_ url:URL,directory:Bool=false) throws {
    let fd=url.path.withCString {Darwin.open($0,O_RDONLY | O_NOFOLLOW | (directory ? O_DIRECTORY : 0))}
    guard fd >= 0 else { throw fail("运行环境保存尚未完成，请保留准备记录") }
    defer {Darwin.close(fd)}
    guard Darwin.fsync(fd) == 0 else { throw fail("运行环境保存尚未完成，请保留准备记录") }
}
/** Publish the legacy receipt before its directory. An interrupted publication
 * is repaired only against a freshly extracted, pinned archive; neither a
 * receipt-less directory nor an orphan receipt can confer trust by itself. */
func preparedRuntimeDirectory(_ parent:URL,allowDownload:Bool,download:(URL)throws->Void,extract:(URL,URL)throws->Void) throws -> URL {
    try privateDirectory(parent)
    let top=archiveName.replacingOccurrences(of:".tar.gz",with:"")
    let folder=parent.appendingPathComponent(top),receipt=parent.appendingPathComponent(top+".json")
    let hasFolder=try runtimeEntryExists(folder),hasReceipt=try runtimeEntryExists(receipt)
    if hasFolder { try safeDirectory(folder) }
    let savedReceipt=hasReceipt ? try runtimeReceiptBytes(receipt) : nil
    if hasFolder, let expected=savedReceipt {
        let actual=try JSONSerialization.data(withJSONObject:runtimeFiles(folder),options:[.sortedKeys])
        guard expected == actual else { throw fail("私有运行环境发生变化，请保留当前目录并重新准备") }
        return folder
    }

    // Failed attempts stay intact. Only an ordinary archive with the exact
    // publisher-pinned digest is reusable; a partial download is never executed.
    var archive:URL?
    let attempts=try files.contentsOfDirectory(at:parent,includingPropertiesForKeys:[],options:[])
        .filter {$0.lastPathComponent.range(of:"^prepare-[0-9A-Fa-f-]{36}$",options:.regularExpression) != nil}
        .sorted {$0.lastPathComponent < $1.lastPathComponent}
    for attempt in attempts {
        try safeDirectory(attempt)
        let info=try posixMetadata(attempt)
        guard info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { throw fail("运行环境准备记录权限无效，请保留现场") }
        let candidate=attempt.appendingPathComponent(archiveName)
        if try !runtimeEntryExists(candidate) { continue }
        let bytes=try ordinaryBytes(candidate,limit:80*1024*1024)
        if digest(bytes) == archiveHash { archive=candidate;break }
    }
    guard archive != nil || allowDownload else { throw fail("运行环境尚未完整准备，且没有已校验的下载记录；请点击准备并启动，原目录保持不变") }
    let staging=parent.appendingPathComponent("prepare-"+UUID().uuidString);try privateDirectory(staging)
    if archive == nil {
        let destination=staging.appendingPathComponent(archiveName)
        try download(destination)
        guard digest(try ordinaryBytes(destination,limit:80*1024*1024)) == archiveHash else { throw fail("运行环境校验失败，未安装该文件") }
        try syncRuntimeEntry(destination);try syncRuntimeEntry(staging,directory:true);try syncRuntimeEntry(parent,directory:true)
        archive=destination
    }
    // Re-read immediately before extraction; recovery never runs an executable
    // from the incomplete directory to discover its identity.
    guard digest(try ordinaryBytes(archive!,limit:80*1024*1024)) == archiveHash else { throw fail("运行环境下载记录已变化，请保留现场") }
    try extract(archive!,staging)
    let extracted=staging.appendingPathComponent(top);try safeDirectory(extracted)
    let entries=try runtimeFiles(extracted),hashes=try JSONSerialization.data(withJSONObject:entries,options:[.sortedKeys])
    if let expected=savedReceipt { guard expected == hashes else { throw fail("运行环境清单与固定下载不一致，未替换现有文件") } }
    if hasFolder {
        guard try JSONSerialization.data(withJSONObject:runtimeFiles(folder),options:[.sortedKeys]) == hashes else { throw fail("现有运行环境与固定下载不一致，未替换现有文件") }
    }
    // Flush the new complete tree before a durable receipt or directory can
    // identify it as prepared. Retain the verified archive for exact recovery.
    for entry in entries where entry["sha256"] != nil { try syncRuntimeEntry(extracted.appendingPathComponent(entry["path"] as! String)) }
    if let iterator=files.enumerator(at:extracted,includingPropertiesForKeys:[],options:[]) {
        let directories=iterator.compactMap {$0 as? URL}.filter {(try? posixMetadata($0).st_mode & mode_t(S_IFMT)) == mode_t(S_IFDIR)}
        for directory in directories.sorted(by:{$0.path.count > $1.path.count}) { try syncRuntimeEntry(directory,directory:true) }
    }
    try syncRuntimeEntry(extracted,directory:true);try syncRuntimeEntry(staging,directory:true)
    if !hasReceipt {
        // A crash while writing leaves only an unpublished staging file. The
        // final receipt is always complete and private before it becomes visible.
        let stagedReceipt=staging.appendingPathComponent("runtime-receipt.json")
        try hashes.write(to:stagedReceipt,options:.withoutOverwriting)
        try files.setAttributes([.posixPermissions:0o600],ofItemAtPath:stagedReceipt.path)
        try syncRuntimeEntry(stagedReceipt)
        try files.moveItem(at:stagedReceipt,to:receipt)
        try syncRuntimeEntry(staging,directory:true);try syncRuntimeEntry(parent,directory:true)
    }
    if !hasFolder { try files.moveItem(at:extracted,to:folder);try syncRuntimeEntry(parent,directory:true) }
    guard try runtimeReceiptBytes(receipt) == hashes,
          try JSONSerialization.data(withJSONObject:runtimeFiles(folder),options:[.sortedKeys]) == hashes else { throw fail("运行环境在准备期间变化，请保留现场") }
    return folder
}

final class Setup: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var window: NSWindow!; var message: NSTextField!; var detail: NSTextField!; var token: NSTextField!
    var prepareButton: NSButton!; var stopButton: NSButton!; var historyButton: NSButton!
    var openButton: NSButton!; var trialButton: NSButton!; var migrateButton: NSButton!; var progress: NSProgressIndicator!
    var workspaceButton: NSButton!; var joinButton: NSButton!; var connectStatusButton: NSButton!; var finishButton: NSButton!; var connectionNotice: NSTextField!
    var busy = false; var supervisor: Process?; var supervisorInput: Pipe?; var webURL: URL?
    var pendingOperation: Process?
    private var shortObservation: ShortOperationObservation?
    var validConnectFrame = false
    var connectErrorNotice: String?
    var legacyData: URL?; var legacyProjectRoot: URL?; var quitting = false; var preferCurrent = false
    var packageRoot = Bundle.main.bundleURL.deletingLastPathComponent()
    let packageAccess = PackageAccessSession()
    let packageReads = PackageReadGate()
    let dailyRoot = files.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Tongzhou/workbench")
    var trialRoot: URL?
    var root: URL { trialRoot ?? dailyRoot }
    var servicePort: Int { trialRoot == nil ? 4317 : 4382 }
    var runtime: URL { root.appendingPathComponent("runtimes/\(archiveName.replacingOccurrences(of:".tar.gz",with:""))/bin/node") }
    var control: URL { packageRoot.appendingPathComponent("source/scripts/distribution/control.mjs") }
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        window = NSWindow(contentRect:NSRect(x:0,y:0,width:740,height:730),styleMask:[.titled,.closable,.miniaturizable],backing:.buffered,defer:false)
        window.title = "同舟 · 准备与启动"; window.center(); window.delegate = self
        window.isReleasedWhenClosed = false; window.backgroundColor = .windowBackgroundColor
        let view = window.contentView!
        let accent = NSColor(calibratedRed:0.13,green:0.43,blue:0.35,alpha:1)
        func label(_ text:String,_ parent:NSView,_ frame:NSRect,_ size:CGFloat,_ weight:NSFont.Weight = .regular) -> NSTextField {
            let field = NSTextField(wrappingLabelWithString:text); field.frame = frame
            field.font = .systemFont(ofSize:size,weight:weight); field.textColor = .labelColor
            field.isSelectable = true; parent.addSubview(field); return field
        }
        func button(_ title:String,_ parent:NSView,_ frame:NSRect,_ action:Selector) -> NSButton {
            let item = NSButton(title:title,target:self,action:action); item.frame = frame
            item.bezelStyle = .rounded; item.controlSize = .large; item.font = .systemFont(ofSize:14,weight:.medium)
            parent.addSubview(item); return item
        }
        let mark = NSImageView(frame:NSRect(x:30,y:654,width:48,height:48))
        mark.image = NSImage(systemSymbolName:"square.stack.3d.up.fill",accessibilityDescription:"同舟")
        mark.contentTintColor = accent; mark.imageScaling = .scaleProportionallyUpOrDown; view.addSubview(mark)
        _ = label("同舟 · 本地工作台",view,NSRect(x:96,y:670,width:600,height:36),27,.semibold)
        let subtitle = label("准备一次，以后直接进入你的协作台。",view,NSRect(x:96,y:641,width:600,height:28),14)
        subtitle.textColor = .secondaryLabelColor
        let card = NSBox(frame:NSRect(x:24,y:376,width:692,height:250))
        card.boxType = .custom; card.titlePosition = .noTitle; card.cornerRadius = 18; card.borderWidth = 1
        card.fillColor = .controlBackgroundColor; card.borderColor = .separatorColor; view.addSubview(card)
        let statusHeading = label("工作台状态",view,NSRect(x:48,y:585,width:620,height:22),12,.semibold)
        statusHeading.textColor = .secondaryLabelColor
        message = label("准备好，就可以开始工作",view,NSRect(x:48,y:530,width:644,height:49),21,.semibold)
        detail = label("首次准备将下载官方 Node 环境和项目依赖，仅存入同舟私有目录；不修改全局 PATH。",view,NSRect(x:48,y:452,width:644,height:70),13)
        detail.textColor = .secondaryLabelColor
        progress = NSProgressIndicator(frame:NSRect(x:48,y:444,width:644,height:6)); progress.style = .bar; progress.isIndeterminate = true; progress.isDisplayedWhenStopped = false; view.addSubview(progress)
        prepareButton = button("准备并启动",view,NSRect(x:48,y:392,width:225,height:42),#selector(prepareAndStart))
        prepareButton.keyEquivalent = "\r"; prepareButton.bezelColor = accent; prepareButton.contentTintColor = .white
        openButton = button("打开网页",view,NSRect(x:285,y:392,width:185,height:42),#selector(openWeb)); openButton.isEnabled = false
        stopButton = button("停止服务",view,NSRect(x:482,y:392,width:185,height:42),#selector(stop)); stopButton.isEnabled = false

        let tabs = NSTabView(frame:NSRect(x:24,y:72,width:692,height:286)); tabs.font = .systemFont(ofSize:13,weight:.medium); view.addSubview(tabs)
        func page(_ title:String) -> NSView {
            let item = NSTabViewItem(identifier:title); item.label = title
            let pane = NSView(frame:NSRect(x:0,y:0,width:660,height:244)); item.view = pane; tabs.addTabViewItem(item); return pane
        }
        let connect = page("连接与账号")
        connectionNotice = label("网页启动后，在“我的 AI → 添加连接”下载接入票，再用这里登记。不需要 npm 命令。",connect,NSRect(x:18,y:185,width:620,height:44),13)
        connectionNotice.textColor = .secondaryLabelColor
        joinButton = button("选择接入票并登记",connect,NSRect(x:14,y:135,width:205,height:38),#selector(selectTicket)); joinButton.isEnabled = false
        connectStatusButton = button("查看接入状态",connect,NSRect(x:226,y:135,width:180,height:38),#selector(connectStatus)); connectStatusButton.isEnabled = false
        finishButton = button("网页确认后完成登记",connect,NSRect(x:413,y:135,width:233,height:38),#selector(connectFinish)); finishButton.isEnabled = false
        workspaceButton = button("本机工作副本",connect,NSRect(x:14,y:85,width:205,height:38),#selector(workspaceChoose)); workspaceButton.isEnabled = false
        let fileHint = label("选择原目录和工作副本，确认后再共享。",connect,NSRect(x:232,y:90,width:410,height:28),12)
        fileHint.textColor = .secondaryLabelColor
        token = label("启动后，如需创建账号，建号凭证会显示在这里。",connect,NSRect(x:18,y:10,width:620,height:62),12)
        token.textColor = .secondaryLabelColor
        let maintenance = page("版本与资料")
        let maintenanceHint = label("需要迁移、试用或恢复时，再使用这里的工具。",maintenance,NSRect(x:18,y:195,width:620,height:30),13)
        maintenanceHint.textColor = .secondaryLabelColor
        historyButton = button("版本历史与回退…",maintenance,NSRect(x:14,y:139,width:220,height:38),#selector(history))
        _ = label("查看保留的版本，按确认流程恢复。",maintenance,NSRect(x:250,y:143,width:390,height:30),12)
        migrateButton = button("接续旧工作台…",maintenance,NSRect(x:14,y:83,width:220,height:38),#selector(selectLegacy))
        _ = label("选择旧资料，先核对与备份，再接续。",maintenance,NSRect(x:250,y:87,width:390,height:30),12)
        trialButton = button("独立试用新版…",maintenance,NSRect(x:14,y:27,width:220,height:38),#selector(selectTrial))
        _ = label("自选试用位置，与日常工作资料分开。",maintenance,NSRect(x:250,y:31,width:390,height:30),12)
        let footer = label("每个版本单独保存。回退使用旧版保存的数据，较新工作仍保留在另一份副本。\n首次准备需要网络；关闭窗口会正常停止它启动的服务。",view,NSRect(x:30,y:14,width:680,height:44),11)
        footer.textColor = .secondaryLabelColor
        window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps:true)
    }
    func state(_ text:String,_ working:Bool) {
        message.stringValue = text; busy = working; prepareButton.isEnabled = !working && supervisor == nil
        historyButton.isEnabled = !working && supervisor == nil
        trialButton.isEnabled = !working && supervisor == nil && pendingOperation == nil
        migrateButton.isEnabled = !working && supervisor == nil && pendingOperation == nil && trialRoot == nil
        let connectionReady = !working && supervisor != nil && webURL != nil && pendingOperation == nil
        joinButton.isEnabled = connectionReady; connectStatusButton.isEnabled = connectionReady; finishButton.isEnabled = connectionReady; workspaceButton.isEnabled = connectionReady
        if working { progress.startAnimation(nil) } else { progress.stopAnimation(nil) }
        stopButton.title = packageReads.canCancel ? "取消读取" : "停止服务"
        if packageReads.canCancel { stopButton.isEnabled = true }
        else if supervisor == nil { stopButton.isEnabled = false }
    }
    func alert(_ text:String) { let alert = NSAlert(); alert.messageText = "同舟准备"; alert.informativeText = text; alert.runModal() }
    func errorText(_ error:Error) -> String { if case SetupError.message(let message) = error { return message }; return "操作未完成。原版本和数据已保留，请检查网络、磁盘空间或安装包完整性。" }
    func choosePackageIfNeeded() -> Bool {
        precondition(Thread.isMainThread)
        if packageAccess.contains(packageRoot) { return true }
        // Also handle a directly launched package: metadata can be visible
        // while macOS has not granted this app access to its file contents.
        let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.canChooseFiles = false
        panel.allowsMultipleSelection = false; panel.canCreateDirectories = false; panel.resolvesAliases = false
        panel.directoryURL = packageRoot; panel.prompt = "使用此准备包"
        panel.message = "请确认刚完整解压的同舟准备包文件夹（内含 release-manifest.json 和 source）。只允许读取这个包；本次打开期间无需重复选择。"
        if panel.runModal() == .OK, let chosen = panel.url {
            do { try packageAccess.accept(chosen); packageRoot = chosen; return true }
            catch { alert(errorText(error)) }
        }
        return false
    }
    func beginPackageRead(_ notice:String) -> UUID? {
        do { let token = try packageReads.begin(); state(notice,true); return token }
        catch { alert(errorText(error)); return nil }
    }
    func readPackage(_ token:UUID) throws -> [String:Any] {
        do {
            let manifest = try packageManifest(packageRoot,needed:{ self.packageReads.needed(token) })
            guard packageReads.claimPreparation(token) else { throw fail("准备包读取已取消，未开始环境准备或接入") }
            DispatchQueue.main.async { self.stopButton.title = "停止服务"; self.stopButton.isEnabled = self.supervisor != nil }
            return manifest
        } catch {
            let cancelled = packageReads.wasCancelled(token); packageReads.finish(token)
            if !cancelled { DispatchQueue.main.async { self.packageAccess.reset() } }
            throw error
        }
    }
    func runtimeReady(allowDownload: Bool = true) throws -> URL {
        // Package selection can change after choosing a trial directory. Audit
        // its current boundary again before inspecting or preparing any runtime.
        if let trial = trialRoot {
            _ = try independentInstallationRoot(in:trial.deletingLastPathComponent(),daily:dailyRoot,package:packageRoot)
        }
        try privateDirectory(root)
        let parent = root.appendingPathComponent("runtimes"); try privateDirectory(parent)
        _ = try preparedRuntimeDirectory(parent,allowDownload:allowDownload,download:{ archive in
            DispatchQueue.main.async { self.message.stringValue = "正在下载并校验官方运行环境…" }
            try Download(archive).fetch()
        },extract:{ archive,staging in
            let top = archiveName.replacingOccurrences(of:".tar.gz",with:"")
            let listing = try command("/usr/bin/tar",["-tzf",archive.path])
            guard !listing.isEmpty, listing.split(separator:"\n").allSatisfy({ line in
                let value = String(line); return (value == top+"/" || value.hasPrefix(top+"/")) && !value.split(separator:"/").contains("..") && !value.contains("\\") && !value.contains(":")
            }) else { throw fail("官方运行环境的文件清单无效") }
            _ = try command("/usr/bin/tar",["-xzf",archive.path,"-C",staging.path])
        })
        guard try command(runtime.path,["--version"]).trimmingCharacters(in:.whitespacesAndNewlines) == "v"+nodeVersion,
              try command(runtime.path,["-p","process.platform+'-'+process.arch"]).trimmingCharacters(in:.whitespacesAndNewlines) == target else { throw fail("运行环境版本或架构不匹配") }
        return runtime
    }
    func arguments(_ action:String,_ node:URL,_ extra:[String] = []) -> [String] { [control.path,action,"--root",root.path,"--runtime",node.path]+extra }
    func frame(_ data:[String:Any],command:String = "") {
        if command.hasPrefix("connect-"), data["state"] as? String == "error" {
            do { connectErrorNotice = try formatConnectControlError(data,command:command) }
            catch { connectErrorNotice = "接入错误回执格式不兼容，结果待核实；请保留记录，不重复登记。" }
            validConnectFrame = false
            connectionNotice.stringValue = connectErrorNotice!
            message.stringValue = connectErrorNotice!
            return
        }
        if let value = data["message"] as? String, value.count <= 500, !value.contains("\n"), !value.contains("\r") { message.stringValue = value }
        if data["state"] as? String == "ready" {
            guard let address = data["url"] as? String, let url = workbenchAddress(address,port:servicePort) else {
                message.stringValue = "启动地址校验失败，状态待核实。"; return
            }
            webURL = url; openButton.isEnabled = true; stopButton.isEnabled = true
            state("网页已启动",false)
            if let code = data["bootstrapToken"] as? String { token.stringValue = "首次创建账号所需的初始化凭证：\(code)\n只在本窗口显示，请填入网页。" }
            openWeb()
        }
        if data["state"] as? String == "connect" {
            do { connectionNotice.stringValue = try formatConnectNotice(data,command:command); validConnectFrame = true }
            catch { connectionNotice.stringValue = errorText(error); validConnectFrame = true }
        }
    }
    private func launch(_ node:URL,_ args:[String], persistent:Bool, timeout:TimeInterval = 900, completion:@escaping(LaunchCompletion)->Void) throws {
        let process = Process(), output = Pipe(), input = Pipe()
        process.executableURL = node; process.arguments = args; process.currentDirectoryURL = packageRoot
        process.environment = cleanProcessEnvironment()
        process.standardOutput = output; process.standardError = FileHandle.nullDevice; process.standardInput = persistent ? input : FileHandle.nullDevice
        try process.run()
        try? output.fileHandleForWriting.close()
        if !persistent {
            let observation = ShortOperationObservation(process,timeout:timeout)
            pendingOperation = process; shortObservation = observation
            observation.observe(output,isCurrent:{ [weak self] observed in self?.pendingOperation === process && self?.shortObservation === observed },onTimeout:{
                self.message.stringValue = "操作仍在进行，结果待核实；没有强制结束或自动重试。"
                self.connectionNotice.stringValue = "请保留窗口和目录。原请求结束后，点击“查看接入状态”核实。"
            },onFrame:{ self.frame($0,command:args.count > 1 ? args[1] : "") },onExit:{ result in
                self.pendingOperation = nil; self.shortObservation = nil
                if let notice = result.lateExitNotice {
                    self.validConnectFrame = false; self.connectErrorNotice = nil; self.connectionNotice.stringValue = notice; self.state(notice,false)
                }
                completion(result)
            })
            return
        }
        supervisor = process; supervisorInput = input
        DispatchQueue.global(qos:.userInitiated).async {
            var buffer = Data(), malformed = false
            var bytes = [UInt8](repeating:0,count:4096)
            while true {
                // Read an available pipe chunk without waiting for a full
                // Foundation buffer while the supervised service stays alive.
                let count = bytes.withUnsafeMutableBytes { Darwin.read(output.fileHandleForReading.fileDescriptor,$0.baseAddress,$0.count) }
                if count < 0 && errno == EINTR { continue }
                if count < 0 { malformed = true; break }
                if count == 0 { break }; buffer.append(contentsOf:bytes.prefix(count))
                while let newline = buffer.firstIndex(of:10) {
                    let line = buffer.prefix(upTo:newline); buffer.removeSubrange(...newline)
                    if line.count > 65536 { malformed = true }
                    if !malformed, let json = try? JSONSerialization.jsonObject(with:line) as? [String:Any] { DispatchQueue.main.async { if self.supervisor === process { self.frame(json,command:args.count > 1 ? args[1] : "") } } }
                }
                if buffer.count > 65536 { malformed = true; buffer.removeAll() }
            }
            process.waitUntilExit()
            try? output.fileHandleForReading.close()
            DispatchQueue.main.async {
                guard self.supervisor === process else { return }
                self.supervisor = nil; self.supervisorInput = nil; self.stopButton.isEnabled = false; self.openButton.isEnabled = false; self.token.stringValue = ""
                completion(LaunchCompletion(succeeded:process.terminationStatus == 0 && !malformed && buffer.isEmpty,lateExitCode:nil))
                if self.quitting { NSApp.reply(toApplicationShouldTerminate:true) }
            }
        }
    }
    @objc func prepareAndStart() {
        guard !busy, supervisor == nil, choosePackageIfNeeded() else { return }
        guard !PendingCommands.shared.running() else { state("上次检查仍在进行，请等待并核实；没有自动重试。",false); return }
        guard let check = beginPackageRead("正在核对完整准备包…") else { return }
        DispatchQueue.global(qos:.userInitiated).async {
            do {
                let manifest = try self.readPackage(check)
                let node = try self.runtimeReady()
                var current: [String:Any]?
                var adoptionExtra:[String]?
                var adoptionDescription = ""
                var adoptionBlockedReason:String?
                if let project = self.legacyProjectRoot, self.trialRoot == nil {
                    let output = try command(node.path,self.arguments("adoption-plan",node,["--legacy-project",project.path]),directory:self.packageRoot)
                    guard let plan = try JSONSerialization.jsonObject(with:Data(output.utf8)) as? [String:Any] else { throw fail("旧工作台预览读取失败；未开始导入。") }
                    adoptionExtra = try stableServiceAdoptionArguments(plan,project:project,targetRoot:self.root)
                    if plan["executionReady"] as? Bool != true { adoptionBlockedReason = "旧日常启动入口尚未完成安全交接，当前只支持预览；未导入或切换日常数据" }
                    let existing = plan["targetCurrentVersion"] as? String
                    adoptionDescription = "原工作台：\(project.path)\n原资料：\(plan["dataDirectory"] ?? "")\n新安装目录：\(self.root.path)\n" +
                        (existing == nil ? "" : "目标目录另有 \(existing!)，它的程序和资料也会单独备份保留。\n") +
                        "请先在旧窗口正常停止服务。接续先备份并检查新副本，保留原连接身份；受影响的任务能力仍须检查。完成后请用新启动窗口，旧入口会停止启动原资料。"
                } else { do {
                    let output = try command(node.path,self.arguments("status",node),directory:self.packageRoot)
                    let status = try JSONSerialization.jsonObject(with:Data(output.utf8)) as? [String:Any]
                    current = status?["current"] as? [String:Any]
                } catch SetupError.message(let reason) where protectedUpgradeReason(reason) {
                    // The person already clicked this new package's prepare button.
                    // Only these exact protection failures offer new preparation;
                    // no old interpreter, program or current data is executed here.
                    self.preferCurrent = false
                    DispatchQueue.main.async {
                        self.prepareButton.title = "准备并启动"
                        self.detail.stringValue = "当前版不能继续执行。本次将独立准备新版，保留旧版、现场和资料副本。"
                    }
                } }
                if self.legacyData != nil && current != nil { throw fail("所选旧数据尚未恢复：目标已有安装和资料，不能直接覆盖。请使用新的安装目录进行数据恢复；当前工作台保持原样。") }
                let same = current?["releaseId"] as? String == manifest["releaseId"] as? String
                DispatchQueue.main.async {
                    do {
                        var useCurrent = adoptionExtra == nil && self.legacyData == nil && (same || self.preferCurrent)
                        if let blocked = adoptionBlockedReason {
                            let preview = NSAlert(); preview.messageText = "已核对旧工作台，接续暂未开放"; preview.informativeText = adoptionDescription + "\n" + blocked
                            preview.addButton(withTitle:"保留原工作台"); preview.runModal(); self.state(blocked,false); return
                        }
                        if adoptionExtra != nil {
                            let choice = NSAlert(); choice.messageText = "接续选中的旧工作台"
                            choice.informativeText = adoptionDescription
                            choice.addButton(withTitle:"备份并接续"); choice.addButton(withTitle:"取消")
                            guard choice.runModal() == .alertFirstButtonReturn else { self.state("已取消，原工作台和目标安装保持原样",false); return }
                        } else if current != nil && !useCurrent {
                            let choice = NSAlert(); choice.messageText = "已有可用版本"
                            choice.informativeText = "当前为 \(current?["version"] ?? "已安装版本")。可以继续启动它，或准备这个下载包；更新会先备份并检查新数据副本。回退过的版本请从版本历史恢复准确数据点。"
                            choice.addButton(withTitle:"启动当前版本"); choice.addButton(withTitle:"准备此包并切换"); choice.addButton(withTitle:"取消")
                            let answer = choice.runModal()
                            if answer == .alertThirdButtonReturn { self.state("已取消，当前版本保持原样",false); return }
                            useCurrent = answer == .alertFirstButtonReturn
                            if useCurrent { self.preferCurrent = true; self.prepareButton.title = "启动当前版本" }
                        }
                        if useCurrent { try self.beginStart(node) }
                        else {
                            var extra = ["--package",self.packageRoot.path]
                            if let adoption = adoptionExtra { extra += adoption }
                            else if self.trialRoot == nil, let legacy = self.legacyData { extra += ["--legacy-data",legacy.path] }
                            try self.launch(node,self.arguments("prepare",node,extra),persistent:false) { result in
                                if result.succeeded { self.legacyProjectRoot = nil; self.legacyData = nil; do { try self.beginStart(node) } catch { self.state(self.errorText(error),false) } }
                                else { self.state(self.message.stringValue,false) }
                            }
                        }
                    } catch { self.state(self.errorText(error),false) }
                }
            } catch { DispatchQueue.main.async { self.state(self.errorText(error),false) } }
        }
    }
    func beginStart(_ node:URL) throws {
        state("正在启动网页…",true)
        try launch(node,arguments("start",node,["--port",String(servicePort)]),persistent:true) { result in self.state(result.succeeded ? "服务已停止，数据已保存" : self.message.stringValue,false) }
    }
    @objc func openWeb() { if let url = webURL { NSWorkspace.shared.open(url) } }
    @objc func stop() {
        if packageReads.cancel() { state("准备包读取已取消，等待当前读取结束；也可以正常关闭窗口。未开始后续准备。",true); stopButton.isEnabled = false; return }
        stopOwnedService()
    }
    func stopOwnedService() {
        guard let pipe = supervisorInput else { return }; stopButton.isEnabled = false
        try? pipe.fileHandleForWriting.write(contentsOf:Data("stop\n".utf8))
        // EOF also lets the control process finish after its child saves data.
        try? pipe.fileHandleForWriting.close()
    }
    @objc func selectTrial() {
        guard !busy, supervisor == nil, pendingOperation == nil, !PendingCommands.shared.running() else { return }
        if trialRoot != nil {
            trialRoot = nil
        } else {
            guard choosePackageIfNeeded() else { return }
            let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.canChooseFiles = false
            panel.allowsMultipleSelection = false; panel.canCreateDirectories = true
            panel.message = "选择保存试用资料的文件夹。同舟会在里面建立“同舟独立试用”子目录，与日常资料分开；重开试用时选择同一文件夹即可。"
            guard panel.runModal() == .OK, let chosen = panel.url else { return }
            do { trialRoot = try independentInstallationRoot(in:chosen,daily:dailyRoot,package:packageRoot) }
            catch { alert(errorText(error)); return }
        }
        // A mode change must never carry migration or connection context from
        // the other installation. No daily status, runtime or data is read here.
        legacyData = nil; legacyProjectRoot = nil; preferCurrent = false; webURL = nil; validConnectFrame = false; connectErrorNotice = nil
        token.stringValue = ""; prepareButton.title = "准备并启动"
        trialButton.title = trialRoot == nil ? "独立试用新版…" : "返回日常模式"
        detail.stringValue = trialRoot == nil ? "首次准备将下载官方 Node 环境和项目依赖，仅存入同舟私有目录；不修改全局 PATH。" : "试用资料保存在：\(root.path)\n网页使用4382端口，请新建测试账号；重开时选择同一文件夹。"
        connectionNotice.stringValue = "网页启动后，在“我的 AI → 添加连接”下载接入票，再用这里登记。不需要 npm 命令。"
        state(trialRoot == nil ? "已返回日常模式，点击下方按钮开始" : "已选择独立试用目录，点击“准备并启动”",false)
    }
    @objc func selectLegacy() {
        guard !busy, supervisor == nil, trialRoot == nil else { return }
        let choice = NSAlert(); choice.messageText = "选择接续方式"
        choice.informativeText = "同一台 Mac 的旧日常工作台可保留连接身份；仅恢复数据用于备份或换机，恢复后需重新登录和检查连接。选择文件夹后还会预览，不会立即开始。"
        choice.addButton(withTitle:"接续这台 Mac 的旧工作台"); choice.addButton(withTitle:"仅恢复旧数据"); choice.addButton(withTitle:"取消")
        let answer = choice.runModal(); guard answer != .alertThirdButtonReturn else { return }
        let source = answer == .alertFirstButtonReturn
        let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false; panel.resolvesAliases = false
        panel.message = source ? "选择原工作台的项目文件夹（里面有启动协作台.command 和 .local）；请先在旧窗口正常停止服务。" : "选择旧版数据目录；这是数据恢复，不迁移本机执行资格。"
        if panel.runModal() == .OK, let selected = panel.url {
            legacyProjectRoot = source ? selected : nil; legacyData = source ? nil : selected; preferCurrent = false; prepareButton.title = "准备并启动"
            detail.stringValue = source ? "已选择原工作台：\(selected.path)\n点击准备后先核对原版本、资料及目标，再由本人确认接续。" : "将恢复所选数据；原目录保持原样。恢复后需重新登录并检查设备连接。"
        }
    }
    @objc func selectTicket() {
        guard !busy, supervisor != nil, pendingOperation == nil else { return }
        let picker = NSOpenPanel(); picker.canChooseFiles = true; picker.canChooseDirectories = false; picker.allowsMultipleSelection = false; picker.allowedContentTypes = [.json]
        picker.message = "选择刚从本人同舟网页下载的 tongzhou-connect.json。内容不会显示或复制到运行记录。"
        if picker.runModal() == .OK, let ticket = picker.url { connect("connect-join", ticket:ticket) }
    }
    @objc func workspaceChoose() {
        guard !busy, supervisor != nil, webURL != nil, pendingOperation == nil, choosePackageIfNeeded() else { return }
        guard !PendingCommands.shared.running() else { alert("另一项操作仍在进行，请先核实结果。"); return }
        guard let check = beginPackageRead("正在核对本机工作副本入口…") else { return }
        DispatchQueue.global(qos:.userInitiated).async {
            do {
                _ = try self.readPackage(check)
                let node = try self.runtimeReady(allowDownload:false)
                let command = workspaceTerminalShellCommand(node,self.control,self.root)
                DispatchQueue.main.async {
                    do {
                        guard let script = NSAppleScript(source:"tell application \"Terminal\"\nactivate\ndo script " + workspaceAppleScriptQuote(command) + "\nend tell") else { throw fail("本机终端指令未准备好。") }
                        var failure: NSDictionary?; _ = script.executeAndReturnError(&failure)
                        guard failure == nil else { throw fail("终端未打开；请核对macOS对终端的本人授权后再试。没有选择目录或调用AI。") }
                        self.connectionNotice.stringValue = "请在终端选择原目录、副本根与文件，再由本人确认是否上传选定正文；不会启动AI。"
                        self.state("本机工作副本终端已打开。",false)
                    } catch { self.state(self.errorText(error),false) }
                }
            } catch { DispatchQueue.main.async { self.state(self.errorText(error),false) } }
        }
    }
    @objc func connectStatus() { connect("connect-status") }
    @objc func connectFinish() { connect("connect-finish") }
    private func finishConnect(_ result:LaunchCompletion) {
        if result.lateExitCode != nil { return }
        if let notice = connectErrorNotice { connectionNotice.stringValue = notice; state(notice,false); return }
        if !validConnectFrame { connectionNotice.stringValue = "接入结果待核实；请查看接入状态，不重复登记。" }
        state("网页正在运行；接入状态见下方。",false)
    }
    func connect(_ action:String, ticket:URL? = nil) {
        guard !busy, supervisor != nil, webURL != nil, pendingOperation == nil, choosePackageIfNeeded() else { return }
        guard !PendingCommands.shared.running() else { alert("上次检查仍可能进行中，请等待并核实；没有自动重试。"); return }
        guard let check = beginPackageRead("正在核对接入环境…") else { return }
        validConnectFrame = false; connectErrorNotice = nil; connectionNotice.stringValue = "正在读取接入状态；不安装 Agent，不调用模型。"
        DispatchQueue.global(qos:.userInitiated).async {
            do {
                _ = try self.readPackage(check)
                let node = try self.runtimeReady(allowDownload:false)
                let stagedTicket = try ticket.map { try self.stageTicket($0) }
                let extra = stagedTicket.map { ["--ticket", $0.path] } ?? []
                DispatchQueue.main.async {
                    do {
                        try self.launch(node,self.arguments(action,node,extra),persistent:false,timeout:60) { result in
                            if let stage = stagedTicket { try? files.removeItem(at:stage) }
                            self.finishConnect(result)
                        }
                    } catch { if let stage = stagedTicket { try? files.removeItem(at:stage) }; self.state(self.errorText(error),false) }
                }
            } catch { DispatchQueue.main.async { self.connectionNotice.stringValue = self.errorText(error); self.state("接入检查未完成，原连接和资料保留。",false) } }
        }
    }
    func stageTicket(_ selected:URL) throws -> URL {
        try safeDirectory(selected.deletingLastPathComponent())
        let descriptor = open(selected.path,O_RDONLY | O_NOFOLLOW)
        guard descriptor >= 0 else { throw fail("接入票不能是链接或不可读文件，请重新从本人网页下载。") }
        let handle = FileHandle(fileDescriptor:descriptor,closeOnDealloc:true); defer { try? handle.close() }
        var before = stat()
        guard fstat(descriptor,&before) == 0, before.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG), before.st_nlink == 1,
              before.st_uid == getuid(), before.st_mode & 0o022 == 0, before.st_size > 0, before.st_size <= 16*1024 else {
            throw fail("接入票须是本人持有的普通小文件，其他账号不能修改。请重新从本人网页下载。")
        }
        let bytes = try handle.read(upToCount:16*1024+1) ?? Data()
        var after = stat()
        guard bytes.count == before.st_size, fstat(descriptor,&after) == 0, after.st_size == before.st_size,
              after.st_mtimespec.tv_sec == before.st_mtimespec.tv_sec, after.st_mtimespec.tv_nsec == before.st_mtimespec.tv_nsec else {
            throw fail("接入票读取期间发生变化，未提交登记。请重新从本人网页下载。")
        }
        let parent = root.appendingPathComponent("connect-tickets"); try privateDirectory(parent)
        let destination = parent.appendingPathComponent(UUID().uuidString+".json")
        try bytes.write(to:destination,options:.withoutOverwriting)
        try files.setAttributes([.posixPermissions:0o600],ofItemAtPath:destination.path)
        return destination
    }
    @objc func history() {
        guard !busy, supervisor == nil, files.fileExists(atPath:runtime.path) else { alert("首次准备完成后才有版本历史。"); return }
        guard choosePackageIfNeeded() else { return }
        guard !PendingCommands.shared.running() else { alert("上次检查仍可能进行中，请等待并核实。"); return }
        guard let check = beginPackageRead("正在核对版本历史…") else { return }
        DispatchQueue.global(qos:.userInitiated).async {
            do {
                _ = try self.readPackage(check); let node = try self.runtimeReady(allowDownload:false)
                let operationOutput = try command(node.path,self.arguments("adoption-status",node),directory:self.packageRoot)
                guard let operation = try JSONSerialization.jsonObject(with:Data(operationOutput.utf8)) as? [String:Any], let phase = operation["state"] as? String else { throw fail("接续状态不明确；原资料保留，不重复导入。") }
                if !["none","complete"].contains(phase) {
                    DispatchQueue.main.async { self.state("原接续作业尚未收尾。",false); self.presentAdoptionRecovery(operation,node:node) }
                    return
                }
                let output = try command(node.path,self.arguments("history",node),directory:self.packageRoot)
                guard let status = try JSONSerialization.jsonObject(with:Data(output.utf8)) as? [String:Any] else { throw fail("版本记录格式不兼容。") }
                DispatchQueue.main.async { self.state("版本历史已读取。",false); self.presentHistory(status,node:node) }
            } catch { DispatchQueue.main.async { self.state(self.errorText(error),false) } }
        }
    }
    func presentAdoptionRecovery(_ operation:[String:Any],node:URL) {
        guard let id = operation["operationId"] as? String, UUID(uuidString:id) != nil,
              let hash = operation["intentHash"] as? String, hash.range(of:"^[a-f0-9]{64}$",options:.regularExpression) != nil else { alert("接续作业记录无效；请保留目录供检查，不重复导入。"); return }
        let dialog = NSAlert(); dialog.messageText = "核对中断的旧工作台接续"
        dialog.informativeText = "作业：\(id)\n可以核对已提交的新版并完成启动移交；若还未提交，也可撤销接续、恢复旧入口。两种操作都不会重新备份、导入或调用 Agent；状态不符会停止，已有副本保留。"
        dialog.addButton(withTitle:"核对已提交并完成移交"); dialog.addButton(withTitle:"撤销未提交的接续"); dialog.addButton(withTitle:"保留现场")
        let answer = dialog.runModal(); guard answer != .alertThirdButtonReturn else { return }
        let decision = answer == .alertFirstButtonReturn ? "finish" : "cancel"
        do {
            state("正在核对原接续作业，没有重新导入…",true)
            try launch(node,arguments("adoption-recover",node,["--operation",id,"--expected-intent",hash,"--decision",decision]),persistent:false) { result in
                self.state(self.message.stringValue,false)
                if result.succeeded { self.legacyProjectRoot = nil; self.legacyData = nil; self.preferCurrent = true; self.prepareButton.title = "启动当前版本" }
            }
        } catch { state(errorText(error),false) }
    }
    func presentHistory(_ status:[String:Any],node:URL) {
        do {
            guard let rows = status["history"] as? [[String:Any]], !rows.isEmpty else { alert("目前还没有可回退版本。"); return }
            let current = status["current"] as? [String:Any], choices = rows.filter { $0["activationId"] as? String != current?["activationId"] as? String }
            guard !choices.isEmpty else { alert("当前只有一个版本。下次更新后，旧版会保留在这里。"); return }
            let picker = NSPopUpButton(frame:NSRect(x:0,y:0,width:420,height:30))
            for row in choices { picker.addItem(withTitle:"\(row["version"] ?? "") · \(row["createdAt"] ?? "")") }
            let dialog = NSAlert(); dialog.messageText = "选择要恢复的版本"; dialog.informativeText = "恢复到此版本保存的数据。较新的工作保留在另一份数据副本，不自动合并。恢复后需重新登录并检查连接。"; dialog.accessoryView = picker; dialog.addButton(withTitle:"恢复所选版本"); dialog.addButton(withTitle:"取消")
            if dialog.runModal() == .alertFirstButtonReturn, let id = choices[picker.indexOfSelectedItem]["activationId"] as? String {
                state("正在备份并恢复旧版…",true)
                try launch(node,arguments("rollback",node,["--activation",id]),persistent:false) { result in
                    self.state(self.message.stringValue,false)
                    if result.succeeded { self.preferCurrent = true; self.prepareButton.title = "启动当前版本" }
                }
            }
        } catch { state(errorText(error),false) }
    }
    func applicationShouldTerminate(_ sender:NSApplication) -> NSApplication.TerminateReply {
        if pendingOperation?.isRunning == true || PendingCommands.shared.running() { alert("上次操作仍可能进行中。请保留窗口和目录，等待结果后核实；不会强制结束或自动重试。"); return .terminateCancel }
        if packageReads.cancel() {
            if supervisor != nil { quitting = true; stopOwnedService(); return .terminateLater }
            return .terminateNow
        }
        if busy { alert("准备、检查或接入正在进行，请等待结果后退出；可先最小化窗口。"); return .terminateCancel }
        if supervisor != nil { quitting = true; stop(); return .terminateLater }; return .terminateNow
    }
    func applicationWillTerminate(_ notification:Notification) { packageAccess.reset() }
    func windowShouldClose(_ sender:NSWindow) -> Bool { NSApp.terminate(nil); return false }
}
let application = NSApplication.shared
// Maintenance-only verification; does not create directories or download/run Node.
if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--verify-package" {
    do {
        let manifest = try packageManifest(URL(fileURLWithPath:CommandLine.arguments[2],isDirectory:true))
        let result: [String:Any] = ["target":target,"releaseId":manifest["releaseId"] ?? "", "files":(manifest["files"] as? [Any])?.count ?? 0]
        print(String(data:try JSONSerialization.data(withJSONObject:result,options:[.sortedKeys]),encoding:.utf8)!)
        exit(0)
    } catch { fputs("完整准备包核验未通过；未下载或启动环境。\n",stderr); exit(1) }
}
let setup = Setup(); application.delegate = setup
// Use AppKit's normal termination action so Command-Q follows the same
// pending-operation and graceful-service-stop guards as the window close button.
let mainMenu = NSMenu(), applicationMenuItem = NSMenuItem(), applicationMenu = NSMenu()
mainMenu.addItem(applicationMenuItem)
let quitItem = NSMenuItem(title:"退出同舟准备与启动",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
quitItem.keyEquivalentModifierMask = [.command]; quitItem.target = application
applicationMenu.addItem(quitItem); applicationMenuItem.submenu = applicationMenu
application.mainMenu = mainMenu
application.run()
