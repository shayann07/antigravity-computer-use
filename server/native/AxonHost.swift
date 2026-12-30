// Axon host for macOS.
//
// Same line-delimited JSON protocol as the Windows host, so the Node driver
// above it is platform-agnostic. Reads and drives apps through the macOS
// Accessibility API (AXUIElement) rather than pixels, matching the Windows
// side's tree-first design.
//
// The attributed AX foundation is reused by the shared Antigravity runtime.
// Platform-specific permission, Stop, capture and input adapters live in macos/.
//
// Compilation, native contracts and real interactive qualification are separate
// gates. A successful build is not a claim of tested macOS desktop behavior.
//
// What the second review (Sep 2026) changed: window handles are stable now
// (a registry keyed on the AX element, not the app's window order, which
// shifts every time the user raises a window); Escape stops a run; clicks
// honour button, clicks and point; key chords go to the named window or
// refuse; drag, clipboard, describe, busy and banner ops exist; screenshots
// capture the window itself rather than whatever is drawn over it; typed
// newlines and tabs are keys; the snapshot walk has a time budget.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit

// Marks every event Axon posts. Real hardware input carries 0 here, so the
// presence tracker can tell the user apart from Axon - the macOS counterpart of
// the injected-event flag Windows sets in the kernel.
let AXON_EVENT_MARKER: Int64 = 0x41584F4E  // "AXON"

// MARK: - JSON plumbing

let emitLock = NSLock()

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let line = String(data: data, encoding: .utf8) else { return }
    emitLock.lock()
    print(line)
    fflush(stdout)
    emitLock.unlock()
}

struct AxonError: Error {
    let code: String
    let message: String
    let hint: String?
    // What an operation cut short by a Stop had already done, when that is
    // known for certain (a timed burst's segments and held time).
    let details: [String: Any]?
    init(_ code: String, _ message: String, _ hint: String? = nil, details: [String: Any]? = nil) {
        self.code = code; self.message = message; self.hint = hint; self.details = details
    }
}

func str(_ v: Any?) -> String? { return v as? String }
func int(_ v: Any?, _ fallback: Int) -> Int {
    if let n = v as? Int { return n }
    if let n = v as? Double { return Int(n) }
    if let s = v as? String, let n = Int(s) { return n }
    return fallback
}
func bool(_ v: Any?, _ fallback: Bool) -> Bool { return (v as? Bool) ?? fallback }
func pair(_ v: Any?) -> [Int]? {
    guard let arr = v as? [Any], arr.count >= 2 else { return nil }
    return [int(arr[0], 0), int(arr[1], 0)]
}

// MARK: - Presence

final class Presence {
    static let shared = Presence()
    private var tap: CFMachPort?
    private var lastAny = Date()
    private var lastCommit = Date()
    private var lastKind = "none"
    private var realEvents: Int = 0
    private var injectedEvents: Int = 0
    private var commitWindowPid: pid_t = 0
    // Escape while Axon is acting (or between the steps of a run, while the
    // server has it marked busy) is the user taking the machine back.
    private var stopRequested = false
    private var acting = 0
    private var taskActive = false
    private let lock = NSLock()
    private(set) var monitoring = false

    func start() {
        let mask: CGEventMask =
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.scrollWheel.rawValue) |
            (1 << CGEventType.keyDown.rawValue) |
            (1 << CGEventType.flagsChanged.rawValue)

        // Listen-only: this tap never modifies or swallows input, it only
        // observes, so it cannot interfere with the user's typing.
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: { _, type, event, _ in
                Presence.shared.observe(type: type, event: event)
                return Unmanaged.passUnretained(event)
            },
            userInfo: nil
        ) else { return }

        self.tap = tap
        let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        monitoring = true
    }

    fileprivate func observe(type: CGEventType, event: CGEvent) {
        let marker = event.getIntegerValueField(.eventSourceUserData)
        lock.lock()
        defer { lock.unlock() }
        if marker == AXON_EVENT_MARKER {
            injectedEvents += 1
            return
        }
        let now = Date()
        lastAny = now
        realEvents += 1
        lastKind = (type == .keyDown || type == .flagsChanged) ? "keyboard" : "mouse"
        if type != .mouseMoved {
            lastCommit = now
            // The window server, not the cached workspace value, and no
            // accessibility round trip inside the event tap.
            commitWindowPid = macWindowServerFrontPid() ?? 0
        }
        if type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == 53 && (acting > 0 || taskActive) {
            stopRequested = true
        }
    }

    var idleMs: Int {
        lock.lock(); defer { lock.unlock() }
        return Int(Date().timeIntervalSince(lastAny) * 1000)
    }
    var commitIdleMs: Int {
        lock.lock(); defer { lock.unlock() }
        return Int(Date().timeIntervalSince(lastCommit) * 1000)
    }
    var userPid: pid_t {
        lock.lock(); defer { lock.unlock() }
        return commitWindowPid
    }

    func beginAct() { lock.lock(); acting += 1; lock.unlock() }
    func endAct() { lock.lock(); acting = max(0, acting - 1); lock.unlock() }
    func setTask(_ on: Bool) {
        lock.lock()
        taskActive = on
        if !on && acting == 0 { stopRequested = false }
        lock.unlock()
    }
    var stopPending: Bool { lock.lock(); defer { lock.unlock() }; return stopRequested }
    func consumeStop() -> Bool {
        lock.lock(); defer { lock.unlock() }
        let s = stopRequested
        stopRequested = false
        return s
    }

    func active(_ thresholdMs: Int) -> Bool { return monitoring && idleMs < thresholdMs }
    func busy(_ thresholdMs: Int) -> Bool { return monitoring && commitIdleMs < thresholdMs }

    func waitForQuiet(idleMs wanted: Int, budgetMs budget: Int) -> Bool {
        if !monitoring { return true }
        var waited = 0
        while waited < budget {
            if idleMs >= wanted { return true }
            if stopPending { return false }
            Thread.sleep(forTimeInterval: 0.1)
            waited += 100
        }
        return idleMs >= wanted
    }

    func report() -> [String: Any] {
        lock.lock()
        let real = realEvents, inj = injectedEvents, kind = lastKind, stop = stopRequested
        lock.unlock()
        return [
            "monitoring": monitoring,
            "idle_ms": idleMs,
            "commit_idle_ms": commitIdleMs,
            "last_input": kind,
            "real_events": real,
            "injected_events": inj,
            "user_window": Int(userPid),
            "stop_requested": stop,
        ]
    }
}

func checkStop() throws { try MacFence.check() }

// MARK: - Accessibility helpers

func axAttr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, name as CFString, &value)
    return err == .success ? value : nil
}

func axString(_ el: AXUIElement, _ name: String) -> String? {
    return axAttr(el, name) as? String
}

func axBool(_ el: AXUIElement, _ name: String) -> Bool? {
    return axAttr(el, name) as? Bool
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    guard let raw = axAttr(el, kAXChildrenAttribute as String) else { return [] }
    return (raw as? [AXUIElement]) ?? []
}

func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success else { return [] }
    return (names as? [String]) ?? []
}

func axRect(_ el: AXUIElement) -> [Int]? {
    guard let posRaw = axAttr(el, kAXPositionAttribute as String),
          let sizeRaw = axAttr(el, kAXSizeAttribute as String) else { return nil }
    // These attributes are normally AXValue, but a misbehaving provider can
    // return something else. A force-cast there would crash the whole host and
    // take the session down, so the type is checked before casting.
    guard CFGetTypeID(posRaw) == AXValueGetTypeID(),
          CFGetTypeID(sizeRaw) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero
    var size = CGSize.zero
    AXValueGetValue(posRaw as! AXValue, .cgPoint, &origin)
    AXValueGetValue(sizeRaw as! AXValue, .cgSize, &size)
    if size.width <= 0 || size.height <= 0 { return nil }
    return [Int(origin.x), Int(origin.y), Int(size.width), Int(size.height)]
}

func axValueText(_ el: AXUIElement) -> String? {
    if let s = axAttr(el, kAXValueAttribute as String) as? String, !s.isEmpty { return s }
    return nil
}

func axAlive(_ el: AXUIElement) -> Bool {
    return axAttr(el, kAXRoleAttribute as String) != nil
}

// Whether a window is proven gone. An app busy opening another window (Cmd+N)
// can fail the read with "cannot complete" or a timeout for a moment; retiring
// the handle then made a window that still existed refuse every later call.
// Only an invalid element (or a dead app) is proof the window is gone.
func axWindowGone(_ el: AXUIElement, pid: pid_t) -> Bool {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &value)
    if err == .success { return false }
    if err == .invalidUIElement { return true }
    return kill(pid, 0) != 0 && errno == ESRCH
}

// The element under a screen point, for point clicks and describe.
// The name a snapshot lists for an element. A pixel click's approval label
// uses the same rule (MacFence.preview), so a target is named the same way.
func macSnapshotName(_ el: AXUIElement) -> String? {
    axString(el, kAXTitleAttribute as String)
        ?? axString(el, kAXDescriptionAttribute as String)
        ?? axString(el, "AXPlaceholderValue")
}

// The label of the element under a pixel click, for the approval rule only:
// hit-tested through the target app, which must own the element, inside the
// target window. Any failure, a secure field or no name gives "", which the
// ambiguous-target rule treats as sensitive. There is no fallback to the role
// (as on Windows, AxonHost.cs PreviewLabel).
func macPointLabel(_ point: [Int], _ a: [String: Any]) -> String {
    guard let (win, pid, _, _) = try? resolveWindow(a) else { return "" }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.25)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(app, Float(point[0]), Float(point[1]), &hit) == .success, let el = hit else { return "" }
    var owner: pid_t = 0
    guard AXUIElementGetPid(el, &owner) == .success, owner == pid, macElementInWindow(el, win) else { return "" }
    let role = (axString(el, kAXRoleAttribute as String) ?? "") + (axString(el, kAXSubroleAttribute as String) ?? "")
    if role.lowercased().contains("secure") { return "" }
    return macSnapshotName(el)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
}

func elementAt(_ x: Int, _ y: Int) -> AXUIElement? {
    let system = AXUIElementCreateSystemWide()
    var el: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(system, Float(x), Float(y), &el)
    return err == .success ? el : nil
}

// MARK: - Window registry
//
// The app's window array is ordered by z-order and reorders every time the
// user raises a window, so "pid * 1000 + index" named a different window a
// moment later. A handle here is minted once per AX element and stays with
// it for as long as the window exists - the same promise the Windows host
// makes with a real HWND.

final class WindowRegistry {
    private var entries: [Int: (el: AXUIElement, pid: pid_t)] = [:]
    private var retired: Set<Int> = []
    // Seeded from this process's pid rather than starting at 1, so a handle
    // number minted by a host that has since restarted (a client's cached
    // hwnd, from before the restart) cannot coincide with one this process
    // mints - see resolveWindow, which refuses a handle it never minted
    // rather than matching whatever a fresh enumeration numbers the same.
    private var next = Int(ProcessInfo.processInfo.processIdentifier) << 16
    private let lock = NSLock()

    func handle(for el: AXUIElement, pid: pid_t) -> Int {
        lock.lock(); defer { lock.unlock() }
        let directID = Int(axWindowID(el))
        if directID > 0 {
            entries[directID] = (el, pid)
            retired.remove(directID)
            return directID
        }
        for (h, e) in entries where e.pid == pid && CFEqual(e.el, el) { return h }
        let h = next
        next += 1
        entries[h] = (el, pid)
        return h
    }

    func lookup(_ h: Int) -> (AXUIElement, pid_t)? {
        lock.lock(); defer { lock.unlock() }
        guard let e = entries[h] else { return nil }
        if axWindowGone(e.el, pid: e.pid) {
            entries.removeValue(forKey: h)
            retired.insert(h)
            return nil
        }
        return (e.el, e.pid)
    }

    func isRetired(_ h: Int) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return retired.contains(h)
    }

    func prune() {
        lock.lock(); defer { lock.unlock() }
        for (h, e) in entries where axWindowGone(e.el, pid: e.pid) {
            entries.removeValue(forKey: h)
            retired.insert(h)
        }
    }

    func liveEntries() -> [(handle: Int, el: AXUIElement, pid: pid_t)] {
        lock.lock(); defer { lock.unlock() }
        var result: [(handle: Int, el: AXUIElement, pid: pid_t)] = []
        for (h, e) in entries {
            if !axWindowGone(e.el, pid: e.pid) {
                result.append((h, e.el, e.pid))
            } else {
                entries.removeValue(forKey: h)
                retired.insert(h)
            }
        }
        return result.sorted { $0.handle < $1.handle }
    }
}

let registry = WindowRegistry()

struct WindowInfo {
    let el: AXUIElement
    let pid: pid_t
    let title: String
    let handle: Int
    let app: NSRunningApplication
    let focused: Bool
}

