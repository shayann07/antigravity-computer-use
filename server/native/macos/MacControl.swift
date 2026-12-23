// Original macOS adapter for the shared Node control protocol. AX/input
// primitives remain in the attributed upstream AxonHost.swift foundation.
import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import CryptoKit
import Darwin
import Foundation

enum MacContract {
    static var value: [String: Any] = [:]
    static func load() throws {
        guard let path = ProcessInfo.processInfo.environment["AGCU_CONTRACT_FILE"] else {
            throw AxonError("native_contract_mismatch", "The shared control contract is missing.")
        }
        try MacPrivateStorage.ancestors(URL(fileURLWithPath: path).deletingLastPathComponent().path)
        let info = try MacPrivateStorage.info(path)
        guard info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o022 == 0,
              info.st_uid == getuid() || info.st_uid == 0 else {
            throw AxonError("native_contract_mismatch", "The shared control contract is not trusted.")
        }
        value = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any] ?? [:]
        guard value["version"] as? Int == 1,
              value["states"] as? [String] == ["idle", "active", "paused", "stopped"] else {
            throw AxonError("native_contract_mismatch", "The helper and shared control contract differ.")
        }
    }
    static func pattern(_ key: String, _ text: String) -> Bool {
        guard let pattern = value[key] as? String else { return true }
        return text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }
}

func macProcessStart(_ pid: pid_t) throws -> String {
    var record = kinfo_proc()
    var length = MemoryLayout<kinfo_proc>.size
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, UInt32(mib.count), &record, &length, nil, 0) == 0, length > 0 else {
        throw AxonError("identity_changed", "The target process is unavailable.")
    }
    let start = record.kp_proc.p_un.__p_starttime
    return "\(start.tv_sec).\(start.tv_usec)"
}

// macOS can fail to name a running app's program for a moment (seen once in
// 100 actions, on an app that was running all along), so a missing answer is
// asked for again. No answer is still a refusal.
func macProcessPath(_ pid: pid_t, patient: Bool = true, lookup: (pid_t) -> URL? = { NSRunningApplication(processIdentifier: $0)?.executableURL },
                    pause: () -> Void = { Thread.sleep(forTimeInterval: 0.03) }) throws -> String {
    for attempt in 0..<4 {
        if let executable = lookup(pid) { return executable.resolvingSymlinksInPath().path }
        if !patient || attempt == 3 || (kill(pid, 0) != 0 && errno == ESRCH) { break }
        pause()
    }
    throw AxonError("identity_changed", "Cannot identify the target executable.")
}

// patient: false for the bar's hover check, which runs on its main thread.
func macIdentity(_ pid: pid_t, patient: Bool = true) throws -> [String: Any] {
    let started = try macProcessStart(pid)
    let path = try macProcessPath(pid, patient: patient)
    return ["pid": Int(pid), "started": started, "path": path,
            "key": "\(pid):\(started):\(path)"]
}

func macFingerprint(_ op: String, _ args: [String: Any], _ label: String) throws -> String {
    func clean(_ value: Any) -> Any {
        if let object = value as? [String: Any] {
            return object.filter { !$0.key.hasPrefix("__") }.mapValues(clean)
        }
        if let array = value as? [Any] { return array.map(clean) }
        return value
    }
    let bytes = try JSONSerialization.data(withJSONObject: clean(args), options: [.sortedKeys, .withoutEscapingSlashes])
    var input = Data((op + "|" + label + "|").utf8); input.append(bytes)
    return Data(SHA256.hash(data: input)).base64EncodedString()
}

enum MacDeadline {
    // System-wide monotonic milliseconds, including time asleep.
    static var now: UInt64 { clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1_000_000 }
    static func create(requested: Int64, wallNow: Int64, bootNow: UInt64, maximumMs: Int) -> UInt64 {
        guard wallNow >= 0, requested > wallNow, bootNow > 0, maximumMs > 0 else { return 0 }
        let remaining = (requested - wallNow) / 10_000
        guard remaining > 0 else { return 0 }
        let duration = UInt64(min(remaining, Int64(maximumMs)))
        let (deadline, overflow) = bootNow.addingReportingOverflow(duration)
        return overflow ? 0 : deadline
    }
    static func valid(_ deadline: UInt64, now: UInt64) -> Bool { now > 0 && deadline > now }
    static func walkBudgetExceeded(start: UInt64, now: UInt64, budgetMs: Int) -> Bool {
        guard start > 0, now >= start, budgetMs >= 0 else { return true }
        return now - start > UInt64(budgetMs)
    }
}

struct MacFenceState {
    let state: String
    let token: String
    let until: Int64
    let bootUntil: UInt64
    let cleanupPending: Bool
    let grants: Set<String>
    // App keys granted at the click tier (terminals and IDEs). Optional
    // seventh field; older six-field records carry no click grants.
    let clickGrants: Set<String>
    init(_ text: String) throws {
        let parts = text.components(separatedBy: "|")
        guard parts.count >= 3, ["idle", "active", "paused", "stopped"].contains(parts[0]), let ticks = Int64(parts[2]) else {
            throw AxonError("control_stopped", "Native control state is unavailable or invalid.")
        }
        state = parts[0]; token = parts[1]; until = ticks
        if state == "active" {
            guard parts.count >= 5, let monotonic = UInt64(parts[4]), monotonic > 0 else {
                throw AxonError("control_stopped", "Active native control has no valid monotonic deadline.")
            }
            bootUntil = monotonic
        } else { bootUntil = 0 }
        if parts.count > 5 {
            guard parts[5] == "0" || parts[5] == "1" else { throw AxonError("control_stopped", "Native cleanup state is invalid.") }
            cleanupPending = parts[5] == "1"
        } else { cleanupPending = false }
        guard state != "active" || !cleanupPending else { throw AxonError("control_stopped", "Active native control cannot have pending cleanup.") }
        if parts.count > 3, let bytes = Data(base64Encoded: parts[3]), let text = String(data: bytes, encoding: .utf8) {
            grants = Set(text.components(separatedBy: "\n").filter { !$0.isEmpty })
        } else { grants = [] }
        if parts.count > 6, !parts[6].isEmpty {
            guard let bytes = Data(base64Encoded: parts[6]), let text = String(data: bytes, encoding: .utf8) else {
                throw AxonError("control_stopped", "Native access tier state is invalid.")
            }
            clickGrants = Set(text.components(separatedBy: "\n").filter { !$0.isEmpty })
        } else { clickGrants = [] }
    }
    static var now: Int64 { Int64(Date().timeIntervalSince1970 * 10_000_000) + 621355968000000000 }
}