// The short limit on the system-wide element (macSystemWide) is the limit of
// every accessibility call in this process. The first call to an app can take
// longer while macOS connects to it, and its windows then went missing from
// the first list of a task. So the first contact gets more time, once: an app
// that hangs costs that only one time.
final class MacFirstContact {
    static let shared = MacFirstContact()
    static let seconds: Float = 1.5
    private let lock = NSLock()
    private var met: Set<String> = []
    // Apps are told apart by process and start time: numbers are reused.
    func isFirst(_ pid: pid_t, started: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return met.insert("\(pid):\(started)").inserted
    }
    func allow(_ app: AXUIElement, pid: pid_t) {
        if isFirst(pid, started: (try? macProcessStart(pid)) ?? "") { AXUIElementSetMessagingTimeout(app, Self.seconds) }
    }
}
func enumerateWindows() -> [WindowInfo] {
    var out: [WindowInfo] = []
    var seenHandles: Set<Int> = []
    var appsByPid: [pid_t: NSRunningApplication] = [:]
    // NSWorkspace refreshes runningApplications from the main run loop, and
    // requests run on the read thread, so an app launched after the list was
    // first read can be missing for a while: its windows were not listed. The
    // window server's owners are always current, so any app with a normal
    // window joins as a fresh record.
    var apps = NSWorkspace.shared.runningApplications
    var known = Set(apps.map { $0.processIdentifier })
    if let rows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for row in rows where (row[kCGWindowLayer as String] as? Int) == 0 {
            guard let owner = row[kCGWindowOwnerPID as String] as? Int, owner > 0, !known.contains(pid_t(owner)),
                  let app = NSRunningApplication(processIdentifier: pid_t(owner)) else { continue }
            known.insert(pid_t(owner)); apps.append(app)
        }
    }
    for app in apps {
        guard app.activationPolicy == .regular, app.localizedName != nil else { continue }
        let pid = app.processIdentifier
        appsByPid[pid] = app
        let axApp = AXUIElementCreateApplication(pid)
        MacFirstContact.shared.allow(axApp, pid: pid)
        guard let wins = axAttr(axApp, kAXWindowsAttribute as String) as? [AXUIElement] else { continue }
        let focusedRaw = axAttr(axApp, kAXFocusedWindowAttribute as String)
        for win in wins {
            let title = axString(win, kAXTitleAttribute as String) ?? ""
            let handle = registry.handle(for: win, pid: pid)
            seenHandles.insert(handle)
            var focused = false
            if let f = focusedRaw, CFGetTypeID(f) == AXUIElementGetTypeID() { focused = CFEqual(f, win) }
            out.append(WindowInfo(el: win, pid: pid, title: title, handle: handle, app: app, focused: focused))
        }
    }
    // macOS kAXWindowsAttribute omits windows that are on an inactive Mission Control Space
    // even while their AXUIElement handles remain alive. Include live registered windows so
    // off-Space windows stay discoverable and classify as other_desktop instead of closed.
    for entry in registry.liveEntries() where !seenHandles.contains(entry.handle) {
        guard let app = appsByPid[entry.pid] ?? NSRunningApplication(processIdentifier: entry.pid),
              !app.isTerminated,
              axRect(entry.el) != nil else { continue }
        let title = axString(entry.el, kAXTitleAttribute as String) ?? ""
        out.append(WindowInfo(el: entry.el, pid: entry.pid, title: title, handle: entry.handle, app: app, focused: false))
    }
    return out
}

// MARK: - Session state

final class Snapshot {
    var elements: [AXUIElement] = []
    var pid: pid_t = 0
    var title: String = ""
    var taken = Date()
    // The window this snapshot was taken of, so snapshotElement can refuse to
    // hand out an element from some other window - see there.
    var handle: Int = 0
}

var snapshots: [String: Snapshot] = [:]
var snapSeq = 0
let maxSnapshots = 8

var idleThresholdMs = 1200
var waitBudgetMs = 6000
var defaultMode = "share"

func modeOf(_ a: [String: Any]) -> String {
    return str(a["mode"]) ?? defaultMode
}

func guardSameWindow(_ a: [String: Any], _ targetPid: pid_t) throws {
    // take and exclusive both mean "go now", matching the Windows host.
    let m = modeOf(a)
    if m == "take" || m == "exclusive" { return }
    if !Presence.shared.monitoring || targetPid == 0 { return }
    if !Presence.shared.busy(idleThresholdMs) { return }
    if Presence.shared.userPid != targetPid { return }
    if macFrontmostPid() != targetPid { return }
    throw AxonError("user_in_window", "The user is working in that app right now.",
                    "Work somewhere else, wait for them to stop, or pass mode:\"take\".")
}

func guardDisturb(_ a: [String: Any]) throws -> Int {
    let mode = modeOf(a)
    if mode == "take" || mode == "exclusive" { return -1 }
    if !Presence.shared.monitoring { return -1 }
    if !Presence.shared.active(idleThresholdMs) { return -1 }
    if mode == "yield" {
        throw AxonError("user_busy",
                        "The user is using the mouse or keyboard, and this step needs the cursor or the foreground.",
                        "Reading and AX actions still work while they are busy.")
    }
    let start = Date()
    if !Presence.shared.waitForQuiet(idleMs: idleThresholdMs, budgetMs: waitBudgetMs) {
        try checkStop()
        throw AxonError("user_busy",
                        "Waited \(waitBudgetMs)ms but the user is still active.",
                        "Reading and AX actions still work. Retry later, or pass mode:\"take\".")
    }
    return Int(Date().timeIntervalSince(start) * 1000)
}

// MARK: - Ops

func trusted() -> Bool {
    return AXIsProcessTrusted()
}

func requireTrust() throws {
    if !trusted() {
        throw AxonError("accessibility_denied",
                        "macOS refused Accessibility access: the app that started Computer Use is not allowed to control this Mac.",
                        macGrantsAreSettingsOnly ? macSettingsOnlySteps
                            : "Grant it in System Settings > Privacy & Security > Accessibility to the app that started Computer Use (for example Antigravity or Terminal), then quit that app completely and open it again.")
    }
}

func opListApps(_ a: [String: Any]) throws -> [String: Any] {
    try requireTrust()
    registry.prune()
    var out: [[String: Any]] = []
    let front = macFrontmostPid()
    for w in enumerateWindows() {
        let rect = axRect(w.el)
        let state = macInspectWindowState(window: w.el, pid: w.pid, title: w.title, rect: rect, app: w.app)
        out.append([
            "hwnd": w.handle,
            "pid": Int(w.pid),
            "title": w.title,
            "class": axString(w.el, kAXRoleAttribute as String) ?? "AXWindow",
            "process": w.app.localizedName ?? "",
            "path": (try macProcessPath(w.pid)),
            "rect": rect as Any,
            "minimized": state.minimized,
            "hidden": state.hidden,
            "fullscreen": state.fullscreen,
            "other_desktop": state.otherDesktop,
            "foreground": w.focused && w.pid == front && !state.minimized && !state.hidden && !state.otherDesktop,
        ])
    }
    return ["windows": out, "dpi_mode": "native", "platform": "darwin"]
}

func resolveWindow(_ a: [String: Any]) throws -> (AXUIElement, pid_t, String, Int) {
    try requireTrust()
    let wantHandle = int(a["hwnd"], -1)
    if wantHandle > 0 {
        if let hit = registry.lookup(wantHandle) {
            return (hit.0, hit.1, axString(hit.0, kAXTitleAttribute as String) ?? "", wantHandle)
        }
        if !registry.isRetired(wantHandle) {
            _ = enumerateWindows()
            if let hit = registry.lookup(wantHandle) {
                return (hit.0, hit.1, axString(hit.0, kAXTitleAttribute as String) ?? "", wantHandle)
            }
        }
        if registry.isRetired(wantHandle) || a["__pid"] != nil || a["__started"] != nil {
            throw AxonError("identity_changed", "The target window handle is stale because the window closed or its identity changed. Run apps once to discover current windows; do not poll the stale handle.")
        }
        // Accessibility leaves out windows on other Spaces; the window server
        // still lists them, but also lists closed windows an app keeps.
        let known = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(truncatingIfNeeded: wantHandle)) as? [[String: Any]])?.isEmpty == false
        throw AxonError("window_not_found", known ? "macOS does not show that window here now: it is on another Space or was closed. No Space was switched." : "No window matched hwnd/title.",
                        known ? "Run apps once. If the window is not listed but the person still has it open, ask them to bring it to this Space." : "Call list_apps and pass an hwnd from its result.")
    }
    // A handle is only ever minted by enumerateWindows(), so any hwnd the
    // caller could legitimately know about was already in the registry
    // above; never fall back from an explicit hwnd to a title search.
    if let wantTitle = str(a["title"]), !wantTitle.isEmpty {
        let all = enumerateWindows()
        let exact = all.filter { $0.title == wantTitle }
        if exact.count == 1 {
            let w = exact[0]
            return (w.el, w.pid, w.title, w.handle)
        }
        if exact.count > 1 {
            throw AxonError("ambiguous_selector", "Multiple windows share that exact title. Select a specific hwnd from apps.")
        }
        let lowered = wantTitle.lowercased()
        let partial = all.filter { $0.title.lowercased().contains(lowered) }
        if partial.count == 1 {
            let w = partial[0]
            return (w.el, w.pid, w.title, w.handle)
        }
        if partial.count > 1 {
            throw AxonError("ambiguous_selector", "Multiple windows match that title. Select a specific hwnd from apps.")
        }
    }
    throw AxonError("window_not_found", "No window matched hwnd/title.",
                    "Call list_apps and pass an hwnd from its result.")
}

let interestingActions: Set<String> = ["AXPress", "AXIncrement", "AXDecrement", "AXShowMenu", "AXPick", "AXConfirm"]
let toggleRoles: Set<String> = ["AXCheckBox", "AXRadioButton", "AXToggle", "AXSwitch"]
let macFrameSubroles: Set<String> = ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"]

func macEnableWebAccessibility(_ pid: pid_t) {
    let axApp = AXUIElementCreateApplication(pid)
    _ = AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
}

func macHasWebArea(_ root: AXUIElement, maxVisit: Int = 250) -> Bool {
    var stack: [AXUIElement] = [root]
    var visited = 0
    while !stack.isEmpty && visited < maxVisit {
        let el = stack.removeLast()
        visited += 1
        if axString(el, kAXRoleAttribute as String) == "AXWebArea" { return true }
        for kid in axChildren(el).reversed() { stack.append(kid) }
    }
    return false
}

func macIsWebOrElectronApp(pid: pid_t, window: AXUIElement) -> Bool {
    if let app = NSRunningApplication(processIdentifier: pid) {
        let bid = (app.bundleIdentifier ?? "").lowercased()
        let name = (app.localizedName ?? "").lowercased()
        let webIds = ["chrome", "chromium", "safari", "webkit", "firefox", "brave", "edgemac", "arc", "vivaldi", "opera", "slack", "vscode", "cursor", "electron", "discord", "notion", "obsidian", "teams", "whatsapp"]
        if webIds.contains(where: { bid.contains($0) || name.contains($0) }) { return true }
    }
    return macHasWebArea(window, maxVisit: 80)
}

func macPatterns(role: String, actions: [String], hasNameOrId: Bool) -> [String] {
    var out: [String] = []
    func add(_ p: String) { if !out.contains(p) { out.append(p) } }
    if toggleRoles.contains(role) { add("Toggle") }
    if role == "AXTextField" || role == "AXTextArea" || role == "AXComboBox" || role == "AXSearchField" { add("Value") }
    if role == "AXSlider" || role == "AXValueIndicator" || role == "AXProgressIndicator" || actions.contains("AXIncrement") || actions.contains("AXDecrement") { add("RangeValue") }
    if role == "AXPopUpButton" || role == "AXComboBox" || actions.contains("AXShowMenu") { add("ExpandCollapse") }
    if role == "AXRadioButton" || role == "AXTab" { add("SelectionItem") }
    if role == "AXScrollArea" || role == "AXScrollBar" { add("Scroll") }
    let layoutRoles: Set<String> = ["AXGroup", "AXUnknown", "AXSplitGroup", "AXLayoutArea", "AXWebArea", "AXWindow", "AXScrollArea"]
    if (actions.contains("AXPress") || actions.contains("AXConfirm") || actions.contains("AXPick")) && (!layoutRoles.contains(role) || hasNameOrId) {
        add("Invoke")
    }
    for raw in actions {
        let stripped = raw.replacingOccurrences(of: "AX", with: "")
        if !stripped.isEmpty && (!layoutRoles.contains(role) || hasNameOrId || stripped != "Press") {
            add(stripped)
        }
    }
    return out
}

func opSnapshot(_ a: [String: Any]) throws -> [String: Any] {
    let (win, pid, title, handle) = try resolveWindow(a)
    let budgetMs = int(a["time_budget_ms"], 4000)
    let started = MacDeadline.now
    // Overlaps Vision's one-time model load with the walk below.
    MacOcrWarmup.start()

    macEnableWebAccessibility(pid)
    let isWebCandidate = macIsWebOrElectronApp(pid: pid, window: win)
    if isWebCandidate && !macHasWebArea(win, maxVisit: 120) {
        let waitCapMs = min(450, max(0, budgetMs / 3))
        var waitedMs = 0
        while waitedMs < waitCapMs {
            if MacDeadline.walkBudgetExceeded(start: started, now: MacDeadline.now, budgetMs: budgetMs) { break }
            Thread.sleep(forTimeInterval: 0.05)
            waitedMs += 50
            if macHasWebArea(win, maxVisit: 160) { break }
        }
    }

    let requestedNodes = int(a["max_nodes"], 1500)
    let walkMaxNodes = isWebCandidate ? max(requestedNodes, 1200) : max(requestedNodes, 600)
    let maxDepth = int(a["max_depth"], isWebCandidate ? 42 : 28)
    let interactiveOnly = bool(a["interactive_only"], false)

    var nodes: [[String: Any]] = []
    var elements: [AXUIElement] = []
    var truncated = false
    var overBudget = false
    var foundWebArea = false

    var stack: [(AXUIElement, Int)] = [(win, 0)]
    while !stack.isEmpty {
        if nodes.count >= walkMaxNodes { truncated = true; break }
        if MacDeadline.walkBudgetExceeded(start: started, now: MacDeadline.now, budgetMs: budgetMs) { overBudget = true; break }
        let (el, depth) = stack.removeLast()

        let rect = axRect(el)
        let actions = axActions(el)
        let role = axString(el, kAXRoleAttribute as String) ?? "AXUnknown"
        let subrole = axString(el, kAXSubroleAttribute as String) ?? ""
        let isSecure = role.lowercased().contains("secure") || subrole.lowercased().contains("secure")
        if role == "AXWebArea" { foundWebArea = true }
        let name = macSnapshotName(el)
        let ident = axString(el, kAXIdentifierAttribute as String)
        let textVal = !isSecure ? axValueText(el) : nil
        let hasNameOrId = !(name?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            || !(ident?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasText = !(textVal?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let patterns = macPatterns(role: role, actions: actions, hasNameOrId: hasNameOrId)
        let interactive = !patterns.isEmpty || actions.contains { interestingActions.contains($0) }

        var include = true
        if interactiveOnly && depth > 0 && !interactive { include = false }
        if rect == nil && depth > 0 { include = false }
        if depth > 0 && (role == "AXGroup" || role == "AXSplitGroup" || role == "AXUnknown" || role == "AXLayoutArea") && !hasNameOrId && !hasText {
            include = false
        }

        if include {
            var node: [String: Any] = ["i": nodes.count, "role": macRole(role), "depth": depth]
            if let n = name, !n.isEmpty { node["name"] = n }
            if let id = ident, !id.isEmpty { node["id"] = id; node["aid"] = id }
            if let r = rect { node["rect"] = r }
            if !patterns.isEmpty { node["patterns"] = patterns }
            if let t = textVal {
                node["text"] = t.count > 4000 ? String(t.prefix(4000)) + "...[truncated]" : t
            }
            var state: [String: Any] = [:]
            if let enabled = axBool(el, kAXEnabledAttribute as String), !enabled { state["disabled"] = true }
            if let focused = axBool(el, kAXFocusedAttribute as String), focused { state["focused"] = true }
            if let selected = axBool(el, kAXSelectedAttribute as String), selected { state["selected"] = true }
            if let expanded = axBool(el, kAXExpandedAttribute as String) { state["expanded"] = expanded }
            if toggleRoles.contains(role), let v = axAttr(el, kAXValueAttribute as String) as? Int {
                state["toggle"] = v == 1 ? "on" : (v == 2 ? "mixed" : "off")
            }
            if !state.isEmpty { node["state"] = state }
            // The window's own frame, which macOS describes for every window,
            // so it is no evidence the app is readable (the TitleBar rule on
            // Windows). Without this a canvas window never got OCR.
            if depth == 1 && (macFrameSubroles.contains(subrole) || (role == "AXStaticText" && !title.isEmpty && (name == title || textVal == title))) { node["frame_control"] = true }
            nodes.append(node)
            elements.append(el)
        }

        if depth < maxDepth && !isSecure {
            let kids = axChildren(el)
            for kid in kids.reversed() { stack.append((kid, depth + 1)) }
        }
    }

    // A poll (wait_for) reads without keeping, so it neither bumps the
    // sequence nor evicts a snapshot the model is still acting on.
    let register = bool(a["register"], true)
    var sid: String? = nil
    if register {
        snapSeq += 1
        sid = "s\(snapSeq)"
        let snap = Snapshot()
        snap.elements = elements
        snap.pid = pid
        snap.title = title
        snap.handle = handle
        snapshots[sid!] = snap
    }
    while snapshots.count > maxSnapshots {
        if let oldest = snapshots.min(by: { $0.value.taken < $1.value.taken })?.key {
            snapshots.removeValue(forKey: oldest)
        } else { break }
    }

    var out: [String: Any] = [
        "snapshot_id": sid as Any,
        "hwnd": handle,
        "title": title,
        "rect": axRect(win) as Any,
        "node_count": nodes.count,
        "truncated": truncated || overBudget,
        "nodes": nodes,
    ]
    if foundWebArea { out["web"] = true }
    if overBudget { out["time_budget_ms"] = budgetMs }
    return out
}

// Selector targeting, so the macOS surface matches the Windows one instead of
// forcing every caller to take a snapshot first.
func findBySelector(_ a: [String: Any]) throws -> (AXUIElement, pid_t) {
    guard let sel = a["selector"] as? [String: Any] else {
        throw AxonError("bad_selector", "Selector must be an object.", nil)
    }
    let wantName = str(sel["name"])
    let wantRole = str(sel["role"])
    let wantId = str(sel["automation_id"])
    if wantName == nil && wantRole == nil && wantId == nil {
        throw AxonError("bad_selector", "Selector needs at least one of automation_id, name, or role.", nil)
    }
    let (win, pid, _, _) = try resolveWindow(a)

    var stack: [AXUIElement] = [win]
    var seen = 0
    while !stack.isEmpty && seen < 4000 {
        let el = stack.removeLast()
        seen += 1
        let role = axString(el, kAXRoleAttribute as String) ?? ""
        let name = axString(el, kAXTitleAttribute as String)
            ?? axString(el, kAXDescriptionAttribute as String)
        let ident = axString(el, kAXIdentifierAttribute as String)
        var ok = true
        if let w = wantName, name != w { ok = false }
        if let w = wantRole, role != w && role != "AX" + w { ok = false }
        if let w = wantId, ident != w { ok = false }
        if ok { return (el, pid) }
        for kid in axChildren(el) { stack.append(kid) }
    }
    throw AxonError("element_not_found", "No element matched the selector.",
                    "Take a snapshot to see what the window actually exposes.")
}

// One entry point for every way an action can name its target.
func resolveTarget(_ a: [String: Any]) throws -> (AXUIElement, pid_t) {
    if a["index"] != nil { return try snapshotElement(a) }
    if a["selector"] != nil { return try findBySelector(a) }
    if let p = pair(a["point"]) {
        let (_, pid, _, _) = try resolveWindow(a)
        guard let el = elementAt(p[0], p[1]) else {
            throw AxonError("no_element_at_point", "Nothing is at that point.", "Check the coordinates against with_rects:true.")
        }
        return (el, pid)
    }
    throw AxonError("no_target", "Provide index, selector or point.",
                    "Prefer an index from a snapshot.")
}

func snapshotElement(_ a: [String: Any]) throws -> (AXUIElement, pid_t) {
    var sid = str(a["snapshot_id"]) ?? ""
    guard !sid.isEmpty else { throw AxonError("stale_observation", "A native snapshot ID is required.") }
    if sid.isEmpty {
        if snapSeq == 0 {
            throw AxonError("no_snapshot", "No snapshot has been taken yet.",
                            "Call snapshot on the target window first.")
        }
        sid = "s\(snapSeq)"
    }
    guard let snap = snapshots[sid] else {
        throw AxonError("snapshot_expired", "Snapshot \(sid) is no longer held.", "Take a fresh snapshot.")
    }
    // The caller's window wins. An index resolved with no snapshot_id falls
    // back to the newest snapshot taken of ANY window - if the model read a
    // dialog or a second window after reading the one it means to act on,
    // that snapshot, not the target's, would otherwise supply the element
    // (the Windows host guards the same way in SnapshotElement). When the
    // caller named a window, only a snapshot of that window may answer.
    let wantHandle = int(a["hwnd"], -1)
    guard wantHandle > 0, snap.handle == wantHandle, Date().timeIntervalSince(snap.taken) * 1000 <= Double(MacContract.value["frame_ms"] as? Int ?? 90000) else {
        throw AxonError("stale_observation", "The native snapshot belongs to another window or has expired.")
    }
    let idx = int(a["index"], -1)
    guard idx >= 0 && idx < snap.elements.count else {
        throw AxonError("index_out_of_range",
                        "Index \(idx) is outside snapshot \(sid) (0..\(snap.elements.count - 1)).",
                        "Re-read the snapshot listing.")
    }
    let el = snap.elements[idx]
    if !axAlive(el) {
        throw AxonError("element_stale", "Element \(idx) from \(sid) no longer exists.",
                        "The UI changed. Take a fresh snapshot.")
    }
    return (el, snap.pid)
}

func markedEvent(_ e: CGEvent?) -> CGEvent? {
    e?.setIntegerValueField(.eventSourceUserData, value: AXON_EVENT_MARKER)
    return e
}

func post(_ e: CGEvent?) throws {
    try MacFence.check()
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
        throw AxonError("mac_permissions_required", "Native input permission was revoked. No further input was sent.")
    }
    guard let event = markedEvent(e) else { throw AxonError("event_creation_failed", "Cannot construct native input.") }
    if [.leftMouseDown,.rightMouseDown,.otherMouseDown,.leftMouseDragged,.rightMouseDragged,.otherMouseDragged,.scrollWheel].contains(event.type) {
        if let stroke = macStrokeTarget, [.leftMouseDragged,.rightMouseDragged,.otherMouseDragged].contains(event.type) { try macCheckStrokePoint(event.location, stroke) }
        else { try macCheckTargetPoint(event.location,MacFence.current) }
    }
    try MacInputLedger.withLock {
        try MacInputLedger.record(event, before: true)
        if event.type == .mouseMoved { try MacFence.approached() } else { try MacFence.dispatched() }
        if MacInputLedger.arrived(event) { try MacInputLedger.record(event, before: false) }
    }
}

// What the element looks like now the action has landed, so the caller does not
// need a second read just to confirm - the Windows host does the same.
func nowState(_ el: AXUIElement) -> [String: Any]? {
    var now: [String: Any] = [:]
    if let v = axAttr(el, kAXValueAttribute as String) {
        if let s = v as? String, !s.isEmpty { now["text"] = s.count > 200 ? String(s.prefix(200)) + "..." : s }
        else if let b = v as? Bool { now["value"] = b }
        else if let n = v as? Int { now["value"] = n }
    }
    if let enabled = axBool(el, kAXEnabledAttribute as String), !enabled { now["disabled"] = true }
    return now.isEmpty ? nil : now
}

func mouseTypes(_ button: String) -> (CGEventType, CGEventType, CGEventType, CGMouseButton) {
    if button == "right" { return (.rightMouseDown, .rightMouseUp, .rightMouseDragged, .right) }
    if button == "middle" { return (.otherMouseDown, .otherMouseUp, .otherMouseDragged, .center) }
    return (.leftMouseDown, .leftMouseUp, .leftMouseDragged, .left)
}

func opClick(_ a: [String: Any]) throws -> [String: Any] {
    var res: [String: Any] = [:]
    let button = (str(a["button"]) ?? "left").lowercased()
    let clicks = max(1, min(3, int(a["clicks"], 1)))
    let forcePhysical = bool(a["physical"], false)

    var target: AXUIElement? = nil
    var point = CGPoint.zero
    if let p = pair(a["point"]) {
        // A point click names its window for policy, and its point for the pointer.
        let (_, pid, _, _) = try resolveWindow(a)
        try guardSameWindow(a, pid)
        point = CGPoint(x: Double(p[0]), y: Double(p[1]))
    } else {
        let (el, pid) = try resolveTarget(a)
        try guardSameWindow(a, pid)
        target = el
        if axBool(el, kAXEnabledAttribute as String) == false {
            throw AxonError("element_disabled", "The observed control is disabled. No click was sent.", "Wait for it to become enabled and observe again.")
        }
        // AXPress is the counterpart of the Windows invoke pattern: no cursor
        // movement, nothing the user can feel. Only for a plain left click.
        if !forcePhysical && button == "left" && clicks == 1 && axActions(el).contains("AXPress") {
            try MacFence.dispatched()
            // A button may answer only after its work, such as opening a panel.
            AXUIElementSetMessagingTimeout(el, MacFirstContact.seconds)
            defer { AXUIElementSetMessagingTimeout(el, 0) }
            if AXUIElementPerformAction(el, "AXPress" as CFString) == .success {
                res["method"] = "ax_press"
                Thread.sleep(forTimeInterval: 0.04)
                if let now = nowState(el) { res["now"] = now }
                return res
            }
            throw AxonError("input_outcome_unknown", "The provider did not confirm invocation; no physical fallback was sent.")
        }
        guard let full = axRect(el) else {
            throw AxonError("no_click_point", "Element has no on-screen rectangle.", "Scroll it into view first.")
        }
        // #223: the middle of a control scrolled out of view lies on whatever
        // is drawn there now (another control in the same window), which a
        // window-level target check cannot tell apart. Click only where it shows.
        guard let rect = macVisibleRect(full, clips: macClipRects(el)) else {
            throw AxonError("no_click_point", "That control is scrolled out of view, so a real click would land on something else. No click was sent.",
                            "Scroll the pane around it until it shows (into_view where the control supports it), observe again, then click. A semantic click (physical false) presses it without the pointer.")
        }
        point = CGPoint(x: Double(rect[0] + rect[2] / 2), y: Double(rect[1] + rect[3] / 2))
    }

    let waited = try guardDisturb(a)
    if waited > 0 { res["waited_for_user_ms"] = waited }
    try checkStop()
    try macBringToFront(a)
    res["motion"] = try macMoveCursor(point, a)
    try macCheckTargetPoint(point, a)

    let saved = CGEvent(source: nil)?.location
    let src = CGEventSource(stateID: .hidSystemState)
    let (downType, upType, _, cgButton) = mouseTypes(button)

    try post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left))
    Thread.sleep(forTimeInterval: 0.02)
    for n in 1...clicks {
        if let d = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: point, mouseButton: cgButton) {
            d.setIntegerValueField(.mouseEventClickState, value: Int64(n))
            try post(d)
        }
        Thread.sleep(forTimeInterval: 0.012)
        if let u = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: point, mouseButton: cgButton) {
            u.setIntegerValueField(.mouseEventClickState, value: Int64(n))
            try post(u)
        }
        if n < clicks { Thread.sleep(forTimeInterval: 0.06) }
    }

    // take and exclusive both mean "drive it"; only the courtesy modes put the
    // pointer back where the user left it.
    let m = modeOf(a)
    if m != "take" && m != "exclusive", let back = saved {
        Thread.sleep(forTimeInterval: 0.02)
        try post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: back, mouseButton: .left))
        res["cursor_restored"] = true
    }
    res["method"] = "physical"
    res["button"] = button
    res["clicks"] = clicks
    res["point"] = [Int(point.x), Int(point.y)]
    if let el = target, let now = nowState(el) { res["now"] = now }
    return res
}