// Access tiers. A click-only app (terminal or IDE) accepts a plain left
// click, pointer moves, scrolling, focus and window sizing. Everything else is
// refused, both for the target and whenever such an app is frontmost, so a
// terminal that comes forward between check and dispatch cannot receive
// typing meant for another app. Mirrors Guardian.cs ClickTierAllows/CheckTier.
enum MacTier {
    static let inputOperations: Set<String> = ["move", "click", "drag", "type", "key", "hold", "look", "set_value", "scroll", "focus",
        "fit_window", "resize_window", "window_state", "close_window", "clipboard", "paste", "paste_files", "file_dialog", "open", "launch"]
    static func clickAllows(_ op: String, _ args: [String: Any]) -> Bool {
        if ["focus", "move", "scroll", "fit_window", "resize_window", "window_state"].contains(op) { return true }
        guard op == "click" else { return false }
        if let button = args["button"], !(button is NSNull) {
            guard let text = button as? String, text.isEmpty || text == "left" else { return false }
        }
        if let modifiers = args["modifiers"], !(modifiers is NSNull) {
            if let list = modifiers as? [Any] { if !list.isEmpty { return false } }
            else if let text = modifiers as? String { if !text.isEmpty { return false } }
            else { return false }
        }
        return true
    }
    static func check(_ op: String, _ args: [String: Any], appKey: String?, clickGrants: Set<String>, frontmostKey: () -> String?) throws {
        guard inputOperations.contains(op), !clickGrants.isEmpty, !clickAllows(op, args) else { return }
        if let key = appKey, clickGrants.contains(key) {
            throw AxonError("app_tier_click", "This app is click only (terminal or IDE). The input was refused and nothing was sent. Use your own shell tool, or ask the human to do this step.")
        }
        if let front = frontmostKey(), clickGrants.contains(front) {
            throw AxonError("app_tier_click", "A click-only app (terminal or IDE) is in front, so this input was refused and nothing was sent. Bring the target app to the front, observe again, then retry.")
        }
    }
    static func frontmostKey() -> String? {
        let pid = macFrontmostPid()
        guard pid > 0,
              let identity = try? macIdentity(pid) else { return nil }
        return identity["key"] as? String
    }
}