let macMaxStrokeHops = 1500
// Hops per segment of a stroke (index 0 unused): steps for a straight drag,
// otherwise about 8 pt per hop (1 to 40), scaled down to macMaxStrokeHops.
func macStrokeHops(_ path: [[Int]], steps: Int) -> [Int] {
    var hops = [Int](repeating: 0, count: path.count), wanted = 0
    for s in 1..<path.count {
        let dx = Double(path[s][0] - path[s - 1][0]), dy = Double(path[s][1] - path[s - 1][1])
        hops[s] = path.count == 2 ? steps : max(1, min(40, Int((dx * dx + dy * dy).squareRoot() / 8)))
        wanted += hops[s]
    }
    if wanted > macMaxStrokeHops { for s in 1..<path.count { hops[s] = max(1, hops[s] * macMaxStrokeHops / wanted) } }
    return hops
}

func opDrag(_ a: [String: Any]) throws -> [String: Any] {
    var res: [String: Any] = [:]
    guard let from = pair(a["from"]), let to = pair(a["to"]) else {
        throw AxonError("bad_points", "drag needs from:[x,y] and to:[x,y] in screen coordinates.",
                        "Read the window with with_rects:true to find the points.")
    }
    // Optional points draw one continuous stroke through every point (curves
    // on a canvas); from/to are its first and last points. Same rule and
    // timing as the Windows host (AxonHost.cs OpDrag).
    var path: [[Int]] = [from, to]
    if let raw = a["points"] as? [Any] {
        path = []
        for p in raw {
            guard let q = pair(p) else { throw AxonError("bad_points", "Every point must be [x,y].") }
            path.append(q)
        }
        guard path.count >= 2 && path.count <= 400 else { throw AxonError("bad_points", "A points drag needs 2 to 400 points.") }
        guard path[0] == from, path[path.count - 1] == to else { throw AxonError("bad_points", "from and to must be the first and last points.") }
    }
    let button = (str(a["button"]) ?? "left").lowercased()
    let steps = max(2, min(200, int(a["steps"], 12)))
    let holdMs = max(0, min(2000, int(a["hold_ms"], 60)))
    let (win, pid, _, _) = try resolveWindow(a)
    try guardSameWindow(a, pid)
    try macBringToFront(a)
    // Validate every point before moving or holding a button.
    for p in path { try macCheckTargetPoint(CGPoint(x: p[0], y: p[1]), a) }
    // About 8 pt per hop, at most macMaxStrokeHops hops in total, whatever the point count.
    let hops = macStrokeHops(path, steps: steps)
    // Resolved once; every dragged event is still checked against it.
    let stroke = try macStrokeTarget(a)
    macStrokeTarget = stroke
    defer { macStrokeTarget = nil }
    // The stroke's own check is the stricter one (no popover past the window's
    // edge). Refuse here what it would refuse after the button is down.
    for p in path { try macCheckStrokePoint(CGPoint(x: p[0], y: p[1]), stroke, pressed: false) }
    let waited = try guardDisturb(a)
    if waited > 0 { res["waited_for_user_ms"] = waited }
    try checkStop()
    // A drag is physical and lands wherever the pointer is, so the app has to
    // be in front; a drag into the wrong app is the failure worse than nothing.
    if macFrontmostPid() != pid {
        let m = modeOf(a)
        if m == "take" || m == "exclusive" {
            NSRunningApplication(processIdentifier: pid)?.activate(options: [])
            AXUIElementPerformAction(win, kAXRaiseAction as CFString)
            Thread.sleep(forTimeInterval: 0.15)
        }
        if macFrontmostPid() != pid {
            throw AxonError("window_not_focused", "That window's app is not in front, so the drag would land in whatever is.",
                            "Call focus on it first, or pass mode:\"take\".")
        }
    }
    let saved = CGEvent(source: nil)?.location
    let src = CGEventSource(stateID: .hidSystemState)
    let (downType, upType, dragType, cgButton) = mouseTypes(button)
    let start = CGPoint(x: Double(from[0]), y: Double(from[1]))
    res["approach_motion"] = try macMoveCursor(start, a)
    try post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: .left))
    Thread.sleep(forTimeInterval: 0.03)
    try post(CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: start, mouseButton: cgButton))
    Thread.sleep(forTimeInterval: Double(holdMs) / 1000.0)
    for s in 1..<path.count {
        let p0 = path[s - 1], p1 = path[s], n = hops[s]
        for i in 1...n {
            let p = CGPoint(x: Double(p0[0] + (p1[0] - p0[0]) * i / n),
                            y: Double(p0[1] + (p1[1] - p0[1]) * i / n))
            try post(CGEvent(mouseEventSource: src, mouseType: dragType, mouseCursorPosition: p, mouseButton: cgButton))
            Thread.sleep(forTimeInterval: path.count == 2 ? 0.012 : 0.004)
        }
    }
    Thread.sleep(forTimeInterval: Double(holdMs) / 1000.0)
    let end = CGPoint(x: Double(to[0]), y: Double(to[1]))
    try post(CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: end, mouseButton: cgButton))
    Thread.sleep(forTimeInterval: 0.03)
    let m = modeOf(a)
    if m != "take" && m != "exclusive", let back = saved {
        try post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: back, mouseButton: .left))
        res["cursor_restored"] = true
    }
    res["from"] = from
    res["to"] = to
    res["button"] = button
    res["steps"] = steps
    if path.count > 2 { res["points"] = path.count }
    return res
}

// A successful AX return is not proof that the provider applied a value.
// Use read-back evidence and never repeat an uncertain write via keyboard.
func axValueDisposition(_ before: CFTypeRef?, _ after: CFTypeRef?, _ expected: CFTypeRef) -> String? {
    guard let after = after else { return nil }
    if CFEqual(after, expected) { return "exact" }
    if let before = before, !CFEqual(after, before) { return "changed" }
    return nil
}

func opSetValue(_ a: [String: Any]) throws -> [String: Any] {
    let (el, pid) = try resolveTarget(a)
    try guardSameWindow(a, pid)
    try checkStop()
    let expected: CFTypeRef
    if let text = a["text"] as? String { expected = text as CFString }
    else if let value = a["value"] as? NSNumber { expected = value as CFTypeRef }
    else { throw AxonError("bad_value", "Set value requires text or a numeric value.") }
    let before = axAttr(el, kAXValueAttribute as String)
    try MacFence.dispatched()
    guard AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, expected) == .success else {
        throw AxonError("input_outcome_unknown", "The provider did not confirm the value. Observe before continuing; do not automatically type a fallback.")
    }
    for _ in 0..<12 {
        try checkStop()
        let after = axAttr(el, kAXValueAttribute as String)
        if let disposition = axValueDisposition(before, after, expected), let after = after {
            var res: [String: Any] = ["method": "ax_value", "value": after]
            if disposition == "changed" { res["normalised_by_app"] = true }
            if let now = nowState(el) { res["now"] = now }
            return res
        }
        Thread.sleep(forTimeInterval: 0.05)
    }
    throw AxonError("input_outcome_unknown", "The provider did not confirm the value after dispatch. Observe before continuing; do not automatically type a fallback.")
}

func opType(_ a: [String: Any]) throws -> [String: Any] {
    try macBringToFront(a)
    try macEnsureTyping(a)
    var res: [String: Any] = [:]
    if a["index"] != nil || a["selector"] != nil {
        let (el, pid) = try resolveTarget(a)
        try guardSameWindow(a, pid)
        let setErr = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, true as CFTypeRef)
        // Keystrokes follow the keyboard focus, not the element we named. If
        // focusing it did not take, typing anyway would put the text into
        // whatever the user has in front - the one failure worse than nothing.
        let landed = axBool(el, kAXFocusedAttribute as String) ?? false
        if setErr != .success && !landed {
            throw AxonError("focus_failed",
                "Could not put the keyboard focus on that element, so the text would have gone to whatever window is in front instead.",
                "Use replace:true, which writes through the element's value attribute and needs no focus at all.")
        }
        // AXFocused is focus *within* its own app. An element in a background
        // app can hold it while the keystrokes below - which go to the system
        // event tap - land in whatever app is actually in front. Windows avoids
        // this by posting straight to the control and reading it back; there is
        // no equivalent here, so refuse rather than type into the wrong app.
        let front = macFrontmostPid()
        if front != pid {
            throw AxonError("background_unavailable",
                "That element is in an app that is not in front, and plain typing goes wherever the keyboard focus is, so the text would land in another app.",
                "Use replace:true, which writes through the element's value attribute without focus and leaves the window where it is, or focus the window first.")
        }
    } else {
        let waited = try guardDisturb(a)
        if waited > 0 { res["waited_for_user_ms"] = waited }
    }
    try checkStop()
    let text = str(a["text"]) ?? ""
    let (_, typingPid, _, _) = try resolveWindow(a)
    let src = CGEventSource(stateID: .hidSystemState)
    for ch in text.unicodeScalars {
        if ch == "\r" { continue }
        // Human input never pauses automation, so the human can bring another
        // app forward while this loop runs. Check before every character, so a
        // switch stops typing instead of sending the rest into the wrong app.
        guard macFrontmostPid() == typingPid else {
            throw AxonError("focus_changed", "Another app came to the front while typing, so typing stopped and the rest was not sent.",
                            "Observe, bring the approved window forward, and type only the missing part.")
        }
        for event in macTypingEvents(source: src, scalar: ch) { try post(event) }
    }
    res["typed"] = text.count
    return res
}

let keyCodes: [String: CGKeyCode] = [
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
    "forwarddelete": 117, "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "capslock": 57,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "o": 31, "u": 32,
    "i": 34, "p": 35, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46,
    "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25,
    "-": 27, "minus": 27, "=": 24, "equal": 24, "[": 33, "]": 30, ";": 41, "semicolon": 41,
    "'": 39, "quote": 39, ",": 43, "comma": 43, ".": 47, "period": 47, "/": 44, "slash": 44,
    "\\": 42, "backslash": 42, "`": 50, "grave": 50,
]

// A timed key burst ("w:1200,w+a:800,none:200"), mirroring KeyBurstPolicy:
// the same shape and limits. Esc stops the skill, and modifiers (and Caps
// Lock) are refused because a held modifier would turn every other key into
// a shortcut the sensitive-key check never saw as a chord.
struct MacBurstSegment { let keys: [CGKeyCode]; let ms: Int }
let macBurstRefused: Set<String> = ["esc", "escape", "cmd", "command", "meta", "win", "ctrl", "control", "alt", "option", "shift", "fn", "capslock"]
func macParseKeyBurst(_ spec: String) throws -> [MacBurstSegment] {
    let s = spec.replacingOccurrences(of: " ", with: "").lowercased()
    func bad(_ message: String) -> AxonError { AxonError("bad_keys", message, "Fix the burst and send it again; nothing was pressed.") }
    guard s.range(of: "^[a-z0-9+]+:[0-9]{1,4}(,[a-z0-9+]+:[0-9]{1,4})*$", options: .regularExpression) != nil else {
        throw bad("A timed burst looks like \"w:1200,w+a:800,none:200\": keys, colon, milliseconds, separated by commas. No input was sent.")
    }
    var segments: [MacBurstSegment] = [], total = 0
    for segment in s.split(separator: ",").map(String.init) {
        let pieces = segment.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        guard pieces.count == 2, let ms = Int(pieces[1]) else { throw bad("Burst segment \"\(segment)\" is not keys:milliseconds. No input was sent.") }
        var keys: [CGKeyCode] = []
        if pieces[0] != "none" {
            for part in pieces[0].split(separator: "+", omittingEmptySubsequences: false).map(String.init) {
                if part.isEmpty { throw bad("Empty key in burst segment \"\(segment)\". No input was sent.") }
                if macBurstRefused.contains(part) { throw bad("Esc, Caps Lock and the Cmd, Ctrl, Option, Shift and Fn modifiers cannot be held in a burst on macOS. No input was sent.") }
                guard let code = keyCodes[part] else { throw bad("Unrecognised key \"\(part)\" in burst segment \"\(segment)\". No input was sent.") }
                if !keys.contains(code) { keys.append(code) }
            }
        }
        segments.append(MacBurstSegment(keys: keys, ms: ms)); total += ms
    }
    guard segments.count <= 32, total <= 15000 else {
        throw bad("A burst allows at most 32 segments and 15000 ms in total. No input was sent.")
    }
    return segments
}

// first/then: one key tapped just before the burst's clock starts or right
// after its keys are let go (KeyBurstPolicy BurstTapKey). Esc may be tapped,
// for a game's pause menu: the guardian ignores this runtime's marked events,
// so it never reads as the person's Esc. Chords and modifiers are refused.
func macBurstTapKey(_ key: String?, _ name: String) throws -> CGKeyCode? {
    let k = (key ?? "").trimmingCharacters(in: .whitespaces).lowercased()
    if k.isEmpty { return nil }
    if k.contains("+") || k.contains(",") || k.contains(":") {
        throw AxonError("bad_keys", "\(name) takes one key, such as esc or p. No input was sent.", "Fix the burst and send it again; nothing was pressed.")
    }
    if k == "esc" || k == "escape" { return 53 }
    return try macParseKeyBurst(k + ":1")[0].keys.first
}

// at: the moments of a burst, in ms, to take each frame (FrameRequest.ParseAt):
// 1 to 16, whole, rising, none after the burst ends. It sets the frame count.
let macMaxFrames = 16
func macParseFrameAt(_ value: Any?, totalMs: Int) throws -> [Int]? {
    func bad(_ message: String) -> AxonError { AxonError("bad_arguments", message + " No input was sent.", "Fix the frame options and send the burst again; nothing was pressed.") }
    let spec: String
    if let list = value as? [Any] { spec = list.map { "\($0)" }.joined(separator: ",") } else { spec = str(value) ?? "" }
    if spec.isEmpty { return nil }
    let parts = spec.replacingOccurrences(of: " ", with: "").split(separator: ",", omittingEmptySubsequences: false).map(String.init)
    if parts.count < 1 || parts.count > macMaxFrames { throw bad("at takes 1 to \(macMaxFrames) moments in milliseconds, for example \"500,2000,3500\".") }
    var at: [Int] = [], last = -1
    for part in parts {
        guard !part.isEmpty, part.allSatisfy({ $0.isASCII && $0.isNumber }), let v = Int(part) else { throw bad("at takes whole milliseconds separated by commas.") }
        if v <= last { throw bad("at moments must rise.") }
        if v > totalMs { throw bad("at moment \(v) ms is after the burst ends at \(totalMs) ms.") }
        at.append(v); last = v
    }
    return at
}
// crop/hud: x, y, width, height as fractions of the window (0..1), as the
// runtime converts them from the pixels of the last full image (ParseFractions).
func macParseFractions(_ value: Any?, _ name: String) throws -> [Double]? {
    guard let value = value else { return nil }
    func bad(_ message: String) -> AxonError { AxonError("bad_arguments", message + " No input was sent.", "Fix the frame options and send the burst again; nothing was pressed.") }
    guard let list = value as? [Any], list.count == 4 else { throw bad("\(name) is x,y,width,height.") }
    let f = try list.map { item -> Double in
        guard let v = (item as? NSNumber)?.doubleValue ?? Double("\(item)"), v.isFinite else { throw bad("\(name) is x,y,width,height.") }
        return v
    }
    if f[0] < 0 || f[1] < 0 || f[2] <= 0 || f[3] <= 0 || f[0] + f[2] > 1.0001 || f[1] + f[3] > 1.0001 { throw bad("\(name) reaches outside the window.") }
    return f
}
// A crop in fractions of an image, in its pixels, top-left origin (CropRect).
func macCropRect(width: Int, height: Int, _ f: [Double]) -> CGRect {
    let x = Int(floor(f[0] * Double(width))), y = Int(floor(f[1] * Double(height)))
    let w = max(1, min(width - x, Int(ceil(f[2] * Double(width))))), h = max(1, min(height - y, Int(ceil(f[3] * Double(height)))))
    return CGRect(x: x, y: y, width: w, height: h)
}
// The cropped part of a frame scaled to width (a small crop is enlarged), with
// an optional inset of another part (a HUD) in its bottom-right corner (Cut).
func macCutFrame(_ src: CGImage, crop: [Double]?, hud: [Double]?, width: Int) -> CGImage? {
    guard let main = crop.map({ src.cropping(to: macCropRect(width: src.width, height: src.height, $0)) }) ?? src else { return nil }
    let w = width, h = max(1, Int(Double(main.height) * Double(width) / Double(main.width)))
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    ctx.interpolationQuality = .high
    ctx.draw(main, in: CGRect(x: 0, y: 0, width: w, height: h))
    if let hud = hud, let part = src.cropping(to: macCropRect(width: src.width, height: src.height, hud)) {
        var iw = max(16, w / 3), ih = max(8, Int(Double(part.height) * Double(iw) / Double(part.width)))
        if ih > h / 2 { ih = h / 2; iw = max(16, Int(Double(part.width) * Double(ih) / Double(part.height))) }
        // Core Graphics counts from the bottom: the inset sits 4 px in from the bottom-right.
        let x = w - iw - 4, y = 4
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: x - 2, y: y - 2, width: iw + 4, height: ih + 4))
        ctx.draw(part, in: CGRect(x: x, y: y, width: iw, height: ih))
    }
    return ctx.makeImage()
}

// When frame i is due: a chosen moment (the burst's end itself is taken just
// before the keys are released), or evenly spaced with the last just before release.
func macFrameDue(_ i: Int, count: Int, totalMs: Int, at: [Int]?) -> Int {
    if let at = at { return min(at[i], max(0, totalMs - 40)) }
    return i == count - 1 ? max(0, totalMs - 40) : totalMs * (i + 1) / count
}

// Takes evenly spaced pictures of the window on a second thread while a burst
// holds its keys, so the burst's own timing loop is never delayed by a
// capture. The capture filter is resolved before the burst starts, so this
// thread never touches accessibility. Mirrors BurstRecorder.
// Each picture is requested at its due time without waiting for the one
// before: a capture takes about 100 ms on a large window, more on a busy Mac,
// and waiting made that the real spacing and dropped the last frames.
final class MacBurstRecorder {
    private let filter: SCContentFilter, rect: [Int], count: Int, totalMs: Int, width: Int, at: [Int]?, crop: [Double]?, hud: [Double]?
    private let lock = NSLock(), finished = DispatchSemaphore(value: 0)
    private var frames: [(Int, CGImage, String)] = [], stopping = false
    init(filter: SCContentFilter, rect: [Int], count: Int, totalMs: Int, width: Int, at: [Int]? = nil, crop: [Double]? = nil, hud: [Double]? = nil) {
        self.filter = filter; self.rect = rect; self.at = at; self.crop = crop; self.hud = hud; self.count = at?.count ?? max(1, min(macMaxFrames, count)); self.totalMs = totalMs; self.width = width
    }
    private var isStopping: Bool { lock.lock(); defer { lock.unlock() }; return stopping }
    func start(_ started: UInt64) {
        let thread = Thread { [self] in
            defer { finished.signal() }
            let pending = DispatchGroup()
            for i in 0..<count {
                // Evenly spaced; the last one just before the keys are released.
                let due = macFrameDue(i, count: count, totalMs: totalMs, at: at)
                while !isStopping && Int((DispatchTime.now().uptimeNanoseconds &- started) / 1_000_000) < due { Thread.sleep(forTimeInterval: 0.005) }
                if isStopping { break }
                let at = Int((DispatchTime.now().uptimeNanoseconds &- started) / 1_000_000)
                pending.enter()
                // A crop or inset is cut from a sharper capture, then scaled to the cell width.
                let cutting = crop != nil || hud != nil
                macCaptureFilteredAsync(filter, rect: rect, pixelWidth: cutting ? max(width, 1600) : width) { [self] captured in
                    let image = cutting ? captured.flatMap { macCutFrame($0, crop: crop, hud: hud, width: width) } : captured
                    if let image = image { lock.lock(); frames.append((i, image, "t=\(at) ms")); lock.unlock() }
                    pending.leave()
                }
            }
            _ = pending.wait(timeout: .now() + 1)
        }
        thread.start()
    }
    func stop() -> [(CGImage, String)] {
        lock.lock(); stopping = true; lock.unlock()
        _ = finished.wait(timeout: .now() + 2)
        lock.lock(); defer { lock.unlock() }
        return frames.sorted { $0.0 < $1.0 }.map { ($0.1, $0.2) }
    }
}

// Holds the keys for each segment in turn. Every held key is recorded in the
// input ledger before it is pressed and released on every exit: at the end,
// on Stop, on expiry and when the app loses the foreground.
func macRunKeyBurst(_ a: [String: Any], pid: pid_t, segments: [MacBurstSegment], spec: String, into initial: [String: Any], first: CGKeyCode? = nil, then: CGKeyCode? = nil) throws -> [String: Any] {
    var res = initial
    let src = CGEventSource(stateID: .hidSystemState)
    // A .hidSystemState event starts with that source's modifier flags, and
    // after a chord such as Cmd+N they can still say Cmd: "s" went out as
    // Cmd+S and "x" as Cmd+X. A burst never holds a modifier, so every event
    // says so itself, as opKey does.
    func burstKey(_ key: CGKeyCode, _ down: Bool) -> CGEvent? {
        let event = CGEvent(keyboardEventSource: src, virtualKey: key, keyDown: down)
        event?.flags = []
        return event
    }
    let total = segments.reduce(0) { $0 + $1.ms }
    let frameAt = try macParseFrameAt(a["at"], totalMs: total)
    let frameCount = frameAt?.count ?? max(0, min(macMaxFrames, int(a["frames"], 0)))
    let cropF = try macParseFractions(a["crop_fractions"], "crop"), hudF = try macParseFractions(a["hud_fractions"], "hud")
    if frameCount == 0 && (cropF != nil || hudF != nil) {
        throw AxonError("bad_arguments", "crop and hud apply to burst frames: add frames or at. No input was sent.", nil)
    }
    var recorder: MacBurstRecorder?
    if frameCount > 0 {
        do {
            let target = try macCaptureTarget(a)
            recorder = MacBurstRecorder(filter: target.filter, rect: target.rect, count: frameCount, totalMs: total, width: max(160, min(800, int(a["frame_width"], 480))), at: frameAt, crop: cropF, hud: hudF)
        } catch let error as AxonError { res["sheet_error"] = error.message }
    }
    // Between key events only the cheap Stop and control-state checks run;
    // every key event itself still passes the full fence in post().
    func stillAllowed() throws {
        if MacFence.latchBlocks(MacFence.latch) {
            throw AxonError("control_stopped", "The human stopped this task. Held keys were released. Report and wait for the human.")
        }
        let state = try MacFence.read()
        guard state.state == "active", state.token == str(MacFence.current["__session"]), state.until > MacFenceState.now else {
            throw AxonError("control_stopped", "Control is paused, stopped or expired. Held keys were released; ask the human before continuing.")
        }
    }
    // One tap: down, 60 ms, up. A key that cannot be let go normally is let go
    // from the input ledger; a Stop never leaves it down.
    func tap(_ key: CGKeyCode) throws {
        try stillAllowed()
        do { try post(burstKey(key, true)); Thread.sleep(forTimeInterval: 0.06) }
        catch { _ = try? post(burstKey(key, false)); if !MacInputLedger.recover() { MacFence.emergency("input_cleanup_failed") }; throw error }
        // Esc can close a panel and move focus before its key-up; the key has
        // already landed, so its release does not depend on focus.
        do { try postRelease(burstKey(key, false)) }
        catch { if !MacInputLedger.recover() { MacFence.emergency("input_cleanup_failed") }; throw error }
    }
    // The opening tap comes before the burst's clock starts, so segment and
    // frame timing are unchanged.
    if let first = first {
        try tap(first); Thread.sleep(forTimeInterval: 0.04)
        res["first_sent"] = (str(a["first"]) ?? "").lowercased()
    }
    let started = DispatchTime.now().uptimeNanoseconds
    func elapsed() -> Int { Int((DispatchTime.now().uptimeNanoseconds &- started) / 1_000_000) }
    var down: [CGKeyCode] = [], done = 0, scheduled = 0, misses = 0, focusLost = false, finished = false
    var failure: Error?
    // Keys held on this window are taken over still down; the burst lifts
    // each when a segment leaves it out, and every key at its end.
    let adopted = macHolds.adopt(pid: pid, hwnd: a["hwnd"] ?? a["title"])
    if let held = macHolds.last, held.released == "adopted", !adopted.isEmpty {
        down = adopted.map { CGKeyCode($0) }; res["adopted_keys"] = held.names
    }
    recorder?.start(started)
    do {
        for segment in segments {
            for key in down.filter({ !segment.keys.contains($0) }) {
                down.removeAll { $0 == key }
                try post(burstKey(key, false))
            }
            for key in segment.keys where !down.contains(key) {
                // Tracked before sending, so a failed send is still released below.
                down.append(key)
                try post(burstKey(key, true))
            }
            // Ends are scheduled from the burst's start, so a slow key send at
            // one boundary does not push every later segment back.
            scheduled += segment.ms
            while elapsed() < scheduled {
                try stillAllowed()
                // The front app can read as another for an instant while macOS
                // switches; two misses in a row is a real change.
                if macFrontmostPid() != pid { misses += 1; if misses >= 2 { focusLost = true; break } } else { misses = 0 }
                Thread.sleep(forTimeInterval: Double(max(1, min(15, scheduled - elapsed()))) / 1000)
            }
            if focusLost { break }
            done += 1
        }
        // The closing tap: every held key is let go first, and it goes only
        // to the burst's own app (a pause key sent elsewhere would act there).
        if let then = then, !focusLost {
            for key in down.reversed() { try post(burstKey(key, false)) }
            down.removeAll()
            if macFrontmostPid() == pid { try tap(then); res["then_sent"] = (str(a["then"]) ?? "").lowercased() }
            else { res["then_sent"] = false }
        }
        finished = true
    } catch let error as AxonError where error.code == "focus_changed" {
        // The fence refuses a key event once the app has lost the foreground,
        // before that event is sent. Losing focus between two waits is the same
        // interruption as losing it during one: a partial result, not an
        // unknown outcome.
        focusLost = true; finished = true
    } catch { failure = error }
    // post() goes through the fence, which refuses after a Stop; whatever it
    // cannot release is released from the input ledger, which skips the fence
    // by design: a Stop must never leave a key down.
    var released = true
    for key in down.reversed() {
        do { try post(burstKey(key, false)) } catch { released = false }
    }
    if !released || failure != nil { released = MacInputLedger.recover() }
    let shots = recorder?.stop() ?? []
    if !released { MacFence.emergency("input_cleanup_failed") }
    // A Stop between key events leaves a known partial burst once every key is
    // released: report it with the fields a finished burst carries.
    if released, let stop = failure as? AxonError, stop.code == "control_stopped" {
        throw AxonError(stop.code, stop.message, stop.hint, details: ["sent": spec, "segments": segments.count, "segments_completed": done,
                                                                      "held_ms": elapsed(), "interrupted": "stopped", "keys_released": true])
    }
    if let failure = failure { throw failure }
    if !released { throw AxonError("input_cleanup_failed", "Held keys could not be confirmed released; inspect before continuing.") }
    if finished && !shots.isEmpty {
        do { res["sheet"] = try macComposeImages(shots, quality: 70) }
        catch let error as AxonError { res["sheet_error"] = error.message }
    }
    res["sent"] = spec
    res["segments"] = segments.count
    res["segments_completed"] = done
    res["held_ms"] = elapsed()
    // Keys were sent before focus left, so this is a partial result, not a
    // refusal: the agent observes and decides, it never replays the burst.
    if focusLost { res["interrupted"] = "focus_lost"; res["keys_released"] = true }
    return res
}