enum MacFence {
    static func latchEntryBlocks(_ path: String) -> Bool {
        guard !path.isEmpty else { return true }
        var info = stat()
        if lstat(path, &info) == 0 { return true }
        return errno != ENOENT
    }
    static func latchBlocks(_ path: String) -> Bool {
        path.isEmpty || latchEntryBlocks(path) || latchEntryBlocks(path + ".unconfirmed")
    }
    static func resolvedState(_ proposed: String, latched: Bool) -> String {
        latched ? "stopped" : proposed
    }
    static var file: String { ProcessInfo.processInfo.environment["AGCU_GUARD_FILE"] ?? "" }
    static var latch: String { ProcessInfo.processInfo.environment["AGCU_STOP_LATCH"] ?? "" }
    static var current: [String: Any] = [:]
    static var operation = ""
    static var didDispatch = false
    static var rootIdentity: (dev_t, ino_t)?
    static var transitionIdentity: (dev_t, ino_t)?
    static var parentIdentity: String?
    static var keyboardPID: pid_t = 0
    static var keyboardWindow: AXUIElement?
    static func initialize(requireDirectParent: Bool = true) throws {
        try MacContract.load()
        guard !file.isEmpty else { throw AxonError("no_native_guard", "Native permission runtime required.") }
        let root = URL(fileURLWithPath: file).deletingLastPathComponent().path
        try MacPrivateStorage.verify(root)
        let identity = try MacPrivateStorage.info(root)
        rootIdentity = (identity.st_dev, identity.st_ino)
        let transitions = try MacPrivateStorage.prepare(file + ".transitions")
        let transitionInfo = try MacPrivateStorage.info(transitions)
        transitionIdentity = (transitionInfo.st_dev, transitionInfo.st_ino)
        let parent = pid_t(ProcessInfo.processInfo.environment["AGCU_PARENT_PID"] ?? "0") ?? 0
        guard parent > 0, !requireDirectParent || parent == getppid() else { throw AxonError("no_native_guard", "The native runtime parent is invalid.") }
        parentIdentity = try macProcessStart(parent)
    }
    static func read() throws -> MacFenceState {
        let root = URL(fileURLWithPath: file).deletingLastPathComponent().path
        let identity = try MacPrivateStorage.info(root)
        guard let pinned = rootIdentity, pinned.0 == identity.st_dev, pinned.1 == identity.st_ino else {
            throw AxonError("service_ownership_lost", "Private control storage was replaced.")
        }
        let stateInfo = try MacPrivateStorage.info(file)
        guard stateInfo.st_uid == getuid(), stateInfo.st_mode & S_IFMT == S_IFREG,
              stateInfo.st_mode & 0o022 == 0 else { throw AxonError("control_stopped", "Native control state is not trusted.") }
        return try MacFenceState(String(contentsOfFile: file, encoding: .utf8))
    }
    static func check() throws {
        if latchBlocks(latch) {
            throw AxonError("control_stopped", "The human stopped this task. No input was sent. Report and wait for the human; the next ready starts a fresh task.")
        }
        let state = try read()
        guard state.state == "active", state.token == str(current["__session"]), state.until > MacFenceState.now,
              MacDeadline.valid(state.bootUntil, now: MacDeadline.now) else {
            throw AxonError("control_stopped", "Control is paused, stopped or expired. No input was sent; ask the human before continuing.")
        }
        MacWorkerLifetime.markActive()
        try checkIdentities()
        var targetKey: String?
        if current["hwnd"] != nil {
            // During a stroke the window and app were verified at its first event,
            // and every dragged event is checked again through the window server
            // (macCheckStrokePoint: same window number, same app, on screen, not
            // covered). An accessibility round trip per event cost about 80 ms in a
            // busy Preview document, so strokes use the verified app instead.
            let pid = try macStrokeTarget?.pid ?? resolveWindow(current).1
            let identity = try macIdentity(pid)
            guard state.grants.contains(identity["key"] as! String), int(current["__pid"], -1) == Int(pid),
                  str(current["__started"]) == identity["started"] as? String else {
                throw AxonError("identity_changed", "The native app grant or process identity no longer matches.")
            }
            targetKey = identity["key"] as? String
        }
        // Checked again at dispatch (dispatched() re-runs check()).
        try MacTier.check(operation, current, appKey: targetKey, clickGrants: state.clickGrants, frontmostKey: MacTier.frontmostKey)
        if current["hwnd"] != nil {
            if keyboardPID != 0 && macFrontmostPid() != keyboardPID {
                throw AxonError("focus_changed", "Keyboard focus left the approved application. No further input was sent.")
            }
            if keyboardPID != 0, let window=keyboardWindow {
                guard !IsSecureEventInputEnabled() else {throw AxonError("protected_app","Keyboard focus became secure. Human handoff is required; no further input was sent.")}
                let axApp = AXUIElementCreateApplication(keyboardPID)
                if let focused=axAttr(axApp,kAXFocusedUIElementAttribute as String),
                   CFGetTypeID(focused)==AXUIElementGetTypeID() {
                    let target=focused as! AXUIElement
                    let role=(axString(target,kAXRoleAttribute as String) ?? "")+(axString(target,kAXSubroleAttribute as String) ?? "")
                    guard !role.lowercased().contains("secure") else {throw AxonError("protected_app","Keyboard focus became secure. Human handoff is required; no further input was sent.")}
                    let inside = CFEqual(target, axApp) || macElementInWindow(target, window)
                    guard inside else {throw AxonError("focus_changed","Keyboard focus moved outside the approved window or dialog. No further input was sent.")}
                } else {
                    let isMainOrFocused = (axBool(window, kAXMainAttribute as String) == true)
                        || (axBool(window, kAXFocusedAttribute as String) == true)
                        || {
                            if let fw = axAttr(axApp, kAXFocusedWindowAttribute as String), CFGetTypeID(fw) == AXUIElementGetTypeID() {
                                return CFEqual(fw, window)
                            }
                            return false
                        }()
                    guard isMainOrFocused else {throw AxonError("focus_changed","No keyboard target is currently observable.")}
                }
            }
        }
    }
    // The controller, the independent Stop monitor and the guardian are the
    // processes they were at the start. Reads no per-operation state, so the
    // hold thread can run it too.
    static func checkIdentities() throws {
        let parent = pid_t(ProcessInfo.processInfo.environment["AGCU_PARENT_PID"] ?? "0") ?? 0
        guard try macProcessStart(parent) == parentIdentity else { throw AxonError("control_stopped", "The controller parent changed.") }
        guard let watchdog = try? String(contentsOfFile: file + ".watchdog", encoding: .utf8).split(separator: "|"),
              watchdog.count == 2, let pid = pid_t(watchdog[0]), try macProcessStart(pid) == String(watchdog[1]) else {
            throw AxonError("control_stopped", "Independent Stop monitoring is unavailable.")
        }
        guard let guardian = try? String(contentsOfFile: file + ".guardian", encoding: .utf8).split(separator: "|"),
              guardian.count == 2, let pid = pid_t(guardian[0]), try macProcessStart(pid) == String(guardian[1]) else {
            throw AxonError("control_stopped", "Native permission authority is unavailable.")
        }
    }
    // The hold thread's fence: the Stop latch, the state, the session token and
    // both deadlines, and with full set the process identities. It never reads
    // current, operation or keyboardPID, which the read loop rewrites. nil
    // means allowed; "control_stopped" means Stop, pause, expiry or a lost
    // monitor; anything else is a fault reading the state.
    static func holdFence(session: String, full: Bool) -> String? {
        if latchBlocks(latch) { return "control_stopped" }
        guard let state = try? read() else { return "unavailable" }
        guard state.state == "active", state.token == session, state.until > MacFenceState.now,
              MacDeadline.valid(state.bootUntil, now: MacDeadline.now) else { return "control_stopped" }
        if full { do { try checkIdentities() } catch { return "control_stopped" } }
        return nil
    }
    static func begin(_ op: String, _ args: [String: Any]) throws {
        current = args; operation = op; didDispatch = false; keyboardPID = 0; keyboardWindow=nil
        if ["ping", "list_apps", "identity", "presence", "session", "caller_gate_open", "caller_gate_redeem"].contains(op) { return }
        if op == "authorize" {
            current = args["action_args"] as? [String: Any] ?? [:]
            operation = str(args["action_op"]) ?? ""
            try check(); return
        }
        try check()
        let writes: Set<String> = ["move", "click", "drag", "type", "key", "hold", "look", "set_value", "scroll", "focus", "fit_window", "resize_window", "window_state", "close_window", "clipboard", "paste", "file_dialog", "open", "launch"]
        if writes.contains(op), sensitive(op, args, label: try preview(args)) {
            let permit = str(args["__permit"]) ?? ""
            guard UUID(uuidString: permit) != nil || (permit.count == 32 && permit.allSatisfy { $0.isHexDigit }) else {
                throw AxonError("confirmation_required", "Native action approval is required.")
            }
            let path = (file + ".permits" as NSString).appendingPathComponent(permit)
            let info = try MacPrivateStorage.info(path)
            guard info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFREG else { throw AxonError("confirmation_required", "Approval is not trusted.") }
            let lines = try String(contentsOfFile: path, encoding: .utf8).components(separatedBy: "\n")
            try FileManager.default.removeItem(atPath: path) // consume before dispatch
            let identity: String
            if args["hwnd"] != nil { identity = try macIdentity(resolveWindow(args).1)["key"] as! String } else { identity = "" }
            guard lines.count >= 4, lines[0] == str(args["__session"]),
                  lines[1] == (try macFingerprint(op, args, try preview(args))), lines[2] == identity,
                  (Int64(lines[3]) ?? 0) > MacFenceState.now else {
                throw AxonError("approval_changed", "Approved target or action changed. No input was sent.")
            }
        }
    }
    static func preview(_ args: [String: Any]) throws -> String {
        if args["index"] != nil {
            let (element, _) = try snapshotElement(args)
            if ((axString(element, kAXRoleAttribute as String) ?? "") + (axString(element, kAXSubroleAttribute as String) ?? "")).lowercased().contains("secure") {
                throw AxonError("protected_app", "Secure fields require a human.")
            }
            return [axString(element, kAXTitleAttribute as String), axString(element, kAXDescriptionAttribute as String), axString(element, kAXRoleAttribute as String)].compactMap { $0 }.joined(separator: " ")
        }
        // A pixel click is named by the element under it, like a snapshot names
        // it; an unnamed target stays ambiguous and sensitive. A drag carries
        // from/to and no point, so it is never named (as on Windows).
        if args["from"] != nil || args["points"] != nil { return "" }
        if let point = pair(args["point"]) { return macPointLabel(point, args) }
        return args["point"] != nil ? "" : str(args["keys"]) ?? ""
    }
    static func sensitive(_ op: String, _ args: [String: Any], label: String) -> Bool {
        // Only risk matching drops Unicode format characters. Observed and
        // entered text retain semantic joiners, direction marks and modifiers.
        let riskLabel=label.replacingOccurrences(of:"\\p{Cf}",with:"",options:.regularExpression)
        if str(args["__risk"]) != "routine" { return true }
        if (MacContract.value["sensitive_operations"] as? [String] ?? []).contains(op) { return true }
        // A first or then tap is checked with the burst, as Guardian.cs does.
        if (op == "key" || op == "hold") && MacContract.pattern("sensitive_key_pattern", ([str(args["keys"]) ?? ""] + ["first", "then"].compactMap { str(args[$0])?.lowercased() }).joined(separator: ",")) { return true }
        if op != "focus", let pid = args["__pid"] as? Int,
           let path = try? macProcessPath(pid_t(pid)), MacContract.pattern("sensitive_process_pattern",URL(fileURLWithPath:path).lastPathComponent) { return true }
        if (MacContract.value["ambiguous_target_operations"] as? [String] ?? ["click","drag"]).contains(op) && riskLabel.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty { return true }
        return MacContract.pattern("sensitive_label_pattern", riskLabel)
    }
    static func dispatched() throws { try check(); didDispatch = true }
    // Steps that only lead up to the action itself: bringing the window to the
    // front, moving the pointer there with no button down, focusing the field.
    // A refusal after them alone still sent nothing, so it keeps its own code
    // (a covered click is "obscured", not an unknown outcome). For every other
    // operation, move and look included, that step is the action.
    static let approachOperations: Set<String> = ["click", "drag", "type", "key", "hold", "scroll", "paste", "file_dialog"]
    static func approached() throws { try check(); if !approachOperations.contains(operation) { didDispatch = true } }
    // Checks run before and during an action share their texts. Once part of
    // it was sent, the reply must not say that nothing was.
    static func outcomeMessage(_ message: String, sent: Bool) -> String {
        guard sent else { return message }
        return message.replacingOccurrences(of: "\\b(?:No (?:input|click|scroll|text)(?: and no (?:text|input))? (?:was|were) sent|Nothing was (?:sent|pasted))([.;])",
                                            with: "Part of this action may already have been sent$1", options: .regularExpression)
            .replacingOccurrences(of: "was refused and nothing was sent.", with: "was stopped; part of this action may already have been sent.")
            .replacingOccurrences(of: "observe again, then retry.", with: "then observe before continuing.")
    }
    static func approvalStateMatches(_ expected: MacFenceState, _ current: MacFenceState,
                                     latched: Bool, wallNow: Int64, bootNow: UInt64) -> Bool {
        guard !latched, ["idle", "active"].contains(expected.state),
              current.state == expected.state, current.token == expected.token,
              current.until == expected.until, current.bootUntil == expected.bootUntil,
              current.grants == expected.grants, !current.cleanupPending, !expected.cleanupPending else { return false }
        return current.state == "idle" || (current.until > wallNow && MacDeadline.valid(current.bootUntil, now: bootNow))
    }
    // Keep this lock separate from the held-input lock: a state change must
    // revoke an in-progress drag before waiting for that worker to release input.
    static func withTransitionLock<T>(_ body: () throws -> T) throws -> T {
        let path = file + ".transitions", fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard fd >= 0 else { throw AxonError("control_stopped", "Cannot open the native transition lock.") }
        defer { close(fd) }
        var held = stat()
        guard let pinned = transitionIdentity, fstat(fd, &held) == 0,
              held.st_uid == getuid(), held.st_mode & S_IFMT == S_IFDIR,
              held.st_mode & 0o077 == 0, held.st_dev == pinned.0, held.st_ino == pinned.1 else {
            throw AxonError("control_stopped", "The native transition lock changed.")
        }
        let start = MacDeadline.now
        guard start > 0 else { throw AxonError("control_stopped", "The transition-lock clock is unavailable.") }
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            let problem = errno, now = MacDeadline.now
            guard problem == EWOULDBLOCK || problem == EAGAIN || problem == EINTR,
                  now >= start, now - start < 100 else {
                throw AxonError("control_stopped", "The native transition lock did not become available.")
            }
            Thread.sleep(forTimeInterval: 0.001)
        }
        defer { flock(fd, LOCK_UN) }
        let current = try MacPrivateStorage.info(path)
        guard current.st_dev == held.st_dev, current.st_ino == held.st_ino else {
            throw AxonError("control_stopped", "The native transition directory was replaced.")
        }
        return try body()
    }
    // Serialize approval publication with Stop, Pause and expiry.
    // This accepts only a native state captured before the local dialog; there
    // is no new approval/resume field in the desktop action protocol.
    static func withApprovalFence<T>(_ expected: MacFenceState, _ body: () throws -> T) throws -> T {
        try withTransitionLock {
            guard approvalStateMatches(expected, try read(), latched: latchBlocks(latch),
                                       wallNow: MacFenceState.now, bootNow: MacDeadline.now) else {
                throw AxonError("approval_changed", "Control changed during confirmation. No approval was published; observe again before continuing.")
            }
            let result = try body()
            guard !latchBlocks(latch) else { throw AxonError("control_stopped", "Stop interrupted confirmation. No action is authorized.") }
            return result
        }
    }
    enum LatchClear: Equatable { case cleared, refused(String) }
    // Removes only an exact confirmed Stop marker ("stopped", regular file,
    // owned, no .unconfirmed companion), never a directory, link or uncertain
    // marker, and never recursively. Only confirmed absence counts as cleared.
    static func clearConfirmedLatch(_ path: String) -> LatchClear {
        guard !path.isEmpty, path.hasPrefix("/") else { return .refused("stop_persistence_failed") }
        if latchEntryBlocks(path + ".unconfirmed") { return .refused("guardian_stop_unconfirmed") }
        var info = stat()
        if lstat(path, &info) != 0 { return errno == ENOENT ? .cleared : .refused("stop_persistence_failed") }
        guard info.st_mode & S_IFMT == S_IFREG, info.st_uid == getuid(), info.st_nlink == 1, info.st_size <= 64 else {
            return .refused("stop_persistence_failed")
        }
        let fd = open(path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { return .refused("stop_persistence_failed") }
        var bytes = [UInt8](repeating: 0, count: 65)
        let count = Darwin.read(fd, &bytes, 65); var opened = stat()
        let same = fstat(fd, &opened) == 0 && opened.st_dev == info.st_dev && opened.st_ino == info.st_ino
        close(fd)
        guard same, count >= 0, count <= 64, let text = String(bytes: bytes[0..<count], encoding: .utf8) else { return .refused("stop_persistence_failed") }
        if text.hasPrefix("unconfirmed:") { return .refused("guardian_stop_unconfirmed") }
        guard text == "stopped" else { return .refused("stop_persistence_failed") }
        guard unlink(path) == 0 else { return .refused("stop_persistence_failed") }
        if latchBlocks(path) { return .refused("stopped_again") }
        return .cleared
    }
    static func write(_ text: String) throws {
        try Data(text.utf8).write(to: URL(fileURLWithPath: file), options: [.atomic])
        guard chmod(file, 0o600) == 0 else { throw AxonError("control_stopped", "Cannot protect native control state.") }
    }
    @discardableResult static func latchStop(_ path: String) -> Bool {
        guard !path.isEmpty else { return false }
        let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return errno == EEXIST } // Preserve every existing entry, including uncertainty.
        defer { close(fd) }
        let bytes = Array("stopped".utf8)
        let written = bytes.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, bytes.count) }
        return written == bytes.count && fsync(fd) == 0
    }
    @discardableResult static func emergency(_ reason: String) -> Bool {
        latchStop(latch)
        try? write("stopped||0||0|1")
        let workersStopped = macWaitForWorkers(), inputsRecovered = MacInputLedger.recover()
        if !workersStopped || !inputsRecovered { emit(["ev": "visual_warning", "message": "Input cleanup is incomplete; control stays stopped."]) }
        return workersStopped && inputsRecovered
    }
}