// look: a game's camera turned by dx, dy relative mouse units, spread over ms
// in 8 ms steps (LookPolicy: the same limits, steps that add up exactly to
// dx, dy, rounded half to even as .NET does).
let macLookMaxDelta = 10000, macLookMaxMs = 2000, macLookStepMs = 8
func macLookSteps(dx: Int, dy: Int, ms: Int) throws -> [(Int, Int)] {
    if abs(dx) > macLookMaxDelta || abs(dy) > macLookMaxDelta || (dx == 0 && dy == 0) {
        throw AxonError("bad_arguments", "look moves by dx, dy between -\(macLookMaxDelta) and \(macLookMaxDelta), not both 0. No input was sent.", nil)
    }
    if ms < 0 || ms > macLookMaxMs { throw AxonError("bad_arguments", "look spreads its turn over 0 to \(macLookMaxMs) ms. No input was sent.", nil) }
    let count = max(1, ms / macLookStepMs)
    var steps: [(Int, Int)] = [], sentX = 0, sentY = 0
    for i in 1...count {
        let x = Int((Double(dx) * Double(i) / Double(count)).rounded(.toNearestOrEven)), y = Int((Double(dy) * Double(i) / Double(count)).rounded(.toNearestOrEven))
        steps.append((x - sentX, y - sentY)); sentX = x; sentY = y
    }
    return steps
}
// Where the pointer goes with a step: it never leaves the window's frame. At
// an edge it waits on that axis while the delta still turns the camera, or
// a game that hides the pointer could never be turned past that point.
func macLookNext(_ at: CGPoint, _ dx: Int, _ dy: Int, _ frame: CGRect) -> CGPoint {
    let x: CGFloat = max(frame.minX, min(frame.maxX - 1, at.x + CGFloat(dx)))
    let y: CGFloat = max(frame.minY, min(frame.maxY - 1, at.y + CGFloat(dy)))
    return CGPoint(x: x, y: y)
}
// Each step is a mouse move carrying its delta, so a game reads it as camera
// motion. The pointer moves with it and must stay over the approved window:
// the start point passes the full occlusion check, every step lands inside
// the window's frame on this display (macLookNext), and the end point and a
// wait at the edge pass the occlusion check again. The app must keep the keyboard.
func opLook(_ a: [String: Any]) throws -> [String: Any] {
    let steps = try macLookSteps(dx: int(a["dx"], 0), dy: int(a["dy"], 0), ms: int(a["ms"], 0))
    if a["hwnd"] == nil && a["title"] == nil { throw AxonError("invalid_window", "look needs the approved window. No input was sent.", nil) }
    try macBringToFront(a)
    let (win, pid, _, _) = try resolveWindow(a)
    try guardSameWindow(a, pid)
    if macFrontmostPid() != pid {
        throw AxonError("window_not_focused", "That window's app is not in front, so look would turn whatever is.", "Call focus on it first, or pass mode:\"take\" to bring it forward.")
    }
    guard let r = axRect(win) else { throw AxonError("invalid_window", "The approved window has no frame. No input was sent.", nil) }
    var frame = CGRect(x: r[0], y: r[1], width: r[2], height: r[3])
    var at = CGEvent(source: nil)?.location ?? .zero
    // A window can hang off its display; the pointer cannot.
    var display: CGDirectDisplayID = 0, found: UInt32 = 0
    if CGGetDisplaysWithPoint(at, 1, &display, &found) == .success, found > 0 { frame = frame.intersection(CGDisplayBounds(display)) }
    do { try macCheckTargetPoint(at, a) }
    catch let error as AxonError where error.code == "obscured" || error.code == "bad_point" {
        throw AxonError("pointer_outside_window", "The pointer is not over the approved window, so look would move it onto other apps. No input was sent.", "Click into the window first, or move the pointer over it.")
    }
    var res: [String: Any] = [:]
    let waited = try guardDisturb(a)
    if waited > 0 { res["waited_for_user_ms"] = waited }
    try checkStop()
    let src = CGEventSource(stateID: .hidSystemState)
    let started = DispatchTime.now().uptimeNanoseconds
    func elapsed() -> Int { Int((DispatchTime.now().uptimeNanoseconds &- started) / 1_000_000) }
    func covered(_ p: CGPoint) throws -> Bool {
        do { try macCheckTargetPoint(p, a); return false }
        catch let error as AxonError where ["obscured", "bad_point", "point_off_desktop"].contains(error.code) { return true }
    }
    var sentX = 0, sentY = 0, done = 0, misses = 0, waits = 0
    do {
        for (sx, sy) in steps {
            if macFrontmostPid() != pid { misses += 1; if misses >= 2 { res["focus_lost"] = true; break } } else { misses = 0 }
            let next = macLookNext(at, sx, sy, frame)
            if next != CGPoint(x: at.x + CGFloat(sx), y: at.y + CGFloat(sy)) {
                // Another app can cover the edge the pointer waits at.
                if waits % 25 == 0, try covered(next) { res["stopped"] = "pointer_left_window"; break }
                waits += 1; res["pointer_at_edge"] = true
            }
            let event = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: next, mouseButton: .left)
            event?.flags = []
            event?.setIntegerValueField(.mouseEventDeltaX, value: Int64(sx))
            event?.setIntegerValueField(.mouseEventDeltaY, value: Int64(sy))
            try post(event)
            at = next; sentX += sx; sentY += sy; done += 1
            let due = done * macLookStepMs - elapsed()
            if done < steps.count && due > 0 { Thread.sleep(forTimeInterval: Double(due) / 1000) }
        }
    } catch let error as AxonError {
        var details = error.details ?? [:]; details["moved"] = [sentX, sentY]; details["steps_sent"] = done
        throw AxonError(error.code, error.message, error.hint, details: details)
    }
    if done > 0 && res["stopped"] == nil && res["focus_lost"] == nil {
        if try covered(at) { res["stopped"] = "pointer_left_window" }
    }
    res["moved"] = [sentX, sentY]; res["steps"] = steps.count; res["steps_sent"] = done; res["ms"] = elapsed()
    // Keys held with hold stay down through look; say so, as Windows does.
    if let h = macHolds.current, h.released == nil { res["holding"] = macHolds.report(h) }
    return res
}

// MARK: - Keys held between calls (#203)
//
// A hold presses its keys through post() (the fence and the input journal
// see each one) and a background thread lets them go on its deadline, on
// Stop or the human's Esc, when the app loses the keyboard or input turns
// secure, and when the journal no longer has them (another process released
// them). The read loop lets them go on release, before any other acting
// operation, when an operation fails, and on shutdown. Read-only operations
// keep them down. If this worker dies, the controller's release helper and
// the guardian lift them from the journal.
let macHolds = MacHoldRunner(
    monoNow: { MacDeadline.now },
    wallNow: { Int64(Date().timeIntervalSince1970 * 1000) },
    release: { MacInputLedger.releaseKeys($0) },
    // The key-ups went out, but the journal could not be confirmed: stop.
    releaseFailed: { MacFence.emergency("input_cleanup_failed") },
    fence: { MacFence.holdFence(session: $0, full: $1) },
    keysPresent: { keys in
        guard let held = (try? MacInputLedger.read())?["keys"] as? [Int] else { return false }
        return keys.allSatisfy { held.contains($0) }
    },
    secure: { macSecureInputEnabled() },
    frontmost: { macFrontmostPid() },
    reported: { report in var event = report; event["event"] = "hold_released"; emit(event) })

// Presses keys and keeps them down after this call returns.
func opHold(_ a: [String: Any]) throws -> [String: Any] {
    let parsed = try MacHoldPolicy.parseKeys(str(a["keys"]) ?? "")
    let ms = try MacHoldPolicy.duration(requestedMs: int(a["ms"], 0), sessionLeftMs: int(a["__session_left_ms"], -1))
    if a["index"] != nil || a["point"] != nil {
        throw AxonError("bad_keys", "A hold goes to the focused window; drop index and point. No input was sent.", nil)
    }
    if a["hwnd"] == nil && a["title"] == nil { throw AxonError("invalid_window", "hold needs the approved window. No input was sent.", nil) }
    try macBringToFront(a)
    try macEnsureTyping(a)
    let (win, pid, _, _) = try resolveWindow(a)
    try guardSameWindow(a, pid)
    if macFrontmostPid() != pid {
        let m = modeOf(a)
        if m == "take" || m == "exclusive" {
            NSRunningApplication(processIdentifier: pid)?.activate(options: [])
            AXUIElementPerformAction(win, kAXRaiseAction as CFString)
            Thread.sleep(forTimeInterval: 0.15)
        }
        if macFrontmostPid() != pid {
            throw AxonError("window_not_focused", "That window's app is not in front, so the keys would go to whatever is.",
                            "Call focus on it first, or pass mode:\"take\" to bring it forward.")
        }
    }
    var res: [String: Any] = [:]
    let waited = try guardDisturb(a)
    if waited > 0 { res["waited_for_user_ms"] = waited }
    try checkStop()
    // A new hold replaces the old one: keys both share on the same app stay
    // down, the rest are let go. If the old hold ended on its own meanwhile,
    // its keys are already up and every key is pressed again.
    var kept: Set<Int> = []
    let old = macHolds.end("replaced", lift: false)
    // The replaced hold is reported only if the new one fails: then its keys
    // are let go too, and the controller must hear that the old hold ended.
    func oldEnded() { if let old = old { var event = macHolds.report(old); event["released"] = "error"; event["event"] = "hold_released"; emit(event) } }
    if let old = old {
        if old.pid == pid { kept = Set(old.keys).intersection(parsed.keys) }
        let lift = old.keys.filter { !kept.contains($0) }
        if !lift.isEmpty && !MacInputLedger.releaseKeys(lift) {
            oldEnded()
            throw AxonError("input_cleanup_failed", "The previous hold's keys could not be confirmed released; inspect before continuing.")
        }
    }
    // As in a burst, every key event says it carries no modifier, so a held
    // key never turns into a shortcut after an earlier chord.
    let src = CGEventSource(stateID: .hidSystemState)
    var pressed: [Int] = []
    do {
        for key in parsed.keys where !kept.contains(key) {
            pressed.append(key)   // tracked before sending, so a failed send is still released
            let event = CGEvent(keyboardEventSource: src, virtualKey: CGKeyCode(key), keyDown: true)
            event?.flags = []
            try post(event)
        }
    } catch {
        // A Stop or a refused send: nothing stays held (the read loop then
        // also releases everything in the journal).
        _ = MacInputLedger.releaseKeys(pressed + Array(kept))
        oldEnded()
        throw error
    }
    let h = macHolds.begin(keys: parsed.keys, names: parsed.names, pid: pid, hwnd: a["hwnd"] ?? a["title"],
                           session: str(MacFence.current["__session"]) ?? "", ms: ms)
    macHolds.startThread(h)
    res["holding"] = macHolds.report(h)
    return res
}

func opKey(_ a: [String: Any]) throws -> [String: Any] {
    let chord = (str(a["keys"]) ?? "").lowercased()
    if chord.isEmpty { throw AxonError("bad_keys", "Empty key chord.", nil) }
    // A burst is parsed and refused before anything is focused or pressed.
    var burst: [MacBurstSegment]? = nil
    if chord.contains(":") {
        if a["index"] != nil { throw AxonError("bad_keys", "A timed burst goes to the focused window; drop index.", nil) }
        if a["hwnd"] == nil && a["title"] == nil { throw AxonError("bad_keys", "A timed burst needs the target window.", nil) }
        burst = try macParseKeyBurst(chord)
    }
    // first/then belong to a timed burst and are checked before anything is focused or pressed.
    let firstKey = try macBurstTapKey(str(a["first"]), "first"), thenKey = try macBurstTapKey(str(a["then"]), "then")
    if burst == nil && (firstKey != nil || thenKey != nil) {
        throw AxonError("bad_arguments", "first and then need a timed burst such as w:800. No input was sent.", nil)
    }
    try macBringToFront(a)
    try macEnsureTyping(a)
    var res: [String: Any] = [:]

    // Keys go wherever the keyboard focus is. When a window is named, its app
    // has to be in front - or be brought forward, in the modes that allow it.
    if a["hwnd"] != nil || a["title"] != nil {
        let (win, pid, _, _) = try resolveWindow(a)
        try guardSameWindow(a, pid)
        if macFrontmostPid() != pid {
            let m = modeOf(a)
            if m == "take" || m == "exclusive" {
                NSRunningApplication(processIdentifier: pid)?.activate(options: [])
                AXUIElementPerformAction(win, kAXRaiseAction as CFString)
                Thread.sleep(forTimeInterval: 0.15)
            }
            if macFrontmostPid() != pid {
                throw AxonError("window_not_focused", "That window's app is not in front, so the keys would go to whatever is.",
                                "Call focus on it first, or pass mode:\"take\" to bring it forward.")
            }
        }
    }
    let waited = try guardDisturb(a)
    if waited > 0 { res["waited_for_user_ms"] = waited }
    try checkStop()
    if let burst = burst {
        let (_, pid, _, _) = try resolveWindow(a)
        return try macRunKeyBurst(a, pid: pid, segments: burst, spec: chord.replacingOccurrences(of: " ", with: ""), into: res, first: firstKey, then: thenKey)
    }

    var parts = chord.split(separator: "+").map { String($0) }
    guard let last = parts.popLast(), let code = keyCodes[last] else {
        throw AxonError("unknown_key", "Unrecognised key in '\(chord)'.",
                        "Use names like cmd+s, alt+f4, enter, tab, f5.")
    }
    var flags: CGEventFlags = []
    for m in parts {
        switch m {
        case "cmd", "command", "meta", "win": flags.insert(.maskCommand)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "option": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        default: throw AxonError("unknown_key", "Unrecognised modifier '\(m)'.", nil)
        }
    }
    let src = CGEventSource(stateID: .hidSystemState)
    if let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true) {
        down.flags = flags
        try post(down)
    }
    if let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
        up.flags = flags
        try postRelease(up)
    }
    res["sent"] = chord
    return res
}