// A worker cancels itself when its own guard is revoked. This avoids sending a
// signal to a numeric PID that may have been recycled by the operating system.
enum MacWorkerLifetime {
    static let gate = NSLock()
    static var enabled = false, wasActive = false
    static func markActive() { gate.lock(); if enabled { wasActive = true }; gate.unlock() }
    static func start() {
        gate.lock(); enabled = true; gate.unlock()
        Thread.detachNewThread {
            while true {
                autoreleasepool {
                gate.lock(); let active = wasActive; gate.unlock()
                if MacFence.latchBlocks(MacFence.latch) { _exit(0) }
                if let state = try? MacFence.read() {
                    if state.state == "stopped" || state.state == "paused" || (state.state == "idle" && active) { _exit(0) }
                    if state.state == "active" {
                        markActive()
                        if state.until <= MacFenceState.now || !MacDeadline.valid(state.bootUntil, now: MacDeadline.now) { _exit(0) }
                    }
                } else if active { _exit(0) }
                }
                Thread.sleep(forTimeInterval: 0.05)
            }
        }
    }
}

// Sends key-ups or button-ups and returns true only once the window server
// shows them all up. An event is handled some 40 ms after it is posted, and
// one whose process exits before that is lost (19 of 19 in a test): the
// release helper did exactly that, then cleared the journal, so the key stayed
// down and every later cleanup read "nothing held". seen says that the events
// of this round were handled; without it a state read too early could be the
// one from before the press. A round is about 200 ms; the clock ends it all well
// inside the second for which another process waits for the input lock.
func macReleaseUntilUp(rounds: Int = 3, send: () -> Void, isUp: () -> Bool, seen: () -> (() -> Bool), pause: () -> Void) -> Bool {
    for round in 1...rounds {
        let handled = seen(), started = MacDeadline.now
        send()
        for n in 1...40 {
            pause()
            let spent = MacDeadline.now &- started
            // Events never seen handled: only the last round takes the state alone.
            if (handled() || round == rounds && (n >= 20 || spent >= 100)) && isUp() { return true }
            if spent >= 200 { break }
        }
    }
    return false
}