// Ends a chord whose key-down has already landed. A release is cleanup, not new
// input: Cmd+N or Cmd+W can move focus to another window before the key-up, and
// the focus fence in post() would turn a delivered chord into an unknown
// outcome. Ledger recovery posts the same release with no fence; this does it
// in order and keeps the ledger exact.
func postRelease(_ e: CGEvent?) throws {
    guard let event = markedEvent(e), event.type == .keyUp else { throw AxonError("event_creation_failed", "Cannot construct native input.") }
    guard CGPreflightPostEventAccess() else {
        throw AxonError("mac_permissions_required", "Native input permission was revoked. No further input was sent.")
    }
    try MacInputLedger.withLock {
        if MacInputLedger.arrived(event) { try MacInputLedger.record(event, before: false) }
    }
}

func opScroll(_ a: [String: Any]) throws -> [String: Any] {
    var res: [String: Any] = [:]
    let amount = int(a["amount"], -3)
    let horizontal = bool(a["horizontal"], false)
    let src = CGEventSource(stateID: .hidSystemState)

    // Park the pointer over the target first, since a scroll event goes to
    // whatever is under the cursor.
    if a["index"] != nil || a["selector"] != nil || a["point"] != nil {
        let (el, pid) = try resolveTarget(a)
        try guardSameWindow(a, pid)
        if let r = axRect(el) {
            let waited = try guardDisturb(a)
            if waited > 0 { res["waited_for_user_ms"] = waited }
            let p = CGPoint(x: Double(r[0] + r[2] / 2), y: Double(r[1] + r[3] / 2))
            try post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
        }
    } else {
        let waited = try guardDisturb(a)
        if waited > 0 { res["waited_for_user_ms"] = waited }
    }
    try checkStop()

    // wheelCount tells CGEvent how many wheels to read: with 1, wheel2 is
    // never looked at, so a horizontal scroll silently did nothing. wheel1
    // is still 0 in that case, which is a harmless no-op vertical scroll.
    let ev = CGEvent(scrollWheelEvent2Source: src, units: .line,
                     wheelCount: 2,
                     wheel1: horizontal ? 0 : Int32(amount),
                     wheel2: horizontal ? Int32(amount) : 0,
                     wheel3: 0)
    try post(ev)
    res["method"] = "wheel"
    res["delta"] = amount
    return res
}

func opFocus(_ a: [String: Any]) throws -> [String: Any] {
    var res: [String: Any] = [:]
    let (win, pid, title, handle) = try resolveWindow(a)
    let waited = try guardDisturb(a)
    if waited > 0 { res["waited_for_user_ms"] = waited }
    try checkStop()
    AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, false as CFTypeRef)
    let ok = NSRunningApplication(processIdentifier: pid)?.activate(options: []) ?? false
    AXUIElementPerformAction(win, kAXRaiseAction as CFString)
    res["focused"] = ok
    res["hwnd"] = handle
    res["title"] = title
    return res
}

func opCloseWindow(_ a: [String: Any]) throws -> [String: Any] {
    let (win, pid, title, _) = try resolveWindow(a)
    try guardSameWindow(a, pid)
    try checkStop()
    // Press the window's own close button, so the app can still offer to save.
    // Axon has no way to terminate a process, on either platform.
    if let closeBtn = axAttr(win, kAXCloseButtonAttribute as String),
       CFGetTypeID(closeBtn) == AXUIElementGetTypeID() {
        AXUIElementPerformAction(closeBtn as! AXUIElement, "AXPress" as CFString)
    }
    Thread.sleep(forTimeInterval: 0.25)
    return ["closed": title, "still_open": axAlive(win)]
}

func opWaitFor(_ a: [String: Any]) throws -> [String: Any] {
    let timeout = int(a["timeout_ms"], 5000)
    let selector = a["selector"] as? [String: Any] ?? [:]
    let wantName = str(selector["name"])
    let wantRole = str(selector["role"])
    let wantId = str(selector["automation_id"])
    let deadline = Date().addingTimeInterval(Double(timeout) / 1000.0)
    let started = Date()

    var poll = a
    poll["register"] = false
    while Date() < deadline {
        try checkStop()
        if let snap = try? opSnapshot(poll), let nodes = snap["nodes"] as? [[String: Any]] {
            for n in nodes {
                let name = n["name"] as? String
                let role = n["role"] as? String
                let ident = n["id"] as? String
                if let w = wantName, name != w { continue }
                if let w = wantRole, role != w && role != "AX" + w { continue }
                if let w = wantId, ident != w { continue }
                if wantName == nil && wantRole == nil && wantId == nil { continue }
                return [
                    "found": true,
                    "role": role as Any,
                    "name": name as Any,
                    "rect": n["rect"] as Any,
                    "waited_ms": Int(Date().timeIntervalSince(started) * 1000),
                ]
            }
        }
        Thread.sleep(forTimeInterval: 0.2)
    }
    throw AxonError("wait_timeout", "Element did not appear within \(timeout)ms.",
                    "Take a snapshot to see the current state.")
}

// What a target is, before it is pressed: the server asks this for clicks by
// selector or point, so its consequence gate can read the control's name.
func opDescribe(_ a: [String: Any]) throws -> [String: Any] {
    do {
        let (el, _) = try resolveTarget(a)
        var out: [String: Any] = ["found": true]
        out["role"] = axString(el, kAXRoleAttribute as String) as Any
        out["name"] = (axString(el, kAXTitleAttribute as String) ?? axString(el, kAXDescriptionAttribute as String)) as Any
        out["rect"] = axRect(el) as Any
        return out
    } catch {
        return ["found": false]
    }
}

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

func axWindowID(_ window: AXUIElement?) -> CGWindowID {
    guard let w = window else { return 0 }
    var wid: CGWindowID = 0
    return _AXUIElementGetWindow(w, &wid) == .success ? wid : 0
}

func macWindowTitleMatches(axTitle: String, cgName: String) -> Bool {
    if cgName.isEmpty || axTitle.isEmpty || cgName == axTitle { return true }
    // Browsers (e.g. Google Chrome) append " - <App> - <Profile>" or " — <App>"
    // to the AXWindow title while setting kCGWindowName to only the tab title.
    if axTitle.hasPrefix(cgName + " - ") || axTitle.hasPrefix(cgName + " — ") { return true }
    if cgName.hasPrefix(axTitle + " - ") || cgName.hasPrefix(axTitle + " — ") { return true }
    return false
}

func matchCGWindow(
    list: [[String: Any]],
    pid: pid_t,
    title: String,
    rect: [Int]?,
    directWindowID: CGWindowID = 0
) -> CGWindowID? {
    if directWindowID != 0 {
        if let hit = list.first(where: {
            ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == directWindowID &&
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid &&
            (($0[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0) == 0
        }) {
            return (hit[kCGWindowNumber as String] as? NSNumber)?.uint32Value
        }
    }
    guard let r = rect, r.count == 4 else { return nil }
    let sameBounds = list.filter { w in
        guard (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
              let b = w[kCGWindowBounds as String] as? [String: Any] else { return false }
        let values = ["X", "Y", "Width", "Height"].map { (b[$0] as? NSNumber)?.intValue ?? Int.min }
        return values == r
    }
    let exact = sameBounds.filter { w in
        let name = w[kCGWindowName as String] as? String ?? ""
        return name == title
    }
    if exact.count == 1 {
        return (exact[0][kCGWindowNumber as String] as? NSNumber)?.uint32Value
    }
    let compatible = sameBounds.filter { w in
        let name = w[kCGWindowName as String] as? String ?? ""
        return macWindowTitleMatches(axTitle: title, cgName: name)
    }
    guard compatible.count == 1 else { return nil }
    return (compatible[0][kCGWindowNumber as String] as? NSNumber)?.uint32Value
}

// The CGWindowID that belongs to an AX window, verified by direct AX->CGWindowID
// binding (with owner PID and layer 0 check) or unambiguous bounds+title match.
func windowNumber(window: AXUIElement? = nil, pid: pid_t, title: String, rect: [Int]?, onScreenOnly: Bool = true) -> CGWindowID? {
    let options: CGWindowListOption = onScreenOnly ? [.optionOnScreenOnly, .excludeDesktopElements] : [.excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else { return nil }
    return matchCGWindow(list: list, pid: pid, title: title, rect: rect, directWindowID: axWindowID(window))
}

func opScreenshot(_ a: [String: Any]) throws -> [String: Any] { return try macCapture(a) }

// The clipboard: how text leaves an app that will not expose it any other
// way, and how a long paste goes in without a thousand keystrokes.
func opClipboard(_ a: [String: Any]) throws -> [String: Any] {
    let pb = NSPasteboard.general
    if let text = str(a["text"]) {
        pb.clearContents()
        pb.setString(text, forType: .string)
        return ["set": true, "length": text.count]
    }
    if let s = pb.string(forType: .string) {
        return ["has_text": true, "text": s, "length": s.count]
    }
    return ["has_text": false]
}

// The server marks a run as in flight between its steps, so Escape pressed
// during a sleep still counts as Stop.
func opBusy(_ a: [String: Any]) throws -> [String: Any] {
    let on = bool(a["on"], false)
    Presence.shared.setTask(on)
    return ["task_active": on]
}

// There is no on-screen banner on macOS; the status is accepted and dropped.
func opBanner(_ a: [String: Any]) throws -> [String: Any] {
    return ["status": str(a["text"]) ?? ""]
}

func opPresence(_ a: [String: Any]) throws -> [String: Any] {
    var r = Presence.shared.report()
    r["user_active"] = Presence.shared.active(idleThresholdMs)
    r["user_busy"] = Presence.shared.busy(idleThresholdMs)
    r["idle_threshold_ms"] = idleThresholdMs
    r["mode"] = defaultMode
    // Protocol parity with the Windows host: no BlockInput here.
    r["input_blocked"] = false
    let frontPid = macFrontmostPid()
    let front = frontPid > 0 ? NSRunningApplication(processIdentifier: frontPid) : nil
    r["foreground_hwnd"] = Int(frontPid)
    r["foreground_process"] = front?.localizedName as Any
    r["foreground_title"] = front?.localizedName as Any
    return r
}

// Protocol parity with the Windows host, which uses this to place and label its
// on-screen banner when more than one Claude session is running. macOS has no
// banner, so there is nothing to place - but the op has to exist, or the MCP
// layer would retry a failing call on every action.
func opSession(_ a: [String: Any]) throws -> [String: Any] {
    return ["ok": true, "banner": false]
}

func opPing(_ a: [String: Any]) throws -> [String: Any] {
    return [
        "ok": true,
        "dpi_mode": "native",
        "platform": "darwin",
        "accessibility": trusted(),
        "snapshots": snapshots.count,
    ]
}

// MARK: - Dispatch

let actingOps: Set<String> = ["click", "type", "set_value", "key", "hold", "look", "scroll", "focus", "close_window", "drag"]

func dispatch(_ op: String, _ a: [String: Any]) throws -> [String: Any] {
    try MacFence.begin(op, a)
    if actingOps.contains(op) {
        Presence.shared.beginAct()
        defer { Presence.shared.endAct() }
        try checkStop()
        return try dispatchOp(op, a)
    }
    return try dispatchOp(op, a)
}

func dispatchOp(_ op: String, _ a: [String: Any]) throws -> [String: Any] {
    switch op {
    case "identity": return try macWindowIdentity(a)
    case "caller_gate_open": return try MacCallerGate.open()
    case "caller_gate_redeem": return MacCallerGate.redeem(a)
    case "authorize":
        let args = a["action_args"] as? [String: Any] ?? [:]
        let op = str(a["action_op"]) ?? ""
        let label = try MacFence.preview(args)
        return ["sensitive": MacFence.sensitive(op, args, label: label), "label": label]
    case "launch": return try macLaunch(a)
    case "move":
        guard let point = pair(a["point"]) else { throw AxonError("bad_point", "Move needs an observed point.") }
        return ["motion": try macMoveCursor(CGPoint(x: point[0], y: point[1]), a), "clicked": false]
    case "fit_window": return try macFitWindow(a)
    case "window_state": return try macWindowState(a)
    case "resize_window": return try macResizeWindow(a)
    case "paste": return try macPaste(a)
    case "file_dialog": return try macFileDialog(a)
    case "open": return try macOpen(a)
    case "ping": return try opPing(a)
    case "presence": return try opPresence(a)
    case "session": return try opSession(a)
    case "list_apps": return try opListApps(a)
    case "snapshot": return try opSnapshot(a)
    case "click": return try opClick(a)
    case "drag": return try opDrag(a)
    case "type": return try opType(a)
    case "set_value": return try opSetValue(a)
    case "key": return try opKey(a)
    case "hold": return try opHold(a)
    case "look": return try opLook(a)
    case "scroll": return try macScroll(a)
    case "focus": try macBringToFront(a); return ["focused": true]
    case "close_window": try MacFence.dispatched(); return try opCloseWindow(a)
    case "wait_for": return try opWaitFor(a)
    case "screenshot": return try opScreenshot(a)
    case "luma": return try macLuma(a)
    case "compose_sheet": return try macComposeSheet(a)
    case "clipboard": return try opClipboard(a)
    case "describe": return try opDescribe(a)
    case "busy": return try opBusy(a)
    case "banner": return try opBanner(a)
    // Legacy low-level extension, not exposed by the shared direct tool schema.
    case "paste_files":
        throw AxonError("unsupported_on_macos",
            "'\(op)' is a Windows-only operation; the macOS host has no \(op).",
            "Use the shared file_dialog tool to choose files in an already-open native picker; do not substitute clipboard text for file URLs.")
    default: throw AxonError("unknown_op", "Unknown operation '\(op)'.", nil)
    }
}

func readLoop() {
    // This thread has no autorelease pool of its own. Without one here, every
    // request leaves its temporary objects behind (over 1 MB per snapshot).
    while let line = readLine(strippingNewline: true) { autoreleasepool { handleLine(line) } }
    // stdin closed: the server is gone, and so is any reason to keep pumping
    // the event tap. Without this a warm-up run would never exit.
    macHolds.end("shutdown", lift: true)
    if !MacInputLedger.recover() { MacFence.emergency("input_cleanup_failed") }
    exit(0)
}

func handleLine(_ line: String) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return }
    var reqId: Any = NSNull()
    do {
        guard let data = trimmed.data(using: .utf8),
              let req = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        reqId = req["id"] ?? NSNull()
        let op = str(req["op"]) ?? ""
        let a = req["args"] as? [String: Any] ?? [:]

        if op == "shutdown" {
            macHolds.end("shutdown", lift: true)
            guard MacInputLedger.recover() else { throw AxonError("input_cleanup_failed","Native input cleanup failed; shutdown was not acknowledged.") }
            emit(["id": reqId, "ok": true, "result": ["bye": true]])
            exit(0)
        }
        // release works in any state, also after a Stop: letting held keys
        // go is never refused, so it skips the fence (MacFence.begin).
        if op == "release" {
            MacFence.didDispatch = false
            let started = Date()
            var result: [String: Any] = [:]
            if let ended = macHolds.end("release", lift: true) { result["released"] = macHolds.report(ended) }
            else { result["released"] = false; if let last = macHolds.last { result["last_hold"] = macHolds.report(last) } }
            guard MacInputLedger.recover(keeping: macHolds.liveKeys) else { throw AxonError("input_cleanup_failed","Native input cleanup failed; inspect before continuing.") }
            emit(["id": reqId, "ok": true, "ms": Int(Date().timeIntervalSince(started) * 1000), "result": result])
            return
        }
        // Any other action ends a hold before it runs, so it never acts
        // with the keys still down. A new hold replaces it (opHold).
        // As on Windows, look keeps them down and a timed burst adopts them
        // (macRunKeyBurst), so a car keeps driving while the camera turns.
        let burst = op == "key" && (str(a["keys"]) ?? "").range(of: ":[0-9]", options: .regularExpression) != nil
        if op != "hold" && op != "look" && !burst && MacTier.inputOperations.contains(op) { macHolds.end("next_action", lift: true) }
        let started = Date()
        let result = try dispatch(op, a)
        // Read-only operations keep a live hold's keys down; everything
        // else the journal records is let go.
        guard MacInputLedger.recover(keeping: macHolds.liveKeys) else { throw AxonError("input_cleanup_failed","Native input cleanup failed; inspect before continuing.") }
        emit(["id": reqId, "ok": true,
              "ms": Int(Date().timeIntervalSince(started) * 1000),
              "result": result])
    } catch let e as AxonError {
        // A failed operation ends a hold too: the safe direction.
        macHolds.end("error", lift: true)
        let cleaned = MacInputLedger.recover()
        if !cleaned { MacFence.emergency("input_cleanup_failed") }
        // Details are only attached when the partial outcome is known, so
        // they keep their own code instead of an unknown outcome.
        let known = cleaned && e.details != nil
        var err: [String: Any] = ["code": !cleaned ? "input_cleanup_failed" : MacFence.didDispatch && !known ? "input_outcome_unknown" : e.code, "message": MacFence.outcomeMessage(e.message, sent: MacFence.didDispatch)]
        if let h = e.hint { err["hint"] = h }
        if known, let d = e.details { err["details"] = d }
        emit(["id": reqId, "ok": false, "error": err])
    } catch {
        macHolds.end("error", lift: true)
        let cleaned = MacInputLedger.recover()
        if !cleaned { MacFence.emergency("input_cleanup_failed") }
        emit(["id": reqId, "ok": false,
              "error": ["code": !cleaned ? "input_cleanup_failed" : MacFence.didDispatch ? "input_outcome_unknown" : "host_error", "message": String(describing: error)]])
    }
}

// MARK: - Shared-runtime entry
@main enum MacHostMain {
    static func main() {
        do {
            let args = CommandLine.arguments
            if args.contains("--warmup") { emit(["event": "warm"]); return }
            if args.contains("--setup") { macSetup(); return }
            if args.contains("--contract-test") { try macContractTest(); return }
            // The names a Save panel is compared with, in the language of this run.
            if args.contains("--contract-folder-names") { emit(["names": macFolderChain("/Applications")]); return }
            // Offscreen pictures of the access prompt for review. No window is
            // shown, no permission is requested and no input is sent.
            if let at = args.firstIndex(of: "--glow-preview"), args.count > at + 1 {
                try? MacContract.load(); _ = NSApplication.shared
                let dir = args[at + 1]
                try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                var written: [String] = []
                for (name, size, background) in [("dark-window", CGSize(width: 640, height: 420), NSColor(white: 0.12, alpha: 1)),
                                                 ("light-window", CGSize(width: 640, height: 420), NSColor(white: 0.93, alpha: 1)),
                                                 ("small-window", CGSize(width: 220, height: 160), NSColor(white: 0.12, alpha: 1))] {
                    let path = (dir as NSString).appendingPathComponent("glow-\(name).png")
                    try MacWindowGlow.preview(window: size, to: path, background: background); written.append(path)
                }
                emit(["written": written, "desktop_input_sent": false]); return
            }
            // Lights one on-screen window for a few seconds and reports the
            // process's CPU share at rest. Shows light only; sends no input.
            if let at = args.firstIndex(of: "--glow-trial"), args.count > at + 1, let seconds = Double(args[at + 1]), seconds > 0, seconds <= 60 {
                try? MacContract.load(); _ = NSApplication.shared; NSApp.setActivationPolicy(.accessory)
                let mine = getpid()
                guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
                      let row = list.first(where: { ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0 && ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value != mine
                          && (CGRect(dictionaryRepresentation: ($0[kCGWindowBounds as String] as? [String: Any] ?? [:]) as CFDictionary)?.width ?? 0) >= 200 }),
                      let id = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                      let bounds = CGRect(dictionaryRepresentation: (row[kCGWindowBounds as String] as? [String: Any] ?? [:]) as CFDictionary) else {
                    throw AxonError("no_window", "No on-screen window to light.")
                }
                let glow = MacWindowGlow()
                if let level = args.firstIndex(of: "--level").flatMap({ args.count > $0 + 1 ? MacGlowLevel(rawValue: args[$0 + 1]) : nil }) { glow.level = level }
                glow.show(windowID: id, frame: MacWindowGlow.appKit(bounds), point: nil, pulse: false)
                let tick = Timer(timeInterval: 0.07, repeats: true) { _ in glow.follow() }
                RunLoop.main.add(tick, forMode: .common)
                func cpu() -> Double { var u = rusage(); getrusage(RUSAGE_SELF, &u)
                    return Double(u.ru_utime.tv_sec + u.ru_stime.tv_sec) + Double(u.ru_utime.tv_usec + u.ru_stime.tv_usec) / 1_000_000 }
                // The entrance runs in the render server at the display's rate;
                // only its in-process share is measured here.
                let enterCPU = cpu(), enterWall = Date()
                RunLoop.main.run(until: Date().addingTimeInterval(MacDesign.slow))
                let enterUsed = cpu() - enterCPU, enterSpan = Date().timeIntervalSince(enterWall)
                RunLoop.main.run(until: Date().addingTimeInterval(1.2))   // past the entrance
                glow.resetStats()
                let startCPU = cpu(), startWall = Date()
                RunLoop.main.run(until: Date().addingTimeInterval(seconds))
                let used = cpu() - startCPU, wall = Date().timeIntervalSince(startWall)
                let ticks = max(1, glow.tickCount)
                glow.hide(immediately: true); tick.invalidate()
                emit(["window_size": [bounds.width, bounds.height], "seconds": wall, "cpu_seconds": used,
                      "cpu_percent_of_one_core": wall > 0 ? used / wall * 100 : 0, "reduce_motion": MacDesign.reduceMotion,
                      "rest_frames": glow.tickCount, "rest_frame_interval_ms": glow.intervalSeconds / Double(ticks) * 1000,
                      "rest_frame_work_ms_mean": glow.tickSeconds / Double(ticks) * 1000, "rest_frame_work_ms_worst": glow.tickWorst * 1000,
                      "entrance_cpu_percent_of_one_core": enterSpan > 0 ? enterUsed / enterSpan * 100 : 0,
                      "level": glow.level.rawValue, "desktop_input_sent": false]); return
            }
            if let at = args.firstIndex(of: "--visual-preview"), args.count > at + 1 {
                try? MacContract.load(); _ = NSApplication.shared
                let dir = args[at + 1]
                var written = try MacBarBench.write(to: dir) + (try MacAccessPrompt.preview(to: dir))
                for (name, size, background, full) in [("dark-window", CGSize(width: 640, height: 420), NSColor(white: 0.12, alpha: 1), false),
                                                       ("light-window", CGSize(width: 640, height: 420), NSColor(white: 0.93, alpha: 1), false),
                                                       ("dark-full-screen", CGSize(width: 720, height: 450), NSColor(white: 0.12, alpha: 1), true),
                                                       ("light-full-screen", CGSize(width: 720, height: 450), NSColor(white: 0.93, alpha: 1), true)] {
                    for level in MacGlowLevel.allCases {
                        let path = (dir as NSString).appendingPathComponent("glow-\(name)-\(level.rawValue).png")
                        try MacWindowGlow.preview(window: size, to: path, background: background, level: level, fullScreen: full); written.append(path)
                    }
                }
                // The entrance: the narrow band it widens from, and full width.
                for (name, spread) in [("entrance-start", CGFloat(0.35)), ("entrance-end", CGFloat(1))] {
                    let path = (dir as NSString).appendingPathComponent("glow-\(name).png")
                    try MacWindowGlow.preview(window: CGSize(width: 640, height: 420), to: path, background: NSColor(white: 0.12, alpha: 1), spread: spread); written.append(path)
                }
                emit(["written": written, "desktop_input_sent": false]); return
            }
            if let at = args.firstIndex(of: "--prompt-preview"), args.count > at + 1 {
                try? MacContract.load(); _ = NSApplication.shared
                // Light, dark and Increase Contrast pictures without changing the Mac's settings.
                let env = ProcessInfo.processInfo.environment
                if env["AGCU_PREVIEW_CONTRAST"] == "1" { MacDesign.previewContrast = true }
                if let look = env["AGCU_PREVIEW_APPEARANCE"] { NSApp.appearance = NSAppearance(named: look == "light" ? .aqua : .darkAqua) }
                emit(["written": try MacAccessPrompt.preview(to: args[at + 1]), "desktop_input_sent": false]); return
            }
            if args.contains("--contract-lock-holder") {
                try MacFence.initialize(requireDirectParent: false)
                try MacInputLedger.withLock { emit(["lock_held": true]); _ = readLine() }
                return
            }
            if args.contains("--contract-cooperative-worker") {
                try MacFence.initialize(requireDirectParent: false)
                try macRegisterWorker(); MacWorkerLifetime.start(); MacWorkerLifetime.markActive()
                emit(["cooperative_ready": true]); RunLoop.current.run(); return
            }
            try MacFence.initialize(requireDirectParent: !args.contains("--mac-watchdog"))
            if args.contains("--release-inputs") { exit(MacInputLedger.recover() ? 0 : 1) }
            if let at = args.firstIndex(of: "--mac-watchdog"), args.count > at+2,
               let pid = pid_t(args[at+1]), pid == getppid(), try macProcessStart(pid) == args[at+2] {
                MacPanicMonitor().run(guardian: pid, birth: args[at+2])
            }
            if args.contains("--guardian") { try MacGuardian().run() }
            try macRegisterWorker()
            MacWorkerLifetime.start()
            defaultMode = "take"
            emit(["event": "ready", "pid": Int(getpid()), "platform": "darwin", "dpi_mode": "native",
                  "control_contract": 1, "native_fence": true, "held_input_cleanup": true, "hud_avoidance": true,
                  "accessibility": AXIsProcessTrusted()])
            Thread.detachNewThread { readLoop() }
            RunLoop.current.run()
        } catch {
            emit(["ev": "error", "message": String(describing: error)])
            exit(1)
        }
    }
}