// How a release is seen: whether a key or button is down, and how many events
// of a type the window server has handled. The contract self-test fakes both.
struct MacReleaseProbe {
    let isDown: (Bool, Int) -> Bool, count: (CGEventType) -> UInt32
    static let system = MacReleaseProbe(isDown: { isKey, n in
        isKey ? CGEventSource.keyState(.hidSystemState, key: CGKeyCode(n))
              : CGEventSource.buttonState(.hidSystemState, button: CGMouseButton(rawValue: UInt32(n)) ?? .left)
    }, count: { CGEventSource.counterForEventType(.hidSystemState, eventType: $0) })
}

enum MacInputLedger {
    static var path: String { MacFence.file + ".inputs" }
    // Lock the pinned private directory itself, so unlinking a separate lock
    // file cannot create two independent locks. A dead process releases flock.
    static func withLock<T>(_ body: () throws -> T) throws -> T {
        guard !MacFence.file.isEmpty else { throw AxonError("input_cleanup_failed", "Input lock has no control state.") }
        let root = URL(fileURLWithPath: MacFence.file).deletingLastPathComponent().path
        let fd = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard fd >= 0 else { throw AxonError("input_cleanup_failed", "Cannot open the input lock.") }
        defer { close(fd) }
        var held = stat()
        guard let pinned = MacFence.rootIdentity, fstat(fd, &held) == 0,
              held.st_uid == getuid(), held.st_mode & S_IFMT == S_IFDIR,
              held.st_mode & 0o077 == 0, held.st_dev == pinned.0, held.st_ino == pinned.1 else {
            throw AxonError("input_cleanup_failed", "The input lock is not private.")
        }
        let started = MacDeadline.now
        guard started > 0 else { throw AxonError("input_cleanup_failed", "The input-lock clock is unavailable.") }
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            let lockError = errno, now = MacDeadline.now
            guard lockError == EWOULDBLOCK || lockError == EAGAIN || lockError == EINTR,
                  now > 0, now >= started, now - started < 1000 else {
                throw AxonError("input_cleanup_failed", "Input dispatch did not release its lock; cleanup is unconfirmed.")
            }
            Thread.sleep(forTimeInterval: 0.005)
        }
        defer { flock(fd, LOCK_UN) }
        let current = try MacPrivateStorage.info(root)
        guard current.st_dev == held.st_dev, current.st_ino == held.st_ino, current.st_mode & S_IFMT == S_IFDIR else {
            throw AxonError("input_cleanup_failed", "The input lock directory was replaced.")
        }
        return try body()
    }
    static func read() throws -> [String: Any] {
        guard !MacFence.file.isEmpty, FileManager.default.fileExists(atPath: path) else { throw AxonError("input_cleanup_failed", "The input ledger is missing; cleanup cannot be confirmed.") }
        let info = try MacPrivateStorage.info(path)
        guard info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFREG else { throw AxonError("input_cleanup_failed", "The input ledger is not trusted.") }
        guard let value = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any],
              let keys = value["keys"] as? [Int], let buttons = value["buttons"] as? [Int],
              keys.allSatisfy({ $0 >= 0 && $0 < 256 }), buttons.allSatisfy({ $0 >= 0 && $0 <= 2 }) else {
            throw AxonError("input_cleanup_failed", "The input ledger is invalid; cleanup cannot be confirmed.")
        }
        return value
    }
    static func save(_ value: [String: Any]) throws {
        try JSONSerialization.data(withJSONObject: value).write(to: URL(fileURLWithPath: path), options: [.atomic])
        guard chmod(path, 0o600) == 0 else { throw AxonError("input_cleanup_failed", "Cannot protect the input journal.") }
        // A held input is recorded before it is posted. Do not proceed if the
        // journal bytes cannot be flushed to the file the process just wrote.
        let fd = open(path, O_RDWR | O_NOFOLLOW)
        guard fd >= 0 else { throw AxonError("input_cleanup_failed", "Cannot open the input journal for flushing.") }
        defer { close(fd) }
        var written = stat()
        guard fstat(fd, &written) == 0, written.st_uid == getuid(), written.st_mode & S_IFMT == S_IFREG,
              written.st_mode & 0o077 == 0, written.st_nlink == 1, fsync(fd) == 0 else {
            throw AxonError("input_cleanup_failed", "Cannot confirm input journal file flush.")
        }
    }
    static func record(_ event: CGEvent, before: Bool) throws {
        var value = try read()
        let keyDown = event.type == .keyDown, keyUp = event.type == .keyUp
        let mouseDown = [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(event.type)
        let mouseUp = [.leftMouseUp, .rightMouseUp, .otherMouseUp].contains(event.type)
        if keyDown && before || keyUp && !before {
            let key = Int(event.getIntegerValueField(.keyboardEventKeycode)); var keys = value["keys"] as! [Int]
            if keyDown { if !keys.contains(key) { keys.append(key) } } else { keys.removeAll { $0 == key } }
            value["keys"] = keys
        } else if mouseDown && before || mouseUp && !before {
            let button = Int(event.getIntegerValueField(.mouseEventButtonNumber)); var buttons = value["buttons"] as! [Int]
            if mouseDown { if !buttons.contains(button) { buttons.append(button) } } else { buttons.removeAll { $0 == button } }
            value["buttons"] = buttons
        } else { return }
        try save(value)
    }
    // Posts one event; true when the journal may record it as done. A key-up or
    // button-up may only once it is seen up: Stop can end this process right after the post,
    // the event is then lost, and an empty journal would call that clean. One
    // not seen within 100 ms stays recorded, so the next cleanup sends it again.
    static func arrived(_ event: CGEvent, poster: (CGEvent) -> Void = { $0.post(tap: .cghidEventTap) }, probe: MacReleaseProbe = .system) -> Bool {
        let key = event.type == .keyUp
        guard key || [.leftMouseUp, .rightMouseUp, .otherMouseUp].contains(event.type) else {
            poster(event); return true
        }
        let number = Int(event.getIntegerValueField(key ? .keyboardEventKeycode : .mouseEventButtonNumber))
        let before = probe.count(event.type), started = MacDeadline.now
        poster(event)
        while true {
            if probe.count(event.type) != before && !probe.isDown(key, number) { return true }
            if MacDeadline.now &- started >= 100 { return false }
            Thread.sleep(forTimeInterval: 0.0005)
        }
    }
    // Posting and the permission preflight are passed in only by the contract
    // self-test, which records the events instead of sending them.
    static let systemPost: (CGEvent) -> Void = { markedEvent($0)?.post(tap: .cghidEventTap) }
    static let systemCanPost: () -> Bool = { CGPreflightPostEventAccess() }
    private static func confirmUp(_ events: [CGEvent], keys: [Int], buttons: [Int], poster: (CGEvent) -> Void, probe: MacReleaseProbe) -> Bool {
        if events.isEmpty { return true }
        let types = Set(events.map { $0.type.rawValue }).compactMap { CGEventType(rawValue: $0) }
        func counts() -> [UInt32] { types.map { probe.count($0) } }
        let wanted = types.map { t in UInt32(events.filter { $0.type == t }.count) }
        return macReleaseUntilUp(
            send: { for event in events { poster(event) } },
            isUp: { !keys.contains { probe.isDown(true, $0) } && !buttons.contains { probe.isDown(false, $0) } },
            seen: { let before = counts(); return { zip(zip(counts(), before), wanted).allSatisfy { $0.0 &- $0.1 >= $1 } } },
            pause: { Thread.sleep(forTimeInterval: 0.005) })
    }
    // keeping: keys of a live hold (between calls) that stay down; every other
    // key and every button is released. Callers outside the worker that owns
    // the hold (guardian, watchdog, --release-inputs, activate, clear_stop)
    // always pass nothing and release everything.
    static func recover(keeping: Set<Int> = [], location: () -> CGPoint? = { CGEvent(source: nil)?.location },
                        poster: (CGEvent) -> Void = systemPost, canPost: () -> Bool = systemCanPost, probe: MacReleaseProbe = .system) -> Bool {
        do {
            return try withLock { try recoverLocked(keeping: keeping, location: location, poster: poster, canPost: canPost, probe: probe) }
        } catch { return false }
    }
    private static func recoverLocked(keeping: Set<Int>, location: () -> CGPoint?, poster: (CGEvent) -> Void, canPost: () -> Bool, probe: MacReleaseProbe) throws -> Bool {
            let value = try read()
            let keys = value["keys"] as! [Int], lifted = keys.filter { !keeping.contains($0) }
            if lifted.isEmpty && (value["buttons"] as! [Int]).isEmpty { return true }
            let buttons = value["buttons"] as! [Int]
            // Resolve before posting any release, including key-up events.
            // A missing location retains the entire journal unchanged.
            let position = buttons.isEmpty ? nil : location()
            if !buttons.isEmpty && position == nil { return false }
            guard canPost() else { return false }
            let source = CGEventSource(stateID: .hidSystemState)
            var releases: [CGEvent] = []
            for key in lifted {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(key), keyDown: false) else { return false }
                releases.append(event)
            }
            if !buttons.isEmpty {
                // Never invent a screen position for a release: an up event at
                // (0, 0) could affect the wrong window on a different display.
                guard let position = position else { return false }
                for button in buttons {
                    guard let event = CGEvent(mouseEventSource: source, mouseType: button == 0 ? .leftMouseUp : button == 1 ? .rightMouseUp : .otherMouseUp,
                                              mouseCursorPosition: position, mouseButton: CGMouseButton(rawValue: UInt32(button))!) else { return false }
                    releases.append(event)
                }
            }
            // The journal is the proof every later cleanup reads: keep it unless
            // the keys and buttons are seen up.
            guard confirmUp(releases, keys: lifted, buttons: buttons, poster: poster, probe: probe) else { return false }
            try save(["keys": keys.filter { keeping.contains($0) }, "buttons": [Int]()]); return true
    }
    // The hold thread's only output: key-ups for its own keys, posted directly
    // (the Stop fence is skipped by design, as recover does: letting go is
    // never refused), then the keys leave the journal. If the lock cannot be
    // had, the key-ups still go out and false says the journal is unconfirmed.
    static func releaseKeys(_ keys: [Int], poster: (CGEvent) -> Void = systemPost, canPost: () -> Bool = systemCanPost, probe: MacReleaseProbe = .system) -> Bool {
        func lift() -> Bool {
            guard canPost() else { return false }
            let source = CGEventSource(stateID: .hidSystemState)
            var releases: [CGEvent] = []
            for key in keys {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(key), keyDown: false) else { return false }
                event.flags = []
                releases.append(event)
            }
            return confirmUp(releases, keys: keys, buttons: [], poster: poster, probe: probe)
        }
        do {
            return try withLock {
                guard lift() else { return false }
                var value = try read()
                value["keys"] = (value["keys"] as! [Int]).filter { !keys.contains($0) }
                try save(value); return true
            }
        } catch { _ = lift(); return false }
    }
}

// Birth-time-bound registry. Workers exit cooperatively after guard revocation;
// the guardian never signals a potentially recycled numeric PID.
func macRegisterWorker() throws {
    let file = MacFence.file + ".worker-\(getpid())"
    try Data((try macProcessStart(getpid())).utf8).write(to: URL(fileURLWithPath: file), options: [.atomic])
    chmod(file, 0o600)
}
@discardableResult func macWaitForWorkers() -> Bool {
    let root = URL(fileURLWithPath: MacFence.file).deletingLastPathComponent()
    let prefix = URL(fileURLWithPath: MacFence.file).lastPathComponent + ".worker-"
    guard let names = try? FileManager.default.contentsOfDirectory(atPath: root.path) else { return false }
    var confirmed = true, pending: [(pid_t, String)] = []
    for name in names where name.hasPrefix(prefix) {
        let file = root.appendingPathComponent(name)
        guard let pid = pid_t(name.dropFirst(prefix.count)), pid > 0, pid != getpid(),
              let info = try? MacPrivateStorage.info(file.path), info.st_uid == getuid(),
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o077 == 0, info.st_nlink == 1, info.st_size <= 128,
              let expected = try? String(contentsOf: file, encoding: .utf8), !expected.isEmpty else { confirmed = false; continue }
        if let actual = try? macProcessStart(pid) {
            if actual != expected { continue } // PID was reused; never kill the new process.
            pending.append((pid, expected))
        } else if kill(pid, 0) == 0 || errno != ESRCH { confirmed = false }
    }
    guard !pending.isEmpty else { return confirmed }
    let start = MacDeadline.now
    guard start > 0 else { return false }
    while !pending.isEmpty {
        pending.removeAll { item in
            let (pid, expected) = item
            if let actual = try? macProcessStart(pid) { return actual != expected }
            return kill(pid, 0) != 0 && errno == ESRCH
        }
        if pending.isEmpty { break }
        let now = MacDeadline.now
        if now == 0 || now < start || now - start >= 1000 { break }
        Thread.sleep(forTimeInterval: 0.005)
    }
    return confirmed && pending.isEmpty
}

// MARK: - Keys held between calls (#203 on macOS)
//
// Mirrors HoldPolicy.cs and HoldRunner: which keys, until when, and why a
// hold ends. The clocks, the fence, the journal, the foreground, the key-up
// and the report are passed in, so the contract self-test drives every
// release path without input.
// Secure keyboard entry (a password field): a hold lets go at once.
func macSecureInputEnabled() -> Bool { IsSecureEventInputEnabled() }

final class MacHoldState {
    let keys: [Int], names: [String], pid: pid_t, hwnd: Any?, session: String
    let startedMono: UInt64, untilMono: UInt64, untilWall: Int64
    var misses = 0
    var released: String?            // nil while held; otherwise the reason
    var releasedMono: UInt64 = 0
    init(keys: [Int], names: [String], pid: pid_t, hwnd: Any?, session: String, startedMono: UInt64, untilMono: UInt64, untilWall: Int64) {
        self.keys = keys; self.names = names; self.pid = pid; self.hwnd = hwnd; self.session = session
        self.startedMono = startedMono; self.untilMono = untilMono; self.untilWall = untilWall
    }
}

enum MacHoldPolicy {
    static let defaultMs = 20000, maxMs = 60000

    // The keys of one hold: the grammar and refusals of one burst segment
    // (modifiers, Caps Lock and Esc are refused there), with no timing.
    static func parseKeys(_ spec: String) throws -> (keys: [Int], names: [String]) {
        let s = spec.replacingOccurrences(of: " ", with: "").lowercased()
        if s.isEmpty || s.contains(":") || s.contains(",") || s == "none" {
            throw AxonError("bad_keys", "hold takes keys joined by +, such as w or w+a, with no timing. No input was sent.", "Fix the keys and send the hold again; nothing was pressed.")
        }
        let keys = try macParseKeyBurst(s + ":1")[0].keys.map { Int($0) }
        var names: [String] = []
        for part in s.split(separator: "+").map(String.init) where !names.contains(part) { names.append(part) }
        return (keys, names)
    }

    // How long to hold: the requested time, default 20 s, at most 60 s, and
    // never past the session's end (sessionLeftMs < 0: unknown).
    static func duration(requestedMs: Int, sessionLeftMs: Int) throws -> Int {
        if requestedMs < 0 || requestedMs > maxMs {
            throw AxonError("bad_arguments", "hold lasts 1 to \(maxMs) ms. No input was sent.", "Fix the duration and send the hold again; nothing was pressed.")
        }
        var ms = requestedMs == 0 ? defaultMs : requestedMs
        if sessionLeftMs >= 0 && ms > sessionLeftMs { ms = sessionLeftMs }
        if ms <= 0 { throw AxonError("session_limit", "Too little session time is left to hold keys. No input was sent.", "End and obtain a new human grant.") }
        return ms
    }

    static func pastDeadline(_ s: MacHoldState, monoNow: UInt64, wallNow: Int64) -> Bool {
        // Either clock ends it; a failed monotonic read ends it too.
        monoNow == 0 || monoNow >= s.untilMono || wallNow >= s.untilWall
    }

    // One tick of a running hold: the reason it must end now, or nil. The
    // deadline comes first and needs no I/O; then the fence; then the journal
    // (its keys gone means someone else released them: cleanup); then secure
    // input; and last the foreground, an accessibility round trip. Two misses
    // in a row count, as in a burst: the front app can read as another for an
    // instant while macOS switches. Each later check runs only if the earlier
    // ones pass.
    static func check(_ s: MacHoldState, monoNow: UInt64, wallNow: Int64, fence: () -> String?,
                      keysPresent: () -> Bool, secure: () -> Bool, samePid: () -> Bool) -> String? {
        if pastDeadline(s, monoNow: monoNow, wallNow: wallNow) { return "deadline" }
        if let code = fence() { return code == "control_stopped" ? "stopped" : "fence_" + code }
        if !keysPresent() { return "cleanup" }
        if secure() { return "secure_input" }
        if !samePid() { s.misses += 1; if s.misses >= 2 { return "focus_lost" } } else { s.misses = 0 }
        return nil
    }
}

// The running hold: one at a time, ended exactly once, with its keys lifted
// and the end reported. Its thread never calls post() or MacFence.check():
// those read per-operation statics the read loop rewrites.
final class MacHoldRunner {
    let gate = NSLock()
    let monoNow: () -> UInt64, wallNow: () -> Int64
    let release: ([Int]) -> Bool
    let releaseFailed: () -> Void
    let fence: (String, Bool) -> String?
    let keysPresent: ([Int]) -> Bool
    let secure: () -> Bool
    let frontmost: () -> pid_t
    let reported: ([String: Any]) -> Void   // the report of a hold that ended
    private var currentHold: MacHoldState?, lastHold: MacHoldState?
    init(monoNow: @escaping () -> UInt64, wallNow: @escaping () -> Int64, release: @escaping ([Int]) -> Bool, releaseFailed: @escaping () -> Void,
         fence: @escaping (String, Bool) -> String?, keysPresent: @escaping ([Int]) -> Bool, secure: @escaping () -> Bool,
         frontmost: @escaping () -> pid_t, reported: @escaping ([String: Any]) -> Void) {
        self.monoNow = monoNow; self.wallNow = wallNow; self.release = release; self.releaseFailed = releaseFailed
        self.fence = fence; self.keysPresent = keysPresent; self.secure = secure; self.frontmost = frontmost; self.reported = reported
    }
    var current: MacHoldState? { gate.lock(); defer { gate.unlock() }; return currentHold }
    var last: MacHoldState? { gate.lock(); defer { gate.unlock() }; return lastHold }
    // The keys the read loop's post-operation cleanup keeps down.
    var liveKeys: Set<Int> { gate.lock(); defer { gate.unlock() }; return Set(currentHold?.keys ?? []) }

    func begin(keys: [Int], names: [String], pid: pid_t, hwnd: Any?, session: String, ms: Int) -> MacHoldState {
        gate.lock(); defer { gate.unlock() }
        let mono = monoNow(), wall = wallNow()
        let h = MacHoldState(keys: keys, names: names, pid: pid, hwnd: hwnd, session: session,
                             startedMono: mono, untilMono: mono + UInt64(max(0, ms)), untilWall: wall + Int64(max(0, ms)))
        currentHold = h
        return h
    }
    // Ends the current hold (or only h, when given) once: lifts its keys
    // unless told not to, and reports it unless it was replaced by a new hold.
    // Returns the hold it ended, or nil if there was none.
    @discardableResult func end(_ why: String, lift: Bool, only h: MacHoldState? = nil) -> MacHoldState? {
        gate.lock()
        guard let ended = currentHold, ended.released == nil, h == nil || h === ended else { gate.unlock(); return nil }
        let lifted = lift ? release(ended.keys) : true
        ended.released = why; ended.releasedMono = monoNow()
        lastHold = ended; currentHold = nil
        gate.unlock()
        if !lifted { releaseFailed() }
        if why != "replaced" && why != "adopted" { reported(report(ended)) }
        return ended
    }
    // A timed burst on the held window takes the keys over, still down and
    // unreported (Windows HoldPolicy.Adopt). Any other burst ends the hold
    // as a next action. Returns the keys the burst now owns.
    func adopt(pid: pid_t, hwnd: Any?) -> [Int] {
        gate.lock(); let h = currentHold; gate.unlock()
        guard let held = h, held.released == nil else { return [] }
        let same = held.pid == pid && "\(held.hwnd ?? "")" == "\(hwnd ?? "")"
        end(same ? "adopted" : "next_action", lift: !same, only: held)
        return same ? held.keys : []
    }
    // One tick: false once the hold has ended. The fence's identity checks run
    // when full is set (every 7th tick, about every 105 ms); so does the
    // journal read.
    func tick(_ h: MacHoldState, full: Bool) -> Bool {
        gate.lock(); let live = currentHold === h && h.released == nil; gate.unlock()
        if !live { return false }
        let why = MacHoldPolicy.check(h, monoNow: monoNow(), wallNow: wallNow(),
                                      fence: { self.fence(h.session, full) },
                                      keysPresent: { !full || self.keysPresent(h.keys) },
                                      secure: secure, samePid: { self.frontmost() == h.pid })
        guard let reason = why else { return true }
        end(reason, lift: true, only: h)
        return false
    }
    func startThread(_ h: MacHoldState) {
        Thread.detachNewThread { [self] in
            var ticks = 0
            repeat { Thread.sleep(forTimeInterval: 0.015); ticks += 1 } while autoreleasepool(invoking: { tick(h, full: ticks % 7 == 0) })
        }
    }
    func report(_ h: MacHoldState) -> [String: Any] {
        var r: [String: Any] = ["keys": h.names]
        if let hwnd = h.hwnd { r["hwnd"] = hwnd }
        func since(_ t: UInt64) -> Int { t > h.startedMono ? Int(t - h.startedMono) : 0 }
        if let why = h.released {
            r["released"] = why; r["held_ms"] = since(h.releasedMono)
        } else {
            let now = monoNow()
            r["held_ms"] = since(now); r["ms_left"] = now >= h.untilMono ? 0 : Int(h.untilMono - now)
        }
        return r
    }
}
