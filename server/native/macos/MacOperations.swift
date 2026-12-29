import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import ScreenCaptureKit
import Vision

struct MacWindowDisposition: Equatable {
    let minimized: Bool
    let hidden: Bool
    let fullscreen: Bool
    let otherDesktop: Bool
    let windowID: CGWindowID?
    let errorCode: String?
    let errorMessage: String?
}

func classifyMacWindowState(
    hasScreenCapturePermission: Bool,
    minimized: Bool,
    hidden: Bool,
    fullscreen: Bool,
    onCurrentSpace: Bool,
    onAnySpace: Bool,
    windowID: CGWindowID? = nil
) -> MacWindowDisposition {
    let isOtherDesktop = !minimized && !hidden && !fullscreen && !onCurrentSpace && onAnySpace
    if !hasScreenCapturePermission {
        return MacWindowDisposition(
            minimized: minimized, hidden: hidden, fullscreen: fullscreen, otherDesktop: isOtherDesktop, windowID: windowID,
            errorCode: "mac_permissions_required",
            errorMessage: "Screen Recording permission needs human setup in System Settings > Privacy & Security, for the app that started Computer Use (for example Antigravity or Terminal)."
        )
    }
    if minimized {
        return MacWindowDisposition(
            minimized: true, hidden: hidden, fullscreen: fullscreen, otherDesktop: false, windowID: windowID,
            errorCode: "window_minimized",
            errorMessage: "The approved window is minimized. Focus it once to restore it on the current Space, then observe again."
        )
    }
    if hidden {
        return MacWindowDisposition(
            minimized: false, hidden: true, fullscreen: fullscreen, otherDesktop: false, windowID: windowID,
            errorCode: "window_hidden",
            errorMessage: "The approved application is hidden. Focus it once to unhide it on the current Space, then observe again."
        )
    }
    if fullscreen {
        return MacWindowDisposition(
            minimized: false, hidden: false, fullscreen: true, otherDesktop: !onCurrentSpace, windowID: windowID,
            errorCode: "window_fullscreen",
            errorMessage: "The approved window is in macOS full-screen mode (a separate full-screen Space). Exit full-screen mode yourself to return the window to the normal Space, then observe again; no Space was switched."
        )
    }
    if isOtherDesktop {
        return MacWindowDisposition(
            minimized: false, hidden: false, fullscreen: false, otherDesktop: true, windowID: windowID,
            errorCode: "other_desktop",
            errorMessage: "The approved window is on another macOS Mission Control Space. Move it to the current Space yourself, then observe again; no Space was switched."
        )
    }
    if !onCurrentSpace {
        return MacWindowDisposition(
            minimized: false, hidden: false, fullscreen: false, otherDesktop: false, windowID: windowID,
            errorCode: "window_capture_unavailable",
            errorMessage: "The approved window is not unambiguously available on the current Space. No desktop fallback was captured."
        )
    }
    return MacWindowDisposition(
        minimized: false, hidden: false, fullscreen: false, otherDesktop: false, windowID: windowID,
        errorCode: nil,
        errorMessage: nil
    )
}

func macInspectWindowState(
    window: AXUIElement,
    pid: pid_t,
    title: String,
    rect: [Int]?,
    app: NSRunningApplication? = nil,
    hasScreenCapturePermission: Bool = CGPreflightScreenCaptureAccess()
) -> MacWindowDisposition {
    let runningApp = app ?? NSRunningApplication(processIdentifier: pid)
    let minimized = axBool(window, kAXMinimizedAttribute as String) ?? false
    let hidden = runningApp?.isHidden ?? (axBool(AXUIElementCreateApplication(pid), kAXHiddenAttribute as String) ?? false)
    let fullscreen = (axBool(window, "AXFullScreen") ?? false) || (axString(window, kAXSubroleAttribute as String) == "AXFullScreenWindow")
    let onScreenID = windowNumber(window: window, pid: pid, title: title, rect: rect, onScreenOnly: true)
    let anySpaceID = onScreenID ?? windowNumber(window: window, pid: pid, title: title, rect: rect, onScreenOnly: false)
    let axDirectID = axWindowID(window)
    let onAny = anySpaceID != nil || (axDirectID != 0 && rect != nil)
    return classifyMacWindowState(
        hasScreenCapturePermission: hasScreenCapturePermission,
        minimized: minimized,
        hidden: hidden,
        fullscreen: fullscreen,
        onCurrentSpace: onScreenID != nil,
        onAnySpace: onAny,
        windowID: onScreenID ?? anySpaceID ?? (axDirectID != 0 ? axDirectID : nil)
    )
}

func macWindowIdentity(_ args: [String: Any]) throws -> [String: Any] {
    let (window, pid, title, handle) = try resolveWindow(args)
    var result = try macIdentity(pid)
    guard let rect = axRect(window) else { throw AxonError("window_rect_failed", "Window geometry is unavailable.") }
    let state = macInspectWindowState(window: window, pid: pid, title: title, rect: rect)
    result.merge([
        "hwnd": handle,
        "title": title,
        "rect": rect,
        "root": handle,
        "owner": 0,
        "class": axString(window, kAXRoleAttribute as String) ?? "AXWindow",
        "visible": !state.minimized && !state.hidden && !state.otherDesktop,
        "overlay": false,
        "minimized": state.minimized,
        "hidden": state.hidden,
        "fullscreen": state.fullscreen,
        "other_desktop": state.otherDesktop,
    ]) { _, new in new }
    return result
}

func macDisplayRects() -> [CGRect] {
    var displays = [CGDirectDisplayID](repeating: 0, count: 32); var count: UInt32 = 0
    guard CGGetActiveDisplayList(32, &displays, &count) == .success else { return [] }
    return displays.prefix(Int(count)).map { CGDisplayBounds($0) }
}

// The part of a display that windows may use: its bounds minus the menu bar and
// the Dock, in the same top-left coordinates as Accessibility (#138). Falls back
// to the full bounds if no NSScreen matches.
func macWorkRect(_ display: CGRect) -> CGRect {
    let primaryHeight = NSScreen.screens.first?.frame.height ?? display.height
    for screen in NSScreen.screens {
        guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber,
              CGDisplayBounds(CGDirectDisplayID(id.uint32Value)) == display else { continue }
        let v = screen.visibleFrame
        let work = CGRect(x: v.minX, y: primaryHeight - v.maxY, width: v.width, height: v.height)
        return work.width > 0 && work.height > 0 ? work : display
    }
    return display
}
// The events that type one character. Flags are set explicitly: an event
// created from the HID system state otherwise inherits whatever modifiers that
// state last saw (for example Command from an earlier cmd+down chord), and the
// app then runs shortcuts instead of receiving text.
func macTypingEvents(source: CGEventSource?, scalar: Unicode.Scalar) -> [CGEvent] {
    if scalar == "\n" || scalar == "\t" {
        let code: CGKeyCode = scalar == "\n" ? 36 : 48
        return [true, false].compactMap { down in
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down); event?.flags = []; return event
        }
    }
    var utf16 = Array(String(scalar).utf16)
    return [true, false].compactMap { down in
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { return nil }
        event.flags = []
        event.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
        return event
    }
}
// The app that receives keystrokes right now, or 0 when that is unknown.
// Every input gate uses this, never NSWorkspace.frontmostApplication: that
// value is cached and refreshed only by workspace notifications, which this
// helper does not reliably receive. On an Intel Mac with macOS 26.6 it read
// "TextEdit" for seconds while Claude was in front, so typing meant for
// TextEdit went into Claude. Accessibility answers live; Electron apps such as
// Claude can return no focused application (kAXErrorNoValue), and then the
// window server's front process decides. The owner of the front-most window
// does not: Terminal stays in front after its last window closes and also has
// no focused application, so text for TextEdit, whose window was then the
// front-most, went to Terminal and was reported as typed. 0 makes callers refuse.
private let macSystemWide: AXUIElement = {
    let element = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(element, 0.25)   // a hung app must not stall input checks
    return element
}()
func macFrontmostPid() -> pid_t {
    var value: CFTypeRef?
    if AXUIElementCopyAttributeValue(macSystemWide, kAXFocusedApplicationAttribute as CFString, &value) == .success,
       let value, CFGetTypeID(value) == AXUIElementGetTypeID() {
        var pid: pid_t = 0
        if AXUIElementGetPid(value as! AXUIElement, &pid) == .success, pid > 0 { return pid }
    }
    return macFrontProcessPid() ?? 0
}
// The process the window server sends keys to, asked live. Looked up by name:
// a macOS without it gets a refusal, not a guess or a helper that cannot start.
private let macFrontProcessCalls: (front: @convention(c) (UnsafeMutableRawPointer) -> Int16, pid: @convention(c) (UnsafeRawPointer, UnsafeMutablePointer<pid_t>) -> Int32)? = {
    let everywhere = UnsafeMutableRawPointer(bitPattern: -2)   // RTLD_DEFAULT
    guard let front = dlsym(everywhere, "GetFrontProcess"), let pid = dlsym(everywhere, "GetProcessPID") else { return nil }
    return (unsafeBitCast(front, to: (@convention(c) (UnsafeMutableRawPointer) -> Int16).self),
            unsafeBitCast(pid, to: (@convention(c) (UnsafeRawPointer, UnsafeMutablePointer<pid_t>) -> Int32).self))
}()
func macFrontProcessPid() -> pid_t? {
    guard let calls = macFrontProcessCalls else { return nil }
    var serial: (UInt32, UInt32) = (0, 0), pid: pid_t = 0   // ProcessSerialNumber
    guard calls.front(&serial) == 0, calls.pid(&serial, &pid) == 0, pid > 0 else { return nil }
    return pid
}
// The owner of the front-most ordinary window, skipping this project's own
// bar, glow and cursor windows, which share the helper's bundle.
func macWindowServerFrontPid() -> pid_t? {
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    let own = Bundle.main.bundlePath + "/"
    for window in windows {
        guard (window[kCGWindowLayer as String] as? Int) == 0,
              (window[kCGWindowAlpha as String] as? Double ?? 1) > 0,
              let bounds = window[kCGWindowBounds as String] as? [String: Any],
              (bounds["Width"] as? Double ?? 0) >= 1, (bounds["Height"] as? Double ?? 0) >= 1,
              let owner = window[kCGWindowOwnerPID as String] as? Int, owner > 0 else { continue }
        if let path = macExecutablePath(pid_t(owner)), path.hasPrefix(own) { continue }
        return pid_t(owner)
    }
    return nil
}
func macExecutablePath(_ pid: pid_t) -> String? {
    guard pid > 0 else { return nil }
    var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
    return String(cString: buffer)
}
// A full-screen system layer that passes clicks through (#161: on macOS 27.2
// MenuBarAgent keeps an opaque layer-26 window over every display, so every
// physical click read as covered). Only that macOS program, only from /System,
// only above normal windows and only when it spans a whole display: a real
// menu or dropdown it shows is smaller and still counts as covering.
func macIsPassThroughOverlay(ownerName: String, ownerPath: String?, layer: Int32, bounds: CGRect, displays: [CGRect]) -> Bool {
    guard ownerName == "MenuBarAgent", let ownerPath, ownerPath.hasPrefix("/System/"), layer > 0 else { return false }
    return displays.contains { !$0.isEmpty && bounds.contains($0) }
}
// Notification Center keeps a full-display window above normal windows while a
// notification or widget is up (seen on an Intel Mac, macOS 26.7.3, 17 Dec:
// layer 21, 1792x1120, alpha 1, for minutes after a restart), so every
// physical click read as covered. Only that macOS program, only from /System,
// only above normal windows and only when it spans a whole display. Unlike
// MenuBarAgent it can hold a real banner anywhere inside that window, so it is
// looked through only where the system-wide hit test lands in the target
// window (macLookThroughNotifications); a banner under the point still covers.
let macNotificationCenterPath = "/System/Library/CoreServices/NotificationCenter.app/Contents/MacOS/NotificationCenter"
func macIsNotificationLayer(ownerPath: String?, layer: Int32, bounds: CGRect, displays: [CGRect]) -> Bool {
    guard ownerPath == macNotificationCenterPath, layer > 0 else { return false }
    return displays.contains { !$0.isEmpty && bounds.contains($0) }
}
// Marks Notification Center's full-display layers at the point as looked
// through, only when the element the system would hit there is the target's.
func macLookThroughNotifications(_ rows: [MacStackRow], point: CGPoint, hitIsTarget: () -> Bool) -> [MacStackRow] {
    guard rows.contains(where: { $0.notificationLayer && $0.bounds.contains(point) }), hitIsTarget() else { return rows }
    return rows.map { row in var row = row; if row.notificationLayer && row.bounds.contains(point) { row.lookThrough = true }; return row }
}
// The element the window server would deliver a click at the point to,
// asked system-wide, belongs to the target app and sits in the target window.
func macSystemHitInTarget(_ point: CGPoint, window: AXUIElement, pid: pid_t) -> Bool {
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system, 0.25)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success, let element = hit else { return false }
    var owner: pid_t = 0
    guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { return false }
    return macElementInWindow(element, window)
}
// The Dock and the Window Server are looked through by the occlusion check.
// The Dock is known only by its macOS executable: its window owner name is
// localized (#200: "程序坞" on Simplified Chinese macOS), and another app
// could take the name. The Window Server is known by its executable or, as
// before, by its owner name.
let macDockPath = "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"
func macIsLookThroughSystem(ownerName: String, ownerPath: String?) -> Bool {
    if ownerPath == macDockPath { return true }
    if let ownerPath, ownerPath.hasPrefix("/System/"), ownerPath.hasSuffix("/WindowServer") { return true }
    return ownerName == "Window Server"
}
func macIsOwnChrome(ownerPath: String?, selfPath: String?) -> Bool {
    guard let ownerPath, let selfPath, selfPath.hasSuffix("/Contents/MacOS/AxonHost") else { return false }
    return ownerPath == selfPath
}
func macCheckPoint(_ point: CGPoint) throws {
    guard point.x.isFinite, point.y.isFinite, macDisplayRects().contains(where: { $0.contains(point) }) else {
        throw AxonError("point_off_desktop", "Point is outside the active displays. No input was sent.")
    }
}
// Whether the element under a screen point belongs to the target window:
// hit-tested through the target app, owned by it, and inside the window by
// accessibility (directly or through a popover attached to it).
func macPointInTargetUI(_ point: CGPoint, window: AXUIElement, pid: pid_t) -> Bool {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.25)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success, let element = hit else { return false }
    var owner: pid_t = 0
    guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { return false }
    return macElementInWindow(element, window)
}
// Every on-screen window, front to back, with this runtime's own chrome marked.
func macStackRows(_ windows: [[String: Any]]) -> [MacStackRow] {
    let guardianRecord = (try? String(contentsOfFile: MacFence.file + ".guardian", encoding: .utf8).split(separator:"|")) ?? []
    let guardian = guardianRecord.count == 2 ? Int32(guardianRecord[0]) : nil
    let guardianAlive = guardian != nil && (try? macProcessStart(guardian!)) == String(guardianRecord.last ?? "")
    let ownExecutable = macExecutablePath(getpid())
    var chrome: [Int32: Bool] = [:], systemLayers: [Int32: Bool] = [:], paths: [Int32: String?] = [:]
    let displays = macDisplayRects()
    return windows.map { candidate in
        let owner = (candidate[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? -1
        // The bar, glow and access card are drawn by this same AxonHost
        // executable. They are this runtime's own chrome, never the human's
        // window, even when the guardian record cannot be verified.
        var own = guardianAlive && owner == guardian
        if !own {
            if let cached = chrome[owner] { own = cached }
            else { own = macIsOwnChrome(ownerPath: macExecutablePath(owner), selfPath: ownExecutable); chrome[owner] = own }
        }
        let bounds = (candidate[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? .zero
        let ownerName = candidate[kCGWindowOwnerName as String] as? String ?? "", layer = (candidate[kCGWindowLayer as String] as? NSNumber)?.int32Value ?? 0
        let passThrough = !own && ownerName == "MenuBarAgent" && macIsPassThroughOverlay(ownerName: ownerName, ownerPath: macExecutablePath(owner), layer: layer, bounds: bounds, displays: displays)
        let ownerPath: String?
        if let cached = paths[owner] { ownerPath = cached } else { ownerPath = macExecutablePath(owner); paths[owner] = ownerPath }
        let notificationLayer = !own && macIsNotificationLayer(ownerPath: ownerPath, layer: layer, bounds: bounds, displays: displays)
        let lookThrough: Bool
        if let cached = systemLayers[owner] { lookThrough = cached }
        else { lookThrough = !own && macIsLookThroughSystem(ownerName: ownerName, ownerPath: macExecutablePath(owner)); systemLayers[owner] = lookThrough }
        return MacStackRow(number: (candidate[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0, owner: owner,
                           ownerName: ownerName, layer: layer,
                           alpha: (candidate[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0, bounds: bounds, own: own, passThrough: passThrough, lookThrough: lookThrough, notificationLayer: notificationLayer)
    }
}
// A stroke's target, resolved once before its first event: the window number
// and the app. Each later event is checked through the window server only,
// without an accessibility round trip to the app (which slowed strokes to
// about 240 ms per event in a busy Preview document).
struct MacStrokeTarget { let window: CGWindowID; let pid: pid_t; let element: AXUIElement }
var macStrokeTarget: MacStrokeTarget?
func macStrokeTarget(_ args: [String: Any]) throws -> MacStrokeTarget {
    let (window, pid, title, _) = try resolveWindow(args)
    guard let rect = axRect(window), let number = windowNumber(window: window, pid: pid, title: title, rect: rect) else {
        throw AxonError("obscured", "The target window cannot be verified. No input was sent.")
    }
    return MacStrokeTarget(window: number, pid: pid, element: window)
}
// The per-event check during a stroke: the target window is still on screen,
// still contains the point, and the frontmost window at the point is the
// target (or the same app's own window above layer 0). Notification Center's
// full-display layer is judged as it was before the button went down; refusing
// it only here would leave a stray click at the start of the drag.
func macStrokeVerdict(_ rows: [MacStackRow], point: CGPoint, window: CGWindowID, pid: pid_t, hitIsTarget: () -> Bool) -> MacTopWindow {
    macTopWindowVerdict(macLookThroughNotifications(rows, point: point, hitIsTarget: hitIsTarget), point: point, expected: window, pid: pid)
}
func macStrokeRefusal(_ code: String, pressed: Bool) -> AxonError {
    if code == "obscured" { return AxonError(code, "Another window covers this point. No \(pressed ? "more " : "")input was sent.") }
    return AxonError("bad_point", pressed ? "The target window moved or closed during the stroke." : "A drag must stay inside the approved window. No input was sent.")
}
func macCheckStrokePoint(_ point: CGPoint, _ target: MacStrokeTarget, pressed: Bool = true) throws {
    try macCheckPoint(point)
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        throw AxonError("obscured", "The target point cannot be verified.")
    }
    let rows = macStackRows(windows)
    guard let own = rows.first(where: { $0.number == target.window }), own.owner == target.pid, own.bounds.contains(point) else {
        throw macStrokeRefusal("bad_point", pressed: pressed)
    }
    guard macStrokeVerdict(rows, point: point, window: target.window, pid: target.pid, hitIsTarget: { macSystemHitInTarget(point, window: target.element, pid: target.pid) }) == .target else {
        throw macStrokeRefusal("obscured", pressed: pressed)
    }
}
// A popover or menu can reach past its window's edge. A point out there still
// belongs to the approved window only when the frontmost window at the point is
// the same app's and accessibility puts the element under it inside the
// approved window. Anything else in front, or any doubt, is outside.
func macAttachedUIAt(_ rows: [MacStackRow], point: CGPoint, pid: Int32, inTarget: () -> Bool) -> Bool {
    guard let front = rows.first(where: { !$0.own && !$0.passThrough && !$0.lookThrough && $0.alpha > 0 && $0.bounds.contains(point) }) else { return false }
    return front.owner == pid && inTarget()
}
func macCheckTargetPoint(_ point: CGPoint, _ args: [String: Any]) throws {
    try macCheckPoint(point)
    let (window, pid, title, _) = try resolveWindow(args)
    guard let rect = axRect(window) else { throw AxonError("bad_point", "Point is outside the approved window.") }
    let inside = CGRect(x: rect[0], y: rect[1], width: rect[2], height: rect[3]).contains(point)
    guard let expected = windowNumber(window: window, pid: pid, title: title, rect: rect),
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { throw AxonError("obscured", "The target point cannot be verified.") }
    let rows = macLookThroughNotifications(macStackRows(windows), point: point) { macSystemHitInTarget(point, window: window, pid: pid) }
    if !inside {
        guard macAttachedUIAt(rows, point: point, pid: pid, inTarget: { macPointInTargetUI(point, window: window, pid: pid) }) else {
            throw AxonError("bad_point", "Point is outside the approved window.")
        }
        return
    }
    switch macTopWindowVerdict(rows, point: point, expected: expected, pid: pid) {
    case .target: return
    case .covered:
        // A popover the target window opened (Preview's colour palette) is a
        // separate window of the same app at layer 0. It is the target's own
        // UI when the frontmost window at the point is the same app's and
        // accessibility puts the element under the point inside the target
        // window. Any other window, or any doubt, stays covered.
        if let front = rows.first(where: { !$0.own && !$0.passThrough && !$0.lookThrough && $0.alpha > 0 && $0.bounds.contains(point) }),
           front.owner == pid, front.layer == 0, macPointInTargetUI(point, window: window, pid: pid) { return }
        throw AxonError("obscured", "Another window covers this point. No click was sent.")
    case .none: throw AxonError("obscured", "The target point has no verifiable owning window.")
    }
}

// One on-screen window, front to back, as the occlusion check sees it.
struct MacStackRow { let number: CGWindowID; let owner: Int32; let ownerName: String; let layer: Int32; let alpha: Double; let bounds: CGRect; let own: Bool; var passThrough: Bool = false; var lookThrough: Bool = false; var notificationLayer: Bool = false }
enum MacTopWindow { case target, covered, none }
// The frontmost window at the point decides. This runtime's own chrome, the
// Dock and the Window Server are looked through. The approved window wins
// wherever it is, including an alert, sheet or panel the app shows above
// layer 0; another window of the same app above layer 0 (a menu, popup or
// popover) is looked through.
func macTopWindowVerdict(_ rows: [MacStackRow], point: CGPoint, expected: CGWindowID, pid: Int32) -> MacTopWindow {
    for row in rows {
        if row.own || row.passThrough || row.lookThrough { continue }
        guard row.alpha > 0, row.bounds.contains(point) else { continue }
        if row.number == expected { return .target }
        if row.owner == pid && row.layer > 0 { continue }
        return .covered
    }
    return .none
}

// Whether another normal window, of any app, overlaps the window from above.
func macIsBehindAnotherWindow(_ rows: [MacStackRow], window: CGWindowID) -> Bool {
    guard let own = rows.first(where: { $0.number == window }) else { return false }
    for row in rows {
        if row.number == window { return false }
        if !row.own && !row.passThrough && !row.lookThrough && row.alpha > 0 && row.layer == 0 && row.bounds.intersects(own.bounds) { return true }
    }
    return false
}

func macBringToFront(_ args: [String: Any]) throws {
    let (window, pid, title, _) = try resolveWindow(args)
    let state = macInspectWindowState(window: window, pid: pid, title: title, rect: axRect(window))
    if state.fullscreen {
        throw AxonError("window_fullscreen", state.errorMessage ?? "The approved window is in macOS full-screen mode. Exit full-screen mode yourself; no Space was switched.")
    }
    if state.otherDesktop {
        throw AxonError("other_desktop", state.errorMessage ?? "Bring the approved window onto the current Space yourself. No Space was switched.")
    }
    let app = NSRunningApplication(processIdentifier: pid)
    let needsRestore = state.minimized || state.hidden
    let needsFront = macFrontmostPid() != pid || axBool(window, kAXMainAttribute as String) != true
    if needsRestore || needsFront {
        try MacFence.approached()
        if state.hidden { _ = app?.unhide() }
        if state.minimized { _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
        guard app?.activate(options: []) == true else {
            throw AxonError("input_outcome_unknown", "Window activation was not confirmed. Observe before continuing.")
        }
        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        // An unhidden or restored window is drawn a moment after the app says it
        // is back; judging it before that blamed another Space.
        let deadline = Date().addingTimeInterval(needsRestore ? 1.5 : 0.35)
        while Date() < deadline {
            if macFrontmostPid() == pid,
               axBool(window, kAXMinimizedAttribute as String) != true,
               app?.isHidden != true,
               !needsRestore || windowNumber(window: window, pid: pid, title: title, rect: axRect(window), onScreenOnly: true) != nil {
                break
            }
            Thread.sleep(forTimeInterval: 0.03)
        }
        // The app is reported in front some 50 ms before its window is on top; a
        // click checked in between was refused as covered by the window before it,
        // also one of the same app. This only waits: the point check still decides.
        let raised = Date().addingTimeInterval(0.6)
        while Date() < raised, let number = windowNumber(window: window, pid: pid, title: title, rect: axRect(window), onScreenOnly: true),
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
              macIsBehindAnotherWindow(macStackRows(windows), window: number) { Thread.sleep(forTimeInterval: 0.015) }
    }
    guard macFrontmostPid() == pid else { throw AxonError("focus_changed", "The approved app did not become foreground.") }
    guard windowNumber(window: window, pid: pid, title: title, rect: axRect(window), onScreenOnly: true) != nil else {
        throw AxonError("other_desktop", "The approved window is not on the current Space after activation. Move it to the current Space yourself; no Space was switched.")
    }
}

func macRole(_ role: String) -> String {
    return ["AXWindow":"Window", "AXSheet":"Window", "AXDialog":"Window", "AXButton":"Button", "AXTextField":"Edit",
            "AXTextArea":"Edit", "AXSearchField":"Edit", "AXCheckBox":"CheckBox", "AXRadioButton":"RadioButton",
            "AXPopUpButton":"ComboBox", "AXComboBox":"ComboBox", "AXStaticText":"Text", "AXGroup":"Group",
            "AXWebArea":"Document", "AXScrollArea":"Pane", "AXSplitGroup":"Pane", "AXMenu":"Menu",
            "AXMenuItem":"MenuItem", "AXSlider":"Slider", "AXValueIndicator":"Slider", "AXProgressIndicator":"ProgressBar",
            "AXLink":"Hyperlink", "AXTabGroup":"Tab", "AXTab":"TabItem", "AXList":"List", "AXOutline":"Tree",
            "AXRow":"ListItem", "AXCell":"DataItem", "AXTable":"Table", "AXImage":"Image", "AXToolbar":"ToolBar",
            "AXHeading":"HeaderItem", "AXScrollBar":"ScrollBar"][role] ?? role
}

func macOpen(_ args: [String: Any]) throws -> [String: Any] {
    let path = str(args["path"]) ?? ""
    guard path.hasPrefix("/"), !path.contains("\0"), URL(fileURLWithPath: path).pathExtension != "app" else {
        throw AxonError("invalid_path", "Use an absolute local document path; use launch for applications.")
    }
    try MacFence.dispatched()
    guard NSWorkspace.shared.open(URL(fileURLWithPath: path)) else { throw AxonError("input_outcome_unknown", "Document opening was submitted but not confirmed.") }
    return ["opened": path, "refresh_apps": true]
}

// #154: from macOS 27.3 (beta 2, 26C5047e) the permission prompts never
// appear: Screen Recording and Input Monitoring are added with the + button,
// and the Accessibility list takes only assistive apps; control moved to
// System & App Protection Override. Older macOS keeps the prompt flow.
// macOS checks the app that started the service, not only AxonHost: a reporter
// on 27.3 (26C62, arm64) had AxonHost allowed in all three panes and was still
// refused until Antigravity was allowed too. Only both together was confirmed.
func macSettingsOnlyGrants(major: Int, minor: Int) -> Bool { major > 27 || (major == 27 && minor >= 3) }
var macGrantsAreSettingsOnly: Bool {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    return macSettingsOnlyGrants(major: v.majorVersion, minor: v.minorVersion)
}
let macSettingsOnlySteps = "macOS checks the app that started Computer Use (for example Antigravity or Terminal) as well as AxonHost, so allow both. In System Settings > Privacy & Security, press + and add them under Screen & System Audio Recording and under Input Monitoring; then open System & App Protection Override and allow them there. macOS 27.3 shows no prompts for these. Then quit that app completely and open it again."

func macSetup() {
    _ = NSApplication.shared; NSApp.setActivationPolicy(.accessory)
    let alert = NSAlert(); alert.messageText = "Set up Antigravity Computer Use"
    if macGrantsAreSettingsOnly {
        alert.informativeText = "macOS needs your approval before the native helper can see and operate your desktop and stop on Esc. " + macSettingsOnlySteps + " This setup opens System Settings and shows AxonHost in Finder; it sends no clicks or keystrokes."
        alert.addButton(withTitle: "Open System Settings"); alert.addButton(withTitle: "Cancel")
        if alert.runModal() == .alertFirstButtonReturn {
            if let pane = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") { NSWorkspace.shared.open(pane) }
            NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
        }
        emit(["accessibility": AXIsProcessTrusted(), "screen_capture": CGPreflightScreenCaptureAccess(),
              "input_monitoring": CGPreflightListenEventAccess(), "input_posting": CGPreflightPostEventAccess(), "settings_only": true])
        return
    }
    alert.informativeText = "macOS requires your approval for Accessibility, Screen Recording and Input Monitoring. These permissions let the native helper observe and operate your desktop and stop on Esc. Approvals must be completed by you in macOS. Give the app you run the agent in (for example Antigravity or Terminal) the same permissions: macOS checks the app that started Computer Use. This setup sends no clicks or keystrokes."
    alert.addButton(withTitle: "Request Mac Permissions"); alert.addButton(withTitle: "Cancel")
    if alert.runModal() == .alertFirstButtonReturn {
        _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
        _ = CGRequestScreenCaptureAccess(); _ = CGRequestListenEventAccess(); _ = CGRequestPostEventAccess()
    }
    emit(["accessibility": AXIsProcessTrusted(), "screen_capture": CGPreflightScreenCaptureAccess(),
          "input_monitoring": CGPreflightListenEventAccess(), "input_posting": CGPreflightPostEventAccess()])
}

// #223: a real click on an indexed control goes to the middle of the part of
// it that shows. Its rectangle is cut by every scroll area around it and by
// the window; a control scrolled wholly out of view has no such part (nil),
// and its middle would land on whatever is drawn there instead.
func macVisibleRect(_ rect: [Int], clips: [[Int]]) -> [Int]? {
    guard rect.count == 4 else { return nil }
    var x0 = rect[0], y0 = rect[1], x1 = rect[0] + rect[2], y1 = rect[1] + rect[3]
    for c in clips where c.count == 4 {
        x0 = max(x0, c[0]); y0 = max(y0, c[1]); x1 = min(x1, c[0] + c[2]); y1 = min(y1, c[1] + c[3])
    }
    guard x1 > x0, y1 > y0 else { return nil }
    return [x0, y0, x1 - x0, y1 - y0]
}

// A popover, menu or sheet is drawn in a window of its own, so whatever holds
// it in the accessibility tree (its scroll area, its window) does not cut it.
func macEndsClipping(_ role: String) -> Bool { ["AXWindow", "AXPopover", "AXMenu", "AXSheet", "AXDrawer"].contains(role) }

// Which of the surrounding rectangles, innermost first, cut an element.
func macClips(_ chain: [(role: String, rect: [Int]?)]) -> [[Int]] {
    var clips: [[Int]] = []
    for node in chain {
        if node.role == "AXScrollArea" || macEndsClipping(node.role), let r = node.rect { clips.append(r) }
        if macEndsClipping(node.role) { break }
    }
    return clips
}

// The rectangles that cut what shows of an element: every scroll area around
// it, up to and including the window it is drawn in.
func macClipRects(_ element: AXUIElement) -> [[Int]] {
    var chain: [(role: String, rect: [Int]?)] = []
    var cursor = axAttr(element, kAXParentAttribute as String)
    for _ in 0..<256 {
        guard let raw = cursor, CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
        let node = raw as! AXUIElement
        let role = axString(node, kAXRoleAttribute as String) ?? ""
        if role == "AXScrollArea" || macEndsClipping(role) { chain.append((role, axRect(node))) }
        if macEndsClipping(role) { break }
        cursor = axAttr(node, kAXParentAttribute as String)
    }
    return macClips(chain)
}

// The middle of the part of an element that shows; nil when none does.
func macVisibleCentre(_ element: AXUIElement) -> CGPoint? {
    guard let full = axRect(element), let r = macVisibleRect(full, clips: macClipRects(element)) else { return nil }
    return CGPoint(x: Double(r[0] + r[2] / 2), y: Double(r[1] + r[3] / 2))
}

// #223 contract: the clipping above, with fixed rectangles.
func macVisibleRectContractTest() throws {
    func fail(_ message: String) -> AxonError { AxonError("contract_test_failed", message) }
    let scroll = [0, 0, 420, 220], window = [0, -28, 420, 368]
    guard macVisibleRect([20, 20, 120, 30], clips: [scroll, window]) == [20, 20, 120, 30] else { throw fail("A control in view was cut.") }
    guard macVisibleRect([20, 300, 120, 30], clips: [scroll, window]) == nil else { throw fail("A control below the fold was given a click point.") }
    guard macVisibleRect([20, 200, 120, 30], clips: [scroll, window]) == [20, 200, 120, 20] else { throw fail("A partly shown control was not cut to its shown part.") }
    guard macVisibleRect([20, 219, 120, 30], clips: [scroll]) == [20, 219, 120, 1] else { throw fail("A one-pixel sliver was lost.") }
    guard macVisibleRect([20, 220, 120, 30], clips: [scroll]) == nil else { throw fail("A control touching only the edge was given a click point.") }
    guard macVisibleRect([-50, 20, 120, 30], clips: [scroll]) == [0, 20, 70, 30] else { throw fail("A control left of the view was not cut.") }
    guard macVisibleRect([20, 20, 120, 30], clips: []) == [20, 20, 120, 30] else { throw fail("A control with no clips was changed.") }
    for role in ["AXPopover", "AXMenu", "AXSheet"] {
        let clips = macClips([(role, [100, -200, 200, 420]), ("AXScrollArea", scroll), ("AXWindow", window)])
        guard macVisibleRect([120, -180, 100, 30], clips: clips) == [120, -180, 100, 30] else { throw fail("An item of \(role) was cut by the window behind it.") }
    }
    let list = macClips([("AXScrollArea", [100, -100, 200, 100]), ("AXPopover", [100, -200, 200, 420]), ("AXWindow", window)])
    guard macVisibleRect([120, 50, 100, 30], clips: list) == nil else { throw fail("An item scrolled out of view inside a popover was given a click point.") }
    func row(_ owner: Int32, _ bounds: CGRect) -> MacStackRow { MacStackRow(number: 9, owner: owner, ownerName: "", layer: 0, alpha: 1, bounds: bounds, own: false) }
    let popover = row(7, CGRect(x: 100, y: -200, width: 200, height: 420)), other = row(8, CGRect(x: 0, y: -300, width: 900, height: 900)), at = CGPoint(x: 150, y: -160)
    guard macAttachedUIAt([popover, other], point: at, pid: 7, inTarget: { true }) else { throw fail("A popover past the window's edge was refused.") }
    guard !macAttachedUIAt([other, popover], point: at, pid: 7, inTarget: { true }) else { throw fail("A popover covered by another app was accepted.") }
    guard !macAttachedUIAt([popover, other], point: at, pid: 7, inTarget: { false }) else { throw fail("Another window of the same app was taken for the approved window's popover.") }
    guard !macAttachedUIAt([popover], point: CGPoint(x: 5, y: -160), pid: 7, inTarget: { true }) else { throw fail("A point over no window was accepted.") }
    guard macClips([("AXScrollArea", scroll), ("AXWindow", window), ("AXScrollArea", [0, 0, 1, 1])]) == [scroll, window] else { throw fail("Clipping went past the window.") }
}

// A release probe whose window server handles every event at once.
func macHandledProbe(_ isDown: @escaping (Bool, Int) -> Bool) -> MacReleaseProbe {
    var handled: UInt32 = 0
    return MacReleaseProbe(isDown: isDown, count: { _ in handled += 100; return handled })
}

// What a refused action reports: its own code while only the approach ran,
// and never "no input was sent" once part of it was.
func macOutcomeContractTest() throws {
    func fail(_ message: String) -> AxonError { AxonError("contract_test_failed", message) }
    let tier = "A click-only app (terminal or IDE) is in front, so this input was refused and nothing was sent. Bring the target app to the front, observe again, then retry."
    guard MacFence.outcomeMessage(tier, sent: false) == tier, !MacFence.outcomeMessage(tier, sent: true).contains("nothing was sent"), !MacFence.outcomeMessage(tier, sent: true).contains("retry") else { throw fail("A partly sent action stopped by the tier claims that nothing was sent.") }
    for op in ["click", "drag", "type", "key", "hold", "scroll", "paste", "file_dialog"] where !MacFence.approachOperations.contains(op) { throw fail("The approach of \(op) counts as the action.") }
    for op in ["move", "look", "focus", "window_state", "fit_window", "resize_window", "launch"] where MacFence.approachOperations.contains(op) { throw fail("\(op) is itself the action and must count as sent.") }
    let covered = "Another window covers this point. No click was sent."
    guard MacFence.outcomeMessage(covered, sent: false) == covered else { throw fail("A plain refusal lost its text.") }
    for text in [covered, "The human stopped this task. No input was sent. Report and wait for the human; the next ready starts a fresh task.",
                 "Out of view. No click and no text were sent.", "Control is paused, stopped or expired. No input was sent; ask the human before continuing.", "A format cannot be preserved. Nothing was pasted.", "Out of view. No scroll was sent."] {
        let sent = MacFence.outcomeMessage(text, sent: true)
        guard !sent.contains("No click"), !sent.contains("No input"), !sent.contains("No scroll"), !sent.contains("Nothing was"), sent.contains("may already have been sent") else {
            throw fail("A partly sent action claims that nothing was sent: \(sent)")
        }
    }
    let stroke = "Another window covers this point. No more input was sent."
    guard MacFence.outcomeMessage(stroke, sent: true) == stroke else { throw fail("The mid-stroke text was changed.") }
}

// Keys held between calls (#203): the post-operation cleanup keeps a live
// hold's keys, and every release path ends the hold exactly once. Key events
// are recorded by injected closures; nothing is posted to the desktop.
func macHoldContractTest() throws {
    func fail(_ message: String) -> AxonError { AxonError("contract_test_failed", message) }
    func row(_ n: CGWindowID, _ owner: Int32, _ x: Double, layer: Int32 = 0, own: Bool = false) -> MacStackRow { MacStackRow(number: n, owner: owner, ownerName: "", layer: layer, alpha: 1, bounds: CGRect(x: x, y: 0, width: 100, height: 100), own: own) }
    guard macIsBehindAnotherWindow([row(1, 9, 50), row(2, 5, 0)], window: 2), !macIsBehindAnotherWindow([row(2, 5, 0), row(1, 9, 50)], window: 2),
          macIsBehindAnotherWindow([row(3, 5, 50), row(2, 5, 0)], window: 2),
          !macIsBehindAnotherWindow([row(1, 9, 500), row(4, 9, 0, layer: 21), row(6, 9, 0, own: true), row(2, 5, 0)], window: 2) else { throw fail("Whether another window is on top was judged wrongly.") }
    var posted: [Int] = [], downs = 0
    let record: (CGEvent) -> Void = { event in
        if event.type == .keyDown { downs += 1 }
        posted.append(Int(event.getIntegerValueField(.keyboardEventKeycode)))
    }
    func journalKeys() throws -> [Int] { try MacInputLedger.read()["keys"] as? [Int] ?? [-1] }
    try MacInputLedger.save(["keys": [13, 0], "buttons": [Int]()])
    guard MacInputLedger.recover(keeping: [13], poster: record, canPost: { true }, probe: macHandledProbe { _, _ in false }), posted == [0], try journalKeys() == [13] else {
        throw fail("Post-operation cleanup did not keep exactly the held key.")
    }
    posted = []
    guard MacInputLedger.recover(keeping: [13], poster: record, canPost: { true }, probe: macHandledProbe { _, _ in false }), posted.isEmpty, try journalKeys() == [13] else {
        throw fail("Cleanup posted events for a journal holding only kept keys.")
    }
    guard MacInputLedger.recover(poster: record, canPost: { true }, probe: macHandledProbe { _, _ in false }), posted == [13], try journalKeys().isEmpty else {
        throw fail("A full cleanup did not release a held key.")
    }
    posted = []
    try MacInputLedger.save(["keys": [13, 2], "buttons": [Int]()])
    guard MacInputLedger.releaseKeys([13], poster: record, canPost: { true }, probe: macHandledProbe { _, _ in false }), posted == [13], try journalKeys() == [2] else {
        throw fail("A hold release lifted keys other than its own.")
    }
    posted = []
    guard !MacInputLedger.releaseKeys([2], poster: record, canPost: { false }), posted.isEmpty, try journalKeys() == [2] else {
        throw fail("A denied hold release changed the journal.")
    }
    // A release that never takes effect stays in the journal, so the next
    // cleanup tries again; one that is lost once is sent again.
    posted = []
    guard !MacInputLedger.releaseKeys([2], poster: record, canPost: { true }, probe: macHandledProbe { _, _ in true }), posted == [2, 2, 2], try journalKeys() == [2] else {
        throw fail("A key still down was taken for released.")
    }
    posted = []
    guard !MacInputLedger.recover(poster: record, canPost: { true }, probe: macHandledProbe { _, _ in true }), posted == [2, 2, 2], try journalKeys() == [2] else {
        throw fail("Cleanup cleared the journal with a key still down.")
    }
    posted = []
    guard MacInputLedger.recover(poster: record, canPost: { true }, probe: macHandledProbe { _, _ in posted.count < 2 }), posted == [2, 2], try journalKeys().isEmpty else {
        throw fail("A lost key-up was not sent again.")
    }
    // An ordinary key-up or button-up that Stop could cut off stays recorded
    // until it is seen up.
    let source = CGEventSource(stateID: .hidSystemState)
    guard let keyUp = CGEvent(keyboardEventSource: source, virtualKey: 13, keyDown: false),
          let buttonUp = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: .zero, mouseButton: .left) else { throw fail("Cannot construct test events.") }
    var sent = 0
    for event in [keyUp, buttonUp] {
        guard !MacInputLedger.arrived(event, poster: { _ in sent += 1 }, probe: macHandledProbe { _, _ in true }) else { throw fail("A release still down may be cleared from the journal.") }
        guard MacInputLedger.arrived(event, poster: { _ in sent += 1 }, probe: macHandledProbe { _, _ in false }) else { throw fail("A confirmed release would stay in the journal.") }
    }
    guard sent == 4 else { throw fail("A release was not posted exactly once.") }
    // Up, but only because the press was not handled yet either.
    guard !MacInputLedger.arrived(keyUp, poster: { _ in }, probe: MacReleaseProbe(isDown: { _, _ in false }, count: { _ in 7 })) else { throw fail("A release nobody handled was taken for confirmed.") }
    guard macStrokeRefusal("bad_point", pressed: false).message.contains("No input was sent"), !macStrokeRefusal("bad_point", pressed: true).message.contains("No input"),
          macStrokeRefusal("obscured", pressed: true).message.contains("No more input") else { throw fail("A stroke refusal says the wrong thing about what was sent.") }
    var pauses = 0
    guard macReleaseUntilUp(send: {}, isUp: { true }, seen: { { pauses >= 8 } }, pause: { pauses += 1 }), pauses == 8 else {
        throw fail("A release was confirmed before its event was handled.")
    }
    var lookups = 0
    guard (try? macProcessPath(getpid(), lookup: { _ in lookups += 1; return lookups < 3 ? nil : URL(fileURLWithPath: "/usr/bin/true") }, pause: {})) == "/usr/bin/true",
          (try? macProcessPath(getpid(), lookup: { _ in nil }, pause: {})) == nil else { throw fail("A program macOS could not name for a moment was refused, or an unnamed one accepted.") }
    // Up, but never seen handled: sent again, and the state alone counts only in the last round.
    var sends = 0
    guard macReleaseUntilUp(send: { sends += 1 }, isUp: { true }, seen: { { false } }, pause: { Thread.sleep(forTimeInterval: 0.01) }), sends == 3 else {
        throw fail("A release nobody handled was not sent again.")
    }
    try MacInputLedger.save(["keys": [Int](), "buttons": [Int]()])
    guard downs == 0 else { throw fail("Cleanup produced a key-down.") }

    // Parsing and duration, as HoldPolicy.cs.
    guard try MacHoldPolicy.parseKeys("w").keys == [13], try MacHoldPolicy.parseKeys("W + a").names == ["w", "a"] else {
        throw fail("Hold keys parse differently.")
    }
    for refused in ["", "w:100", "w,a", "none", "cmd", "shift", "option", "fn", "capslock", "esc", "ctrl+w", "nokey"] {
        do { _ = try MacHoldPolicy.parseKeys(refused); throw fail("A hold that must be refused was accepted: \(refused)") }
        catch let error as AxonError { if error.code != "bad_keys" { throw error } }
    }
    guard try MacHoldPolicy.duration(requestedMs: 0, sessionLeftMs: -1) == 20000,
          try MacHoldPolicy.duration(requestedMs: 60000, sessionLeftMs: -1) == 60000,
          try MacHoldPolicy.duration(requestedMs: 30000, sessionLeftMs: 5000) == 5000,
          try MacHoldPolicy.duration(requestedMs: 0, sessionLeftMs: 7000) == 7000 else {
        throw fail("Hold duration is clamped differently.")
    }
    for (requested, left, code) in [(60001, -1, "bad_arguments"), (-1, -1, "bad_arguments"), (100, 0, "session_limit")] {
        do { _ = try MacHoldPolicy.duration(requestedMs: requested, sessionLeftMs: left); throw fail("A hold duration that must be refused was accepted.") }
        catch let error as AxonError { if error.code != code { throw error } }
    }

    // One tick's reason, with an injected clock: the deadline needs no
    // foreground read; one focus miss is not enough, two are.
    func state(_ ms: Int) -> MacHoldState {
        MacHoldState(keys: [13], names: ["w"], pid: 42, hwnd: 7, session: "s", startedMono: 1000, untilMono: 1000 + UInt64(ms), untilWall: 5000 + Int64(ms))
    }
    var asked = 0
    let allowed: () -> String? = { nil }, present = { true }, nonsecure = { false }
    let same: () -> Bool = { asked += 1; return true }, other: () -> Bool = { asked += 1; return false }
    let s = state(100)
    guard MacHoldPolicy.check(s, monoNow: 1100, wallNow: 5050, fence: allowed, keysPresent: present, secure: nonsecure, samePid: same) == "deadline",
          MacHoldPolicy.check(s, monoNow: 1050, wallNow: 5100, fence: allowed, keysPresent: present, secure: nonsecure, samePid: same) == "deadline",
          MacHoldPolicy.check(s, monoNow: 0, wallNow: 5050, fence: allowed, keysPresent: present, secure: nonsecure, samePid: same) == "deadline",
          asked == 0,
          MacHoldPolicy.check(s, monoNow: 1050, wallNow: 5050, fence: { "control_stopped" }, keysPresent: present, secure: nonsecure, samePid: same) == "stopped",
          MacHoldPolicy.check(s, monoNow: 1050, wallNow: 5050, fence: { "unavailable" }, keysPresent: present, secure: nonsecure, samePid: same) == "fence_unavailable",
          MacHoldPolicy.check(s, monoNow: 1050, wallNow: 5050, fence: allowed, keysPresent: { false }, secure: nonsecure, samePid: same) == "cleanup",
          MacHoldPolicy.check(s, monoNow: 1050, wallNow: 5050, fence: allowed, keysPresent: present, secure: { true }, samePid: same) == "secure_input",
          asked == 0,
          MacHoldPolicy.check(s, monoNow: 1050, wallNow: 5050, fence: allowed, keysPresent: present, secure: nonsecure, samePid: other) == nil,
          MacHoldPolicy.check(s, monoNow: 1050, wallNow: 5050, fence: allowed, keysPresent: present, secure: nonsecure, samePid: same) == nil, s.misses == 0,
          MacHoldPolicy.check(s, monoNow: 1050, wallNow: 5050, fence: allowed, keysPresent: present, secure: nonsecure, samePid: other) == nil,
          MacHoldPolicy.check(s, monoNow: 1050, wallNow: 5050, fence: allowed, keysPresent: present, secure: nonsecure, samePid: other) == "focus_lost" else {
        throw fail("A hold ends for the wrong reason.")
    }

    // The runner: ended once, keys lifted once, reported once (not when
    // replaced), a release failure escalates, and the journal is read only on
    // the fence's full ticks.
    var mono: UInt64 = 1000, lifted: [[Int]] = [], reasons: [String] = [], failures = 0
    var fenceCode: String? = nil, inJournal = true, journalReads = 0, front: pid_t = 42, releaseWorks = true
    let runner = MacHoldRunner(monoNow: { mono }, wallNow: { Int64(mono) + 4000 },
                               release: { lifted.append($0); return releaseWorks }, releaseFailed: { failures += 1 },
                               fence: { _, _ in fenceCode }, keysPresent: { _ in journalReads += 1; return inJournal },
                               secure: { false }, frontmost: { front },
                               reported: { reasons.append($0["released"] as? String ?? "?") })
    func hold(_ ms: Int = 100) -> MacHoldState { runner.begin(keys: [13], names: ["w"], pid: 42, hwnd: 7, session: "s", ms: ms) }
    var h = hold()
    guard runner.liveKeys == [13], runner.tick(h, full: true), journalReads == 1, runner.tick(h, full: false), journalReads == 1,
          (runner.report(h)["ms_left"] as? Int) == 100 else { throw fail("A live hold did not keep its keys.") }
    mono = 1100
    guard !runner.tick(h, full: false), lifted == [[13]], reasons == ["deadline"], runner.current == nil, runner.liveKeys.isEmpty,
          runner.end("release", lift: true) == nil, !runner.tick(h, full: true), lifted.count == 1, reasons.count == 1,
          (runner.report(h)["held_ms"] as? Int) == 100 else { throw fail("A hold past its deadline was not released exactly once.") }
    h = hold()
    guard runner.end("release", lift: true) === h, runner.end("release", lift: true) == nil, lifted.count == 2, reasons == ["deadline", "release"],
          runner.last === h else { throw fail("Ending a hold is not idempotent.") }
    h = hold()
    guard runner.end("replaced", lift: false) === h, lifted.count == 2, reasons.count == 2 else { throw fail("A replaced hold lifted or reported its keys.") }
    h = hold(); let stale = state(100)
    guard runner.end("release", lift: true, only: stale) == nil, runner.current === h else { throw fail("A stale tick ended a newer hold.") }
    front = 1
    guard runner.tick(h, full: false), !runner.tick(h, full: false), reasons.last == "focus_lost", lifted.count == 3 else {
        throw fail("A hold did not end after two focus misses.")
    }
    front = 42; h = hold(); fenceCode = "control_stopped"
    guard !runner.tick(h, full: false), reasons.last == "stopped" else { throw fail("A hold outlived Stop.") }
    fenceCode = nil; h = hold(); inJournal = false
    guard runner.tick(h, full: false), !runner.tick(h, full: true), reasons.last == "cleanup" else {
        throw fail("A hold whose keys left the journal was not ended.")
    }
    inJournal = true; h = hold(); releaseWorks = false
    guard runner.end("next_action", lift: true) === h, failures == 1, runner.current == nil, reasons.last == "next_action" else {
        throw fail("A failed hold release did not escalate.")
    }
    guard lifted.count == 6, failures == 1 else { throw fail("Hold releases were miscounted.") }
    // A timed burst on the same window takes the keys over without lifting or
    // reporting them (Windows HoldPolicy.Adopt); on another window, or with no
    // live hold, nothing is adopted and the hold ends as any next action.
    releaseWorks = true; h = hold(); let reported = reasons.count
    guard runner.adopt(pid: 42, hwnd: 7) == [13], lifted.count == 6, reasons.count == reported, runner.current == nil,
          runner.last?.released == "adopted" else { throw fail("A burst on the held window did not adopt its keys.") }
    h = hold()
    guard runner.adopt(pid: 42, hwnd: 8).isEmpty, lifted.count == 7, reasons.last == "next_action", runner.current == nil else {
        throw fail("A burst on another window adopted the held keys.")
    }
    guard runner.adopt(pid: 42, hwnd: 7).isEmpty, lifted.count == 7 else { throw fail("A burst adopted keys with no live hold.") }
}

func macContractTest() throws {
    try MacContract.load()
    guard !macSettingsOnlyGrants(major: 26, minor: 6), !macSettingsOnlyGrants(major: 27, minor: 2),
          macSettingsOnlyGrants(major: 27, minor: 3), macSettingsOnlyGrants(major: 28, minor: 0) else {
        throw AxonError("contract_test_failed", "The macOS 27.3 settings-only switch reads the wrong versions.")
    }
    let approvalsPath = NSTemporaryDirectory() + "agcu-approvals-\(getpid()).json"
    defer { unlink(approvalsPath) }
    let day = MacGuardian.rememberedIdleSeconds, nowSeconds = Date().timeIntervalSince1970
    var many: [String: Set<String>] = [:], manySeen: [String: Double] = [:]
    for i in 0..<70 { many["h\(i)"] = ["/Applications/A\(i).app/Contents/MacOS/A"]; manySeen["h\(i)"] = nowSeconds - Double(i) }
    many["old"] = ["/x/Old"]; manySeen["old"] = nowSeconds - day - 1
    let pruned = MacGuardian.pruneRemembered(many, manySeen, now: nowSeconds)
    guard pruned.0.count == 64, pruned.0["h0"] != nil, pruned.0["h69"] == nil, pruned.0["old"] == nil,
          MacGuardian.saveRemembered(approvalsPath, ["h": ["/Applications/T.app/Contents/MacOS/T"]], ["h": nowSeconds]),
          MacGuardian.loadRemembered(approvalsPath, now: nowSeconds).0["h"] == ["/Applications/T.app/Contents/MacOS/T"],
          MacGuardian.loadRemembered(approvalsPath, now: nowSeconds + day + 1).0.isEmpty,
          MacGuardian.loadRemembered(approvalsPath + ".missing", now: nowSeconds).0.isEmpty else {
        throw AxonError("contract_test_failed", "Saved conversation approvals differ.")
    }
    let typingSource = CGEventSource(stateID: .privateState)
    let typed = macTypingEvents(source: typingSource, scalar: "ہ"), newline = macTypingEvents(source: typingSource, scalar: "\n")
    guard typed.count == 2, newline.count == 2, (typed + newline).allSatisfy({ $0.flags.intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift]).isEmpty }),
          typed.allSatisfy({ event in
              var length = 0; var units = [UniChar](repeating: 0, count: 4)
              event.keyboardGetUnicodeString(maxStringLength: 4, actualStringLength: &length, unicodeString: &units)
              return String(utf16CodeUnits: units, count: length) == "ہ" }),
          newline.first?.getIntegerValueField(.keyboardEventKeycode) == 36 else {
        throw AxonError("contract_test_failed", "Typed characters must carry their text and no modifier flags.")
    }
    guard macIsOwnChrome(ownerPath: "/A/AxonHost.app/Contents/MacOS/AxonHost", selfPath: "/A/AxonHost.app/Contents/MacOS/AxonHost"),
          !macIsOwnChrome(ownerPath: "/B/AxonHost.app/Contents/MacOS/AxonHost", selfPath: "/A/AxonHost.app/Contents/MacOS/AxonHost"),
          !macIsOwnChrome(ownerPath: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit", selfPath: "/A/AxonHost.app/Contents/MacOS/AxonHost"),
          !macIsOwnChrome(ownerPath: nil, selfPath: "/A/AxonHost.app/Contents/MacOS/AxonHost"),
          !macIsOwnChrome(ownerPath: "/usr/bin/x", selfPath: "/usr/bin/x") else {
        throw AxonError("contract_test_failed", "Own HUD chrome classification differs.")
    }
    guard macStopNonceValid(String(repeating:"a",count:32)),
          !macStopNonceValid(String(repeating:"a",count:32)+"\n"),
          !macStopNonceValid(String(repeating:"a",count:31)),
          !macStopNonceValid(String(repeating:"G",count:32)) else {
        throw AxonError("contract_test_failed", "Stop acknowledgement nonce validation differs.")
    }
    let oldText = "old" as CFString, newText = "new" as CFString
    let zero = NSNumber(value: 0), one = NSNumber(value: 1)
    guard axValueDisposition(oldText, newText, newText) == "exact",
          axValueDisposition(oldText, oldText, newText) == nil,
          axValueDisposition(oldText, nil, newText) == nil,
          axValueDisposition(zero, one, one) == "exact" else {
        throw AxonError("contract_test_failed", "Value read-back classification differs.")
    }
    let token = "native-contract-test", grant = "123:birth:/app"
    guard MacFence.resolvedState("idle", latched: true) == "stopped",
          MacFence.resolvedState("active", latched: true) == "stopped",
          MacFence.resolvedState("idle", latched: false) == "idle" else {
        throw AxonError("contract_test_failed", "Latched Stop was lost during state resolution.")
    }
    guard macWindowTitleMatches(axTitle: "AGCU Test Page - Google Chrome - Profile 1", cgName: "AGCU Test Page"),
          macWindowTitleMatches(axTitle: "Document — Edited", cgName: "Document"),
          !macWindowTitleMatches(axTitle: "Window Alpha", cgName: "Window Beta") else {
        throw AxonError("contract_test_failed", "Browser/document window title matching differs.")
    }
    let twinList: [[String: Any]] = [
        [
            kCGWindowNumber as String: NSNumber(value: 1001),
            kCGWindowOwnerPID as String: NSNumber(value: 777),
            kCGWindowLayer as String: NSNumber(value: 0),
            kCGWindowName as String: "Report Draft",
            kCGWindowBounds as String: ["X": NSNumber(value: 10), "Y": NSNumber(value: 20), "Width": NSNumber(value: 800), "Height": NSNumber(value: 600)],
        ],
        [
            kCGWindowNumber as String: NSNumber(value: 1002),
            kCGWindowOwnerPID as String: NSNumber(value: 777),
            kCGWindowLayer as String: NSNumber(value: 0),
            kCGWindowName as String: "Report Draft",
            kCGWindowBounds as String: ["X": NSNumber(value: 10), "Y": NSNumber(value: 20), "Width": NSNumber(value: 800), "Height": NSNumber(value: 600)],
        ],
    ]
    guard matchCGWindow(list: twinList, pid: 777, title: "Report Draft - Google Chrome - Profile", rect: [10, 20, 800, 600], directWindowID: 1002) == 1002,
          matchCGWindow(list: twinList, pid: 777, title: "Report Draft", rect: [10, 20, 800, 600], directWindowID: 0) == nil,
          matchCGWindow(list: [twinList[0]], pid: 777, title: "Report Draft - Google Chrome - Profile", rect: [10, 20, 800, 600], directWindowID: 0) == 1001 else {
        throw AxonError("contract_test_failed", "Direct CGWindowID or browser-title disambiguation differs.")
    }
    guard classifyMacWindowState(hasScreenCapturePermission: false, minimized: false, hidden: false, fullscreen: false, onCurrentSpace: true, onAnySpace: true).errorCode == "mac_permissions_required",
          classifyMacWindowState(hasScreenCapturePermission: true, minimized: true, hidden: false, fullscreen: false, onCurrentSpace: false, onAnySpace: true).errorCode == "window_minimized",
          classifyMacWindowState(hasScreenCapturePermission: true, minimized: false, hidden: true, fullscreen: false, onCurrentSpace: false, onAnySpace: true).errorCode == "window_hidden",
          classifyMacWindowState(hasScreenCapturePermission: true, minimized: false, hidden: false, fullscreen: true, onCurrentSpace: false, onAnySpace: true).errorCode == "window_fullscreen",
          classifyMacWindowState(hasScreenCapturePermission: true, minimized: false, hidden: false, fullscreen: false, onCurrentSpace: false, onAnySpace: true).errorCode == "other_desktop",
          classifyMacWindowState(hasScreenCapturePermission: true, minimized: false, hidden: false, fullscreen: false, onCurrentSpace: false, onAnySpace: false).errorCode == "window_capture_unavailable",
          classifyMacWindowState(hasScreenCapturePermission: true, minimized: false, hidden: false, fullscreen: false, onCurrentSpace: true, onAnySpace: true).errorCode == nil else {
        throw AxonError("contract_test_failed", "macOS Space and window capture failure classification differs.")
    }
    var hudVisibility = MacHudVisibility()
    guard !hudVisibility.requestedVisible, !hudVisibility.captureHidden,
          hudVisibility.requestShow() else {
        throw AxonError("contract_test_failed", "Passive HUD visibility or first entrance differs.")
    }
    hudVisibility.beginCapture()
    guard hudVisibility.captureHidden, !hudVisibility.requestShow(),
          hudVisibility.endCapture(), !hudVisibility.requestShow() else {
        throw AxonError("contract_test_failed", "Capture restoration must not replay the HUD entrance.")
    }
    hudVisibility.beginCapture()
    hudVisibility.requestHide()
    guard !hudVisibility.endCapture(), !hudVisibility.requestedVisible,
          hudVisibility.requestShow() else {
        throw AxonError("contract_test_failed", "Capture restoration undid Hide or blocked a later explicit show.")
    }
    hudVisibility.requestHide()
    hudVisibility.beginCapture()
    guard !hudVisibility.endCapture() else {
        throw AxonError("contract_test_failed", "Passive capture restoration unexpectedly requested controls.")
    }
    _ = NSApplication.shared
    let dormantHud = MacVisuals(), hudPath = MacFence.file + ".hud"
    var existingHud = stat()
    guard lstat(hudPath, &existingHud) != 0, errno == ENOENT else {
        throw AxonError("contract_test_failed", "HUD fixture path was already occupied.")
    }
    try Data("[0,0,32,32]".utf8).write(to: URL(fileURLWithPath: hudPath), options: [.withoutOverwriting])
    dormantHud.hideForCapture()
    guard !FileManager.default.fileExists(atPath: hudPath) else {
        throw AxonError("contract_test_failed", "Hidden HUD retained its takeover-exemption bounds.")
    }
    try FileManager.default.createDirectory(atPath: hudPath, withIntermediateDirectories: false)
    dormantHud.hide()
    var hudIsDirectory = ObjCBool(false)
    guard FileManager.default.fileExists(atPath: hudPath, isDirectory: &hudIsDirectory), hudIsDirectory.boolValue else {
        throw AxonError("contract_test_failed", "HUD cleanup recursively removed a directory.")
    }
    guard rmdir(hudPath) == 0 else { // This exact empty fixture only.
        throw AxonError("contract_test_failed", "HUD fixture cleanup was not an empty directory.")
    }
    let iconAssets = try MacPhosphorIcon.validateAssets()
    guard iconAssets == 5 else { throw AxonError("contract_test_failed", "Official HUD icon inventory differs.") }
    // The bar says what Guardian.cs Model() says, in every state; no Pause,
    // no Resume and no Re-arm anywhere; Stop and Settings sit where Windows has them.
    let working = MacBarModel.make(state: "active", prompting: false, host: "Antigravity", activity: "Clicking", lowTime: true, reason: "", ended: false)
    let asking = MacBarModel.make(state: "active", prompting: true, host: "Antigravity", activity: "", lowTime: false, reason: "", ended: false)
    let stopped = MacBarModel.make(state: "stopped", prompting: false, host: "Antigravity", activity: "", lowTime: false, reason: "button", ended: false)
    let readyBar = MacBarModel.make(state: "idle", prompting: false, host: "", activity: "", lowTime: false, reason: "", ended: false)
    let ran = MacBarModel.make(state: "idle", prompting: false, host: "Antigravity", activity: "", lowTime: false, reason: "", ended: true)
    let all = [working, asking, stopped, readyBar, ran]
    guard working.line1 == "Antigravity is working", working.line2 == "Clicking · 1 min left", working.slot == 1, working.hint,
          asking.state == "asking", asking.line1 == "Waiting for your answer", asking.slot == 1,
          stopped.line1 == "Stopped", stopped.line2 == "You pressed Stop", stopped.slot == 2, !stopped.hint,
          readyBar.line1 == "Computer Use is ready", readyBar.slot == 2, ran.line1 == "Session ended", ran.state == "ended",
          !all.contains(where: { m in ["pause", "resume", "re-arm"].contains(where: { (m.line1 + m.line2).lowercased().contains($0) }) }),
          MacBarArt.stateColor("stopped") == MacDesign.rose, MacBarArt.stateColor("asking") == MacDesign.amber,
          MacBarArt.width == 440, MacBarArt.height == 48, MacBarArt.stopRect == CGRect(x: 345, y: 2, width: 44, height: 44),
          MacBarArt.modeRect == CGRect(x: 394, y: 2, width: 44, height: 44), MacMenuArt.width == 312, MacMenuArt.radius == 12,
          MacBarModel.activityWords("drag") == "Dragging", MacBarModel.activityWords("observe") == "Reading the screen" else {
        throw AxonError("contract_test_failed", "Mac bar words, states or geometry differ from Guardian.cs.")
    }
    var menuItems = [MacMenuItem(kind: "head"), MacMenuItem(id: 1), MacMenuItem(kind: "rule"), MacMenuItem(kind: "foot")]
    let menuTall = MacMenuArt.layout(&menuItems)
    let page = MacMenuArt.pageAt(MacDesign.normal), pageStart = MacMenuArt.pageAt(0)
    guard menuTall == 6 + 30 + 44 + 13 + 58 + 6, menuItems[1].bounds == CGRect(x: 6, y: 36, width: 300, height: 44),
          page.move == 1, page.gone == 0, page.come == 1, pageStart.move == 0, pageStart.gone == 1, pageStart.come == 0,
          MacBarMotion.band(500, low: 0, high: 1000, margin: 12) == 500, MacBarMotion.band(-10_000, low: 0, high: 1000, margin: 12) >= 0,
          MacBarMotion.band(2000, low: 0, high: 1000, margin: 12) <= 1000, (1...11).contains(MacBarMotion.band(-6, low: 0, high: 1000, margin: 12)) else {
        throw AxonError("contract_test_failed", "Menu layout, page timing or the drag's rubber band differ.")
    }
    var spring = MacBarMotion.Spring(x: 0, y: 0, vx: 1500, vy: 0, to: CGPoint(x: 100, y: 0)), springTime = 0.0, overshoot: CGFloat = 0
    while MacBarMotion.advance(&spring, elapsed: 1.0 / 60) && springTime < 3 { springTime += 1.0 / 60; overshoot = max(overshoot, spring.x - 100) }
    guard springTime > 0.2, springTime < 1.0, overshoot > 0, overshoot < 40 else {
        throw AxonError("contract_test_failed", "The bar's settling spring differs from 0.45 s with a gentle bounce.")
    }
    guard macRole("AXWebArea") == "Document",
          macRole("AXLink") == "Hyperlink",
          macRole("AXTextArea") == "Edit",
          macPatterns(role: "AXButton", actions: ["AXPress"], hasNameOrId: false).contains("Invoke"),
          macPatterns(role: "AXTextArea", actions: [], hasNameOrId: true).contains("Value"),
          !macPatterns(role: "AXGroup", actions: ["AXPress"], hasNameOrId: false).contains("Invoke") else {
        throw AxonError("contract_test_failed", "macOS web/accessibility role and pattern mapping differs.")
    }
    let latchProbe = MacFence.file + ".latch-probe-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: latchProbe) }
    guard MacFence.latchBlocks(""), !MacFence.latchBlocks(latchProbe) else { throw AxonError("contract_test_failed", "Missing latch classification differs.") }
    try Data("x".utf8).write(to:URL(fileURLWithPath:latchProbe));
    guard MacFence.latchBlocks(latchProbe + "/child") else { throw AxonError("contract_test_failed", "Unreadable latch was treated as absent.") }
    try FileManager.default.removeItem(atPath:latchProbe)
    guard symlink(latchProbe + ".missing", latchProbe) == 0 else { throw AxonError("contract_test_failed", "Cannot create latch-link fixture.") }
    guard MacFence.latchBlocks(latchProbe) else { throw AxonError("contract_test_failed", "Dangling latch link was treated as absent.") }
    guard unlink(latchProbe) == 0 else { throw AxonError("contract_test_failed", "Cannot remove latch-link fixture.") }
    guard MacFence.latchStop(latchProbe), try String(contentsOfFile:latchProbe,encoding:.utf8) == "stopped" else {
        throw AxonError("contract_test_failed", "Native Stop marker creation failed.")
    }
    try Data("unconfirmed:native-regression".utf8).write(to:URL(fileURLWithPath:latchProbe))
    guard MacFence.latchStop(latchProbe), MacFence.latchStop(latchProbe),
          try String(contentsOfFile:latchProbe,encoding:.utf8) == "unconfirmed:native-regression" else {
        throw AxonError("contract_test_failed", "Native Stop downgraded uncertain delivery.")
    }
    guard unlink(latchProbe) == 0, symlink(latchProbe + ".missing", latchProbe) == 0,
          MacFence.latchStop(latchProbe), MacFence.latchBlocks(latchProbe),
          unlink(latchProbe) == 0 else {
        throw AxonError("contract_test_failed", "Native Stop replaced or followed a latch link.")
    }
    try Data("unconfirmed:companion".utf8).write(to:URL(fileURLWithPath:latchProbe + ".unconfirmed"))
    guard MacFence.latchBlocks(latchProbe), unlink(latchProbe + ".unconfirmed") == 0 else {
        throw AxonError("contract_test_failed", "Native Stop ignored a companion-only fence.")
    }
    guard !MacDeadline.walkBudgetExceeded(start: 100, now: 200, budgetMs: 100),
          MacDeadline.walkBudgetExceeded(start: 100, now: 201, budgetMs: 100),
          MacDeadline.walkBudgetExceeded(start: 100, now: 0, budgetMs: 100),
          MacDeadline.walkBudgetExceeded(start: 100, now: 99, budgetMs: 100),
          MacDeadline.walkBudgetExceeded(start: 0, now: 100, budgetMs: 100),
          MacDeadline.walkBudgetExceeded(start: 100, now: 100, budgetMs: -1) else {
        throw AxonError("native_contract_mismatch", "Snapshot walk budget did not fail closed.")
    }
    let bounded = MacDeadline.create(requested: 100_000_000, wallNow: 0, bootNow: 1000, maximumMs: 500)
    guard bounded == 1500, MacDeadline.valid(bounded, now: 1499), !MacDeadline.valid(bounded, now: 1500),
          !MacDeadline.valid(bounded, now: 0),
          MacDeadline.create(requested: 100_000_000, wallNow: 0, bootNow: 0, maximumMs: 500) == 0,
          MacDeadline.create(requested: 100, wallNow: 100, bootNow: 10, maximumMs: 500) == 0,
          MacDeadline.create(requested: 100_000_000, wallNow: 0, bootNow: UInt64.max - 1, maximumMs: 500) == 0 else {
        throw AxonError("contract_test_failed", "Monotonic deadline arithmetic differs.")
    }
    guard !MacPanicMonitor.deadlineGraceElapsed(since: 100, now: 5099),
          MacPanicMonitor.deadlineGraceElapsed(since: 100, now: 5100),
          !MacPanicMonitor.deadlineGraceElapsed(since: 100, now: 99) else {
        throw AxonError("contract_test_failed", "Watchdog expiry grace differs.")
    }
    let pendingCleanup = try MacFenceState("idle||0||0|1"), cleanIdle = try MacFenceState("idle||0||0|0")
    guard pendingCleanup.cleanupPending, !cleanIdle.cleanupPending,
          MacPanicMonitor.deadlineProblem(pendingCleanup, now: 100) == "cleanup",
          MacPanicMonitor.deadlineProblem(cleanIdle, now: 100) == nil else {
        throw AxonError("contract_test_failed", "Cleanup acknowledgement classification differs.")
    }
    do { _ = try MacFenceState("idle||0||0|invalid"); throw AxonError("contract_test_failed", "Malformed cleanup state accepted.") }
    catch let error as AxonError { if error.code == "contract_test_failed" { throw error } }
    let readyPipe = Pipe()
    DispatchQueue.global().async {
        readyPipe.fileHandleForWriting.write(Data("{\"watchdog_".utf8))
        Thread.sleep(forTimeInterval: 0.02)
        readyPipe.fileHandleForWriting.write(Data("ready\":true}\n".utf8))
        try? readyPipe.fileHandleForWriting.close()
    }
    guard MacWorkers.readReadyLine(readyPipe.fileHandleForReading) == "{\"watchdog_ready\":true}" else {
        throw AxonError("contract_test_failed", "Fragmented watchdog readiness was not reassembled.")
    }
    guard MacWorkers.readyAcknowledged("{\"watchdog_ready\":true}"),
          !MacWorkers.readyAcknowledged("{\"watchdog_ready\":false}"),
          !MacWorkers.readyAcknowledged("{\"watchdog_ready\":1}"),
          !MacWorkers.readyAcknowledged("{\"message\":\"watchdog_ready\"}"),
          !MacWorkers.readyAcknowledged("not-json") else {
        throw AxonError("contract_test_failed", "Invalid watchdog readiness was accepted.")
    }
    let oversizedReady = Pipe()
    DispatchQueue.global().async {
        oversizedReady.fileHandleForWriting.write(Data(repeating: 65, count: 8193))
        try? oversizedReady.fileHandleForWriting.close()
    }
    guard MacWorkers.readReadyLine(oversizedReady.fileHandleForReading) == nil else {
        throw AxonError("contract_test_failed", "Oversized watchdog readiness was accepted.")
    }
    let text = "active|\(token)|\(MacFenceState.now + 10_000_000)|\(Data(grant.utf8).base64EncodedString())|\(MacDeadline.now + 1000)"
    let state = try MacFenceState(text)
    guard state.state == "active", state.token == token, state.grants.contains(grant), state.until > MacFenceState.now else {
        throw AxonError("contract_test_failed", "Shared state decoding differs.")
    }
    // Pure native approval/geometry checks: no modal, consent click or desktop
    // event is fabricated, and no real application is granted here.
    let expectedApproval = try MacFenceState("active|approval|1000||2000|0")
    guard MacFence.approvalStateMatches(expectedApproval, expectedApproval, latched: false, wallNow: 900, bootNow: 1000),
          !MacFence.approvalStateMatches(expectedApproval, expectedApproval, latched: true, wallNow: 900, bootNow: 1000),
          !MacFence.approvalStateMatches(expectedApproval, expectedApproval, latched: false, wallNow: 1000, bootNow: 1000),
          !MacFence.approvalStateMatches(expectedApproval, expectedApproval, latched: false, wallNow: 900, bootNow: 2000) else {
        throw AxonError("contract_test_failed", "Approval deadline/Stop classification differs.")
    }
    for changed in ["paused|approval|1000||0|1", "stopped||0||0|1", "idle||0||0|0",
                    "active|other|1000||2000|0", "active|approval|1001||2000|0",
                    "active|approval|1000||2001|0", "active|approval|1000|eA==|2000|0"] {
        guard !MacFence.approvalStateMatches(expectedApproval, try MacFenceState(changed), latched: false, wallNow: 900, bootNow: 1000) else {
            throw AxonError("contract_test_failed", "A changed native session could complete an old approval.")
        }
    }
    // Access tiers (pure): click-only apps accept a plain left click, moves,
    // scrolling, focus and window sizing; everything else is refused for the
    // target and whenever a click-only app is frontmost.
    let tiered = try MacFenceState("active|tier|1000|\(Data("t:1:/a\nk:2:/b".utf8).base64EncodedString())|2000|0|\(Data("t:1:/a".utf8).base64EncodedString())")
    guard tiered.clickGrants == ["t:1:/a"], tiered.grants.count == 2,
          try MacFenceState("active|tier|1000||2000|0").clickGrants.isEmpty,
          try MacFenceState("idle||0||0|0|").clickGrants.isEmpty else {
        throw AxonError("contract_test_failed", "Access tier state decoding differs.")
    }
    do { _ = try MacFenceState("active|tier|1000||2000|0|%%%"); throw AxonError("contract_test_failed", "Malformed access tier state accepted.") }
    catch let error as AxonError { if error.code == "contract_test_failed" { throw error } }
    for (op, args) in [("click", [:]), ("click", ["button": "left"]), ("click", ["modifiers": [String]()]), ("click", ["button": NSNull()]),
                       ("move", [:]), ("scroll", [:]), ("focus", [:]), ("fit_window", [:]), ("resize_window", [:]), ("window_state", [:])] as [(String, [String: Any])] {
        guard MacTier.clickAllows(op, args) else { throw AxonError("contract_test_failed", "Click tier refused \(op).") }
    }
    for (op, args) in [("click", ["button": "right"]), ("click", ["button": "middle"]), ("click", ["modifiers": ["cmd"]]), ("click", ["modifiers": "shift"]),
                       ("click", ["modifiers": 1]), ("type", [:]), ("key", [:]), ("drag", [:]), ("paste", [:]), ("paste_files", [:]), ("set_value", [:]),
                       ("clipboard", [:]), ("open", [:]), ("launch", [:]), ("file_dialog", [:]), ("close_window", [:])] as [(String, [String: Any])] {
        guard !MacTier.clickAllows(op, args) else { throw AxonError("contract_test_failed", "Click tier allowed \(op).") }
    }
    func tierCode(_ op: String, _ args: [String: Any], target: String?, front: String?, click: Set<String> = ["t:1:/a"]) -> String? {
        do { try MacTier.check(op, args, appKey: target, clickGrants: click, frontmostKey: { front }); return nil }
        catch let error as AxonError { return error.code } catch { return "other" }
    }
    guard tierCode("type", [:], target: "t:1:/a", front: nil) == "app_tier_click",
          tierCode("click", ["button": "right"], target: "t:1:/a", front: nil) == "app_tier_click",
          tierCode("click", [:], target: "t:1:/a", front: "t:1:/a") == nil,
          tierCode("scroll", [:], target: "t:1:/a", front: nil) == nil,
          tierCode("type", [:], target: "k:2:/b", front: "t:1:/a") == "app_tier_click",
          tierCode("key", [:], target: nil, front: "t:1:/a") == "app_tier_click",
          tierCode("type", [:], target: "k:2:/b", front: "k:2:/b") == nil,
          tierCode("type", [:], target: "k:2:/b", front: nil) == nil,
          tierCode("snapshot", [:], target: "t:1:/a", front: "t:1:/a") == nil,
          tierCode("type", [:], target: "t:1:/a", front: "t:1:/a", click: []) == nil else {
        throw AxonError("contract_test_failed", "Access tier enforcement for the target or the frontmost app differs.")
    }
    // Approvals last for the conversation: per handle and per executable.
    var table: [String: Set<String>] = [:]
    table = MacGuardian.remember(table, handle: "h1", executable: "/Applications/TextEdit.app/Contents/MacOS/TextEdit")
    guard MacGuardian.rememberedAllows(table, handle: "h1", executable: "/Applications/TextEdit.app/Contents/MacOS/TextEdit"),
          !MacGuardian.rememberedAllows(table, handle: "h2", executable: "/Applications/TextEdit.app/Contents/MacOS/TextEdit"),
          !MacGuardian.rememberedAllows(table, handle: "h1", executable: "/System/Applications/Calculator.app/Contents/MacOS/Calculator"),
          !MacGuardian.rememberedAllows(table, handle: nil, executable: "/Applications/TextEdit.app/Contents/MacOS/TextEdit"),
          !MacGuardian.rememberedAllows(table, handle: "", executable: "/Applications/TextEdit.app/Contents/MacOS/TextEdit"),
          !MacGuardian.rememberedAllows(table, handle: "h1", executable: nil),
          MacGuardian.remember(table, handle: String(repeating: "x", count: 65), executable: "/x") == table,
          MacGuardian.remember(table, handle: "h1", executable: "") == table else {
        throw AxonError("contract_test_failed", "Remembered approval matching differs.")
    }
    var full: [String: Set<String>] = [:]
    for index in 0..<64 { full = MacGuardian.remember(full, handle: "h\(index)", executable: "/x") }
    // The bound is applied by pruneRemembered, which keeps the 64 most recently
    // used conversations rather than clearing them all.
    var fullSeen: [String: Double] = [:]; for index in 0..<65 { fullSeen["h\(index)"] = Double(1_000 + index) }
    let grown = MacGuardian.remember(full, handle: "h64", executable: "/x")
    guard full.count == 64, grown.count == 65, MacGuardian.pruneRemembered(grown, fullSeen, now: 1_100).0.count == 64,
          MacGuardian.pruneRemembered(grown, fullSeen, now: 1_100).0["h0"] == nil,
          MacGuardian.remember(full, handle: "h3", executable: "/y").count == 64 else {
        throw AxonError("contract_test_failed", "Remembered approval bound differs.")
    }
    do { _ = try MacFenceState("active|broken|NaN|"); throw AxonError("contract_test_failed", "Malformed state accepted.") }
    catch let error as AxonError { if error.code == "contract_test_failed" { throw error } }
    for invalid in ["active|fixture|999|", "active|fixture|999||0", "active|fixture|999||invalid"] {
        do { _ = try MacFenceState(invalid); throw AxonError("contract_test_failed", "Unbounded active state accepted.") }
        catch let error as AxonError { if error.code == "contract_test_failed" { throw error } }
    }
    let a = try macFingerprint("click", ["index": 1, "__session": "one"], "Button")
    let b = try macFingerprint("click", ["__session": "two", "index": 1], "Button")
    let c = try macFingerprint("click", ["index": 2], "Button")
    guard a == b, a != c, MacFence.sensitive("click", ["__risk":"routine"], label: "Delete file"),
          MacFence.sensitive("click", ["__risk":"routine"], label: "de\u{200D}lete file"),
          MacFence.sensitive("click", ["__risk":"routine"], label: "  \u{200D}"),
          MacFence.sensitive("drag", ["__risk":"routine"], label: ""),
          !MacFence.sensitive("move", ["__risk":"routine"], label: ""),
          !MacFence.sensitive("click", ["__risk":"routine"], label: "Open settings Button"),
          try macProcessStart(getpid()) == macProcessStart(getpid()) else { throw AxonError("contract_test_failed", "Approval fingerprint or classification differs.") }
    // The shared key rule (control-contract.json) through ICU, as JS reads it
    // (tests/sensitive-keys.test.mjs): Cmd/Ctrl plus exactly S, V or X asks.
    for keys in ["ctrl+s", "cmd+v", "command+x", "ctrl+shift+s", "shift+ctrl+v", "cmd+shift+s", "ctrl+alt+v", "enter", "ctrl+s ctrl+v"]
    where !MacFence.sensitive("key", ["__risk": "routine", "keys": keys], label: keys) {
        throw AxonError("contract_test_failed", "Key chord \(keys) must ask.")
    }
    for keys in ["ctrl+shift+n", "ctrl+shift+t", "cmd+shift+4", "ctrl+space", "cmd+a", "ctrl+shift+esc", "shift+tab"]
    where MacFence.sensitive("key", ["__risk": "routine", "keys": keys], label: keys) {
        throw AxonError("contract_test_failed", "Key chord \(keys) must not ask.")
    }
    // Drags are never named, so they always ask; a click with no reachable
    // target gets no label either.
    guard try MacFence.preview(["from": [1, 1], "to": [9, 9], "point": [1, 1]]) == "",
          try MacFence.preview(["from": [1, 1], "to": [9, 9], "points": [[1, 1], [5, 5], [9, 9]]]) == "",
          try MacFence.preview(["point": [1, 1]]) == "" else {
        throw AxonError("contract_test_failed", "An unnamed pixel target received a label.")
    }
    // A stroke's hops: steps for a straight drag, about 8 pt per hop otherwise,
    // and never more than macMaxStrokeHops in total.
    guard macStrokeHops([[0, 0], [80, 0]], steps: 12) == [0, 12],
          macStrokeHops([[0, 0], [80, 0], [80, 4], [80, 900]], steps: 12) == [0, 10, 1, 40] else {
        throw AxonError("contract_test_failed", "Stroke hops differ from the Windows host.")
    }
    let longStroke = (0..<400).map { [$0 % 2 == 0 ? 0 : 1000, $0] }
    guard macStrokeHops(longStroke, steps: 12).reduce(0, +) <= macMaxStrokeHops else {
        throw AxonError("contract_test_failed", "A long stroke exceeds the hop budget.")
    }
    // Timed key bursts: the Windows shape and limits, and no held Esc,
    // modifier or Caps Lock. Parsing alone; nothing is pressed here.
    let parsed = try macParseKeyBurst("w:1200, w+a:800,none:200")
    guard parsed.count == 3, parsed[0].keys == [13], parsed[1].keys == [13, 0], parsed[2].keys.isEmpty,
          parsed.map({ $0.ms }) == [1200, 800, 200],
          (try macParseKeyBurst(Array(repeating: "w:1", count: 32).joined(separator: ","))).count == 32,
          (try macParseKeyBurst("w:9999,w:5001")).count == 2 else {
        throw AxonError("contract_test_failed", "A valid key burst was misread.")
    }
    for refused in ["esc:100", "escape:100", "cmd+w:100", "w+ctrl:100", "option+w:100", "shift+w:100", "fn:100", "capslock:100",
                    "w:100,", "w:12345", "w+:100", "w:100,a", "nokey:100", "w:9999,w:5002",
                    Array(repeating: "w:1", count: 33).joined(separator: ",")] {
        do { _ = try macParseKeyBurst(refused); throw AxonError("contract_test_failed", "A key burst that must be refused was accepted: \(refused)") }
        catch let error as AxonError { if error.code != "bad_keys" { throw error } }
    }
    // first/then: one key each, Esc allowed as a tap, chords and modifiers refused
    // (BurstTapKey), and a sensitive tap makes the whole burst sensitive.
    guard try macBurstTapKey(nil, "first") == nil, try macBurstTapKey("", "then") == nil,
          try macBurstTapKey("esc", "first") == 53, try macBurstTapKey(" Escape ", "then") == 53,
          try macBurstTapKey("p", "then") == 35, try macBurstTapKey("enter", "first") == 36,
          MacFence.sensitive("key", ["__risk": "routine", "keys": "w:500", "first": "enter"], label: ""),
          MacFence.sensitive("key", ["__risk": "routine", "keys": "w:500", "then": "Return"], label: ""),
          !MacFence.sensitive("key", ["__risk": "routine", "keys": "w:500", "first": "esc", "then": "p"], label: "") else {
        throw AxonError("contract_test_failed", "A first/then tap key is misread, or a sensitive tap passes unchecked.")
    }
    // look: LookPolicy's limits, steps that add up exactly, half to even like .NET,
    // refused by a click-tier grant (ClickTierAllows), and an input write.
    do {
        let one = try macLookSteps(dx: 40, dy: -7, ms: 0), many = try macLookSteps(dx: 40, dy: -7, ms: 100)
        let half = try macLookSteps(dx: 5, dy: 0, ms: 16)
        let contact = MacFirstContact()
        guard contact.isFirst(7, started: "a"), !contact.isFirst(7, started: "a"), contact.isFirst(7, started: "b"), contact.isFirst(8, started: "a") else {
            throw AxonError("contract_test_failed", "The first contact with an app is counted wrongly.")
        }
        // At the window's edge the pointer waits on that axis and never leaves.
        let box = CGRect(x: 100, y: 100, width: 50, height: 50)
        let moves: [[Int]] = [[120, 120, 10, -5, 130, 115], [148, 120, 10, 5, 149, 125], [101, 101, -9, -9, 100, 100], [145, 145, 90, 90, 149, 149]]
        for m in moves {
            let next: CGPoint = macLookNext(CGPoint(x: m[0], y: m[1]), m[2], m[3], box)
            if Int(next.x) == m[4], Int(next.y) == m[5] { continue }
            throw AxonError("contract_test_failed", "Look moves the pointer out of the window, or stops at its edge.")
        }
        guard one.count == 1, one[0] == (40, -7), many.count == 12,
              many.reduce(0, { $0 + $1.0 }) == 40, many.reduce(0, { $0 + $1.1 }) == -7,
              half.map({ $0.0 }) == [2, 3], try macLookSteps(dx: 0, dy: 1, ms: 2000).count == 250,
              MacTier.inputOperations.contains("look"), !MacTier.clickAllows("look", [:]), actingOps.contains("look") else {
            throw AxonError("contract_test_failed", "look steps differ from LookPolicy, or look is not treated as input.")
        }
        for (dx, dy, ms) in [(0, 0, 100), (10001, 0, 100), (0, -10001, 100), (5, 5, -1), (5, 5, 2001)] {
            do { _ = try macLookSteps(dx: dx, dy: dy, ms: ms); throw AxonError("contract_test_failed", "A look that must be refused was accepted: \(dx),\(dy),\(ms)") }
            catch let error as AxonError { if error.code != "bad_arguments" { throw error } }
        }
    }
    // at: 1 to 16 whole, rising moments within the burst; a chosen frame at the
    // burst's end is taken just before release (FrameRequest.ParseAt, Due).
    guard try macParseFrameAt(nil, totalMs: 1000) == nil, try macParseFrameAt("", totalMs: 1000) == nil,
          try macParseFrameAt("500, 1000", totalMs: 1000) == [500, 1000], try macParseFrameAt([0, 250], totalMs: 1000) == [0, 250],
          try macParseFrameAt((1...16).map { String($0 * 10) }.joined(separator: ","), totalMs: 1000)?.count == 16,
          macFrameDue(1, count: 2, totalMs: 1000, at: [500, 1000]) == 960, macFrameDue(0, count: 2, totalMs: 1000, at: [500, 1000]) == 500,
          macFrameDue(0, count: 4, totalMs: 2000, at: nil) == 500, macFrameDue(3, count: 4, totalMs: 2000, at: nil) == 1960 else {
        throw AxonError("contract_test_failed", "Chosen frame moments are misread or mistimed.")
    }
    // crop/hud: fractions inside the window; the cut frame is the crop scaled to
    // the cell width with the HUD inset, framed in white, at the bottom-right.
    guard try macParseFractions(nil, "crop") == nil, try macParseFractions([0.5, 0.5, 0.5, 0.5], "crop") == [0.5, 0.5, 0.5, 0.5],
          macCropRect(width: 200, height: 100, [0.5, 0.5, 0.5, 0.5]) == CGRect(x: 100, y: 50, width: 100, height: 50) else {
        throw AxonError("contract_test_failed", "crop or hud fractions are misread.")
    }
    for refused: Any in [[0.5, 0.5, 0.6, 0.1], [-0.1, 0, 0.5, 0.5], [0, 0, 0, 0.5], [0, 0, 0.5], "0,0,1,1", [0, 0, "x", 1]] {
        do { _ = try macParseFractions(refused, "crop"); throw AxonError("contract_test_failed", "crop fractions that must be refused were accepted: \(refused)") }
        catch let error as AxonError { if error.code != "bad_arguments" { throw error } }
    }
    do {
        // Left half red, right half blue; the crop is the right half, the HUD the left.
        let ctx = CGContext(data: nil, width: 200, height: 100, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        ctx.setFillColor(CGColor(red: 1, green: 0, blue: 0, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: 100, height: 100))
        ctx.setFillColor(CGColor(red: 0, green: 0, blue: 1, alpha: 1)); ctx.fill(CGRect(x: 100, y: 0, width: 100, height: 100))
        guard let cut = macCutFrame(ctx.makeImage()!, crop: [0.5, 0, 0.5, 1], hud: [0, 0, 0.5, 1], width: 300),
              cut.width == 300, cut.height == 300,
              let data = cut.dataProvider?.data as Data? else { throw AxonError("contract_test_failed", "A cut burst frame has the wrong size.") }
        func pixel(_ x: Int, _ yFromTop: Int) -> (UInt8, UInt8, UInt8) { let o = yFromTop * cut.bytesPerRow + x * 4; return (data[o], data[o + 1], data[o + 2]) }
        // Top-left is the blue crop; near the bottom-right corner is the red HUD inset.
        // Colour management shifts exact values (blue reads 4,51,255), so the dominant channel decides.
        let crop = pixel(10, 10), inset = pixel(300 - 4 - 10, 300 - 4 - 10)
        guard crop.2 > 200 && crop.0 < 100, inset.0 > 200 && inset.2 < 100 else {
            throw AxonError("contract_test_failed", "A cut burst frame shows the wrong part, or the HUD inset is misplaced.")
        }
    }
    for refused in ["500,400", "500,500", "1001", "a", "-5", "1.5", "500,,600", (1...17).map { String($0) }.joined(separator: ",")] {
        do { _ = try macParseFrameAt(refused, totalMs: 1000); throw AxonError("contract_test_failed", "Frame moments that must be refused were accepted: \(refused)") }
        catch let error as AxonError { if error.code != "bad_arguments" { throw error } }
    }
    for refused in ["w+a", "cmd", "shift", "w:100", "a,b", "ctrl", "capslock", "nokey"] {
        do { _ = try macBurstTapKey(refused, "first"); throw AxonError("contract_test_failed", "A first/then tap that must be refused was accepted: \(refused)") }
        catch let error as AxonError { if error.code != "bad_keys" { throw error } }
    }
    // Exercise the actual native fence in isolated project-local storage.
    // Refusals only: no fake live permission, application grant or input event.
    try MacFence.initialize()
    let pendingApproval = try MacFenceState("active|approval-fixture|\(MacFenceState.now + 100_000_000)||\(MacDeadline.now + 10_000)|0")
    // A Stop or expiry published while the local dialog was open must win:
    // the old approval cannot complete. Human input never pauses. A legacy
    // "paused" record is refused the same way.
    for changed in ["stopped||0||0|1", "paused|approval-fixture|\(pendingApproval.until)||0|1"] {
    try MacFence.write("active|approval-fixture|\(pendingApproval.until)||\(pendingApproval.bootUntil)|0")
    try MacInputLedger.withLock {
        try MacFence.withTransitionLock { try MacFence.write(changed) }
    }
    do {
        try MacFence.withApprovalFence(pendingApproval) { throw AxonError("contract_test_failed", "An old approval overwrote a pause.") }
        throw AxonError("contract_test_failed", "An old approval was accepted after a pause.")
    } catch let error as AxonError { if error.code != "approval_changed" { throw error } }
    guard try MacFence.read().state == String(changed.prefix(while: { $0 != "|" })), try MacFence.read().cleanupPending else {
        throw AxonError("contract_test_failed", "Approval completion lost native Stop/cleanup state.")
    }
    }
    // clear_stop removes only an exact confirmed marker; uncertain, unreadable,
    // linked or directory entries stay, and nothing is removed recursively.
    let clearProbe = MacFence.file + ".clear-probe-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: clearProbe + ".unconfirmed"); unlink(clearProbe); rmdir(clearProbe) }
    guard MacFence.clearConfirmedLatch(clearProbe) == .cleared,
          MacFence.clearConfirmedLatch("") == .refused("stop_persistence_failed"),
          MacFence.clearConfirmedLatch("relative/emergency.stop") == .refused("stop_persistence_failed"),
          MacFence.latchStop(clearProbe), MacFence.clearConfirmedLatch(clearProbe) == .cleared, !MacFence.latchBlocks(clearProbe) else {
        throw AxonError("contract_test_failed", "A confirmed Stop marker was not cleared exactly.")
    }
    for (contents, expected) in [("unconfirmed:abc", "guardian_stop_unconfirmed"), ("stoppedx", "stop_persistence_failed"), ("", "stop_persistence_failed")] {
        try Data(contents.utf8).write(to: URL(fileURLWithPath: clearProbe))
        guard MacFence.clearConfirmedLatch(clearProbe) == .refused(expected), MacFence.latchBlocks(clearProbe) else {
            throw AxonError("contract_test_failed", "An uncertain or invalid Stop marker was cleared.")
        }
        unlink(clearProbe)
    }
    guard MacFence.latchStop(clearProbe) else { throw AxonError("contract_test_failed", "Cannot create the clear fixture.") }
    try Data("unconfirmed:companion".utf8).write(to: URL(fileURLWithPath: clearProbe + ".unconfirmed"))
    guard MacFence.clearConfirmedLatch(clearProbe) == .refused("guardian_stop_unconfirmed"), MacFence.latchBlocks(clearProbe) else {
        throw AxonError("contract_test_failed", "A Stop with an unconfirmed companion was cleared.")
    }
    unlink(clearProbe + ".unconfirmed"); unlink(clearProbe)
    guard symlink(clearProbe + ".target", clearProbe) == 0,
          MacFence.clearConfirmedLatch(clearProbe) == .refused("stop_persistence_failed"), unlink(clearProbe) == 0,
          mkdir(clearProbe, 0o700) == 0, MacFence.clearConfirmedLatch(clearProbe) == .refused("stop_persistence_failed") else {
        throw AxonError("contract_test_failed", "A linked or directory Stop marker was cleared.")
    }
    var probeDirectory = ObjCBool(false)
    guard FileManager.default.fileExists(atPath: clearProbe, isDirectory: &probeDirectory), probeDirectory.boolValue, rmdir(clearProbe) == 0 else {
        throw AxonError("contract_test_failed", "Clearing a directory marker changed it.")
    }
    MacFence.current = ["__session": token]
    let live = "active|\(token)|\(MacFenceState.now + 10_000_000)||\(MacDeadline.now + 1000)"
    func refused(_ state: String, _ description: String) throws {
        try MacFence.write(state)
        do { try MacFence.check(); throw AxonError("contract_test_failed", "Fence accepted \(description).") }
        catch let error as AxonError { if error.code != "control_stopped" { throw error } }
    }
    for mode in ["idle", "paused", "stopped"] { try refused("\(mode)|\(token)|\(MacFenceState.now + 10_000_000)|", mode) }
    try refused("active|\(token)|1|", "expired control")
    try refused("active|another-session|\(MacFenceState.now + 10_000_000)|", "wrong session")
    try refused(live, "missing independent Stop monitor")
    try Data("stopped".utf8).write(to: URL(fileURLWithPath: MacFence.latch))
    defer { try? FileManager.default.removeItem(atPath: MacFence.latch); try? MacFence.write("idle||0|") }
    try refused(live, "latched emergency Stop")
    if !FileManager.default.fileExists(atPath: MacInputLedger.path) {
        guard !MacInputLedger.recover() else { throw AxonError("contract_test_failed","Missing input journal was accepted.") }
    }
    try MacInputLedger.save(["keys":[Int](),"buttons":[Int]()])
    guard MacInputLedger.recover() else { throw AxonError("contract_test_failed","Empty input cleanup failed.") }
    try MacInputLedger.save(["keys":[42],"buttons":[0]])
    guard !MacInputLedger.recover(location: { nil }),
          let retainedKeys = try MacInputLedger.read()["keys"] as? [Int], retainedKeys == [42],
          let retainedButtons = try MacInputLedger.read()["buttons"] as? [Int], retainedButtons == [0] else {
        throw AxonError("contract_test_failed", "Missing cursor location did not retain the complete input journal.")
    }
    try MacInputLedger.save(["keys":[Int](),"buttons":[Int]()])
    // Only test denial when the OS really reports it; do not synthesize
    // permission or post desktop events from a headless qualification run.
    if !CGPreflightPostEventAccess() {
        try MacInputLedger.save(["keys":[Int](),"buttons":[0]])
        guard !MacInputLedger.recover(), let buttons = try MacInputLedger.read()["buttons"] as? [Int], buttons == [0] else {
            throw AxonError("contract_test_failed","Denied cleanup lost the held-button journal.")
        }
        try MacInputLedger.save(["keys":[Int](),"buttons":[Int]()])
    }
    try MacInputLedger.withLock {
        guard !MacInputLedger.recover() else { throw AxonError("contract_test_failed","Concurrent input cleanup bypassed the held lock.") }
    }
    guard MacInputLedger.recover() else { throw AxonError("contract_test_failed","Input lock was not released.") }
    try macHoldContractTest()
    try macVisibleRectContractTest()
    try macOutcomeContractTest()
    try macFileDialogContractTest()
    try macScrollDeltaContractTest()
    // Exercise the kernel lock across actual native processes, including owner
    // death. The child posts no desktop events and holds the lock until killed.
    let holder = Process(), output = Pipe(), input = Pipe()
    holder.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
    holder.arguments = ["--contract-lock-holder"]
    holder.environment = ProcessInfo.processInfo.environment
    holder.standardOutput = output; holder.standardInput = input; holder.standardError = FileHandle.standardError
    try holder.run()
    defer { if holder.isRunning { holder.terminate(); holder.waitUntilExit() } }
    let ready = DispatchSemaphore(value: 0); var message: String?
    DispatchQueue.global().async { message = String(data: output.fileHandleForReading.availableData, encoding: .utf8); ready.signal() }
    guard ready.wait(timeout: .now() + 5) == .success, message?.contains("lock_held") == true else {
        throw AxonError("contract_test_failed", "Native input-lock holder did not start.")
    }
    guard !MacInputLedger.recover() else { throw AxonError("contract_test_failed", "Cleanup overlapped another process's input lock.") }
    // The hold thread's release honours another process's lock: its key-ups
    // still go out (recorded here, never posted), and the journal is left for
    // a confirmed cleanup.
    do {
        var lifted: [Int] = []
        try MacInputLedger.save(["keys": [13], "buttons": [Int]()])
        guard !MacInputLedger.releaseKeys([13], poster: { lifted.append(Int($0.getIntegerValueField(.keyboardEventKeycode))) }, canPost: { true }, probe: macHandledProbe { _, _ in false }),
              lifted == [13], (try MacInputLedger.read()["keys"] as? [Int]) == [13] else {
            throw AxonError("contract_test_failed", "A hold release ignored another process's input lock.")
        }
        try MacInputLedger.save(["keys": [Int](), "buttons": [Int]()])
    }
    guard MacWorkers.terminateBeforeRetry(holder, expectedBirth: try macProcessStart(holder.processIdentifier)) else { throw AxonError("contract_test_failed", "Lock-holder exit was not confirmed.") }
    guard MacInputLedger.recover() else { throw AxonError("contract_test_failed", "Cleanup did not recover after lock-owner death.") }
    // The guardian's worker registry must also confirm a real child has exited
    // before it can acknowledge cleanup. No desktop event is posted here.
    let worker = Process(), workerOutput = Pipe(), workerInput = Pipe()
    worker.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
    worker.arguments = ["--contract-lock-holder"]; worker.environment = ProcessInfo.processInfo.environment
    worker.standardOutput = workerOutput; worker.standardInput = workerInput; worker.standardError = FileHandle.standardError
    try worker.run()
    let workerMarker = MacFence.file + ".worker-\(worker.processIdentifier)"
    defer { if worker.isRunning { worker.terminate(); worker.waitUntilExit() }; try? FileManager.default.removeItem(atPath: workerMarker) }
    let workerReady = DispatchSemaphore(value: 0); var workerMessage: String?
    DispatchQueue.global().async { workerMessage = String(data: workerOutput.fileHandleForReading.availableData, encoding: .utf8); workerReady.signal() }
    guard workerReady.wait(timeout: .now() + 5) == .success, workerMessage?.contains("lock_held") == true else { throw AxonError("contract_test_failed", "Worker fixture did not start.") }
    let workerBirth = try macProcessStart(worker.processIdentifier)
    try Data("0.0".utf8).write(to: URL(fileURLWithPath: workerMarker), options: [.atomic]); chmod(workerMarker, 0o600)
    guard macWaitForWorkers(), worker.isRunning else { throw AxonError("contract_test_failed", "A reused PID was killed.") }
    try Data(workerBirth.utf8).write(to: URL(fileURLWithPath: workerMarker), options: [.atomic])
    guard chmod(workerMarker, 0o600) == 0, !macWaitForWorkers(), worker.isRunning else { throw AxonError("contract_test_failed", "An unresponsive worker was treated as exited or signalled.") }
    guard MacWorkers.terminateBeforeRetry(worker, expectedBirth: workerBirth) else { throw AxonError("contract_test_failed", "Fixture termination was not confirmed.") }
    try FileManager.default.removeItem(atPath: workerMarker)
    guard MacInputLedger.recover() else { throw AxonError("contract_test_failed", "Cleanup failed after confirmed worker exit.") }
    try FileManager.default.removeItem(atPath: MacFence.latch)
    try MacFence.write("active|fixture|\(MacFenceState.now + 100_000_000)||\(MacDeadline.now + 10_000)|0")
    let cooperative = Process(), cooperativeOutput = Pipe()
    cooperative.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
    cooperative.arguments = ["--contract-cooperative-worker"]; cooperative.environment = ProcessInfo.processInfo.environment
    cooperative.standardOutput = cooperativeOutput; cooperative.standardError = FileHandle.standardError
    try cooperative.run()
    let cooperativeMarker = MacFence.file + ".worker-\(cooperative.processIdentifier)"
    defer { if cooperative.isRunning { cooperative.terminate(); cooperative.waitUntilExit() }; try? FileManager.default.removeItem(atPath: cooperativeMarker) }
    let cooperativeReady = DispatchSemaphore(value: 0); var cooperativeMessage: String?
    DispatchQueue.global().async { cooperativeMessage = String(data: cooperativeOutput.fileHandleForReading.availableData, encoding: .utf8); cooperativeReady.signal() }
    guard cooperativeReady.wait(timeout: .now() + 5) == .success, cooperativeMessage?.contains("cooperative_ready") == true else { throw AxonError("contract_test_failed", "Cooperative worker did not start.") }
    try Data("stopped".utf8).write(to: URL(fileURLWithPath: MacFence.latch), options: [.atomic])
    try MacFence.write("stopped||0||0|1")
    guard macWaitForWorkers() else { throw AxonError("contract_test_failed", "Cooperative worker did not exit after Stop.") }
    cooperative.waitUntilExit(); try FileManager.default.removeItem(atPath: cooperativeMarker)
    let invalidWorker = MacFence.file + ".worker-invalid"
    try Data("invalid".utf8).write(to: URL(fileURLWithPath: invalidWorker), options: [.atomic]); chmod(invalidWorker, 0o600)
    defer { try? FileManager.default.removeItem(atPath: invalidWorker) }
    guard !macWaitForWorkers() else { throw AxonError("contract_test_failed", "Malformed worker registry was accepted.") }
    try FileManager.default.removeItem(atPath: invalidWorker)
    // Replacing the private root while its original inode is locked must not
    // let a contender acquire a different directory lock and claim cleanup.
    let root = URL(fileURLWithPath: MacFence.file).deletingLastPathComponent().path
    let backup = root + ".contract-backup"
    try MacInputLedger.withLock {
        guard rename(root, backup) == 0 else { throw AxonError("contract_test_failed", "Cannot move lock directory fixture.") }
        var replaced = false
        defer {
            if replaced { _ = rmdir(root) }
            _ = rename(backup, root)
        }
        guard mkdir(root, 0o700) == 0 else { throw AxonError("contract_test_failed", "Cannot replace lock directory fixture.") }
        replaced = true
        guard !MacInputLedger.recover() else { throw AxonError("contract_test_failed", "Cleanup accepted a replaced lock directory.") }
    }
    guard MacInputLedger.recover() else { throw AxonError("contract_test_failed", "Restored lock directory is unavailable.") }
    try Data("invalid journal".utf8).write(to:URL(fileURLWithPath:MacInputLedger.path))
    guard !MacInputLedger.recover() else { throw AxonError("contract_test_failed","Malformed input journal was accepted.") }
    try MacInputLedger.save(["keys":[Int](),"buttons":[Int]()])
    // Shared motion curves and the access prompt's layout (pure; no window).
    guard MacDesign.easeOut(0) == 0, MacDesign.easeOut(1) == 1, abs(MacDesign.easeOut(0.5) - 0.966) < 0.005,
          MacDesign.easeInOut(0) == 0, MacDesign.easeInOut(1) == 1, abs(MacDesign.easeInOut(0.5) - 0.596) < 0.005,
          MacDesign.easeInOut(0.25) < 0.1, MacDesign.easeOut(.nan) == 0,
          stride(from: 0.0, through: 1.0, by: 0.05).allSatisfy({ MacDesign.easeOut($0) <= MacDesign.easeOut(min(1, $0 + 0.05)) + 1e-9 }) else {
        throw AxonError("contract_test_failed", "Shared easing curves differ.")
    }
    let promptScreen = NSRect(x: 0, y: 0, width: 1440, height: 900), promptCard = NSSize(width: 496, height: 200)
    let barHigh = NSRect(x: 520, y: 840, width: 400, height: 44), barLow = NSRect(x: 520, y: 40, width: 400, height: 44)
    let under = MacPromptCardView.placement(card: promptCard, bar: barHigh, screen: promptScreen)
    let over = MacPromptCardView.placement(card: promptCard, bar: barLow, screen: promptScreen)
    let middle = MacPromptCardView.placement(card: promptCard, bar: nil, screen: promptScreen)
    let corner = MacPromptCardView.placement(card: promptCard, bar: NSRect(x: 1400, y: 850, width: 40, height: 44), screen: promptScreen)
    guard under.maxY == barHigh.minY - 8, under.midX == barHigh.midX,
          over.minY == barLow.maxY + 8, over.midX == barLow.midX,
          middle.midX == promptScreen.midX, middle.midY == promptScreen.midY,
          corner.maxX == promptScreen.maxX - 12, promptScreen.insetBy(dx: 12, dy: 12).contains(corner) else {
        throw AxonError("contract_test_failed", "Access prompt placement differs.")
    }
    let shortCard = MacPromptCardView(message: "Allow this application for this session?\n\nCalculator", fallback: "x")
    let longCard = MacPromptCardView(message: "Type in TextEdit:\n\n" + String(repeating: "A long request line that wraps.\n", count: 80), fallback: "x")
    let untitled = MacPromptCardView(message: String(repeating: "no newline ", count: 20), fallback: "Allow one sensitive action?")
    // App rows (card:1): only the enforced tiers have a row, the heading names
    // the host, and long details scroll under the row instead of growing the card.
    guard let fullRow = MacPromptApp.make(tier: "full", name: "TextEdit", conversation: true),
          let clickRow = MacPromptApp.make(tier: "click", name: "Terminal", conversation: false),
          fullRow.level == 2, fullRow.tag == "Full control", fullRow.sentence == "Can see, click and type", fullRow.sub == "Until you start a new conversation",
          clickRow.level == 1, clickRow.tag == "Click only", clickRow.sentence == "Can see and click. Cannot type", clickRow.sub == "For this task",
          MacPromptApp.make(tier: "routine", name: "TextEdit", conversation: true) == nil,
          MacPromptApp.make(tier: "full", name: "", conversation: true) == nil,
          MacPromptApp.appName("/System/Applications/TextEdit.app/Contents/MacOS/TextEdit") == "TextEdit",
          MacPromptApp.appName("/usr/bin/some-tool") == "some-tool" else {
        throw AxonError("contract_test_failed", "App row tiers, words or names differ from Windows.")
    }
    let rowCard = MacPromptCardView(app: fullRow, host: "Antigravity", details: "/Applications/X.app/Contents/MacOS/X\nPID 9\n\nTask: t")
    let unnamedHost = MacPromptCardView(app: clickRow, host: "", details: "x")
    let longRow = MacPromptCardView(app: fullRow, host: "Antigravity", details: String(repeating: "A long task line that wraps.\n", count: 80))
    guard rowCard.title == "Allow Antigravity to use this app?", unnamedHost.title == "Allow the agent to use this app?",
          let rowBody = rowCard.content as? MacPromptAppBody, let longBody = longRow.content as? MacPromptAppBody,
          !rowCard.bodyScrolls, longRow.bodyScrolls,
          rowBody.details.frame.minY == MacPromptAppBody.header, rowBody.tagRect.maxX <= rowBody.rowRect.maxX - 12,
          longBody.frame.height == MacPromptAppBody.header + MacDesign.promptBodyMost, longBody.details.hasVerticalScroller,
          rowCard.card.height > shortCard.card.height else {
        throw AxonError("contract_test_failed", "App row card layout differs.")
    }
    // The approved window may be an app's own alert above layer 0 (found on
    // Preview's "couldn't be opened" alert): it is the target, not a popup.
    let at = CGPoint(x: 50, y: 50), box = CGRect(x: 0, y: 0, width: 100, height: 100)
    let glowRow = MacStackRow(number: 1, owner: 9, ownerName: "Computer Use", layer: 25, alpha: 1, bounds: box, own: true)
    let alertRow = MacStackRow(number: 2, owner: 7, ownerName: "Preview", layer: 8, alpha: 1, bounds: box, own: false)
    let behind = MacStackRow(number: 3, owner: 5, ownerName: "Claude", layer: 0, alpha: 1, bounds: box, own: false)
    let menuRow = MacStackRow(number: 4, owner: 7, ownerName: "Preview", layer: 101, alpha: 1, bounds: box, own: false)
    let docWindow = MacStackRow(number: 5, owner: 7, ownerName: "Preview", layer: 0, alpha: 1, bounds: box, own: false)
    guard macTopWindowVerdict([glowRow, alertRow, behind], point: at, expected: 2, pid: 7) == .target,
          macTopWindowVerdict([menuRow, docWindow], point: at, expected: 5, pid: 7) == .target,
          macTopWindowVerdict([behind, docWindow], point: at, expected: 5, pid: 7) == .covered,
          macTopWindowVerdict([glowRow], point: at, expected: 5, pid: 7) == .none else {
        throw AxonError("contract_test_failed", "Occlusion check refuses an app's own alert or lets a covering window through.")
    }
    // #161: MenuBarAgent's full-display layer passes through; anything less does not.
    let display = CGRect(x: 0, y: 0, width: 100, height: 100), agent = "/System/Library/CoreServices/MenuBarAgent.app/Contents/MacOS/MenuBarAgent"
    let overlay = MacStackRow(number: 6, owner: 4, ownerName: "MenuBarAgent", layer: 26, alpha: 1, bounds: display, own: false, passThrough: true)
    guard macIsPassThroughOverlay(ownerName: "MenuBarAgent", ownerPath: agent, layer: 26, bounds: display, displays: [display]),
          !macIsPassThroughOverlay(ownerName: "MenuBarAgent", ownerPath: agent, layer: 26, bounds: CGRect(x: 0, y: 0, width: 100, height: 40), displays: [display]),
          !macIsPassThroughOverlay(ownerName: "MenuBarAgent", ownerPath: "/Applications/MenuBarAgent.app/Contents/MacOS/MenuBarAgent", layer: 26, bounds: display, displays: [display]),
          !macIsPassThroughOverlay(ownerName: "MenuBarAgent", ownerPath: agent, layer: 0, bounds: display, displays: [display]),
          !macIsPassThroughOverlay(ownerName: "Notification Center", ownerPath: "/System/Library/CoreServices/NotificationCenter.app/Contents/MacOS/NotificationCenter", layer: 26, bounds: display, displays: [display]),
          macTopWindowVerdict([overlay, docWindow], point: at, expected: 5, pid: 7) == .target,
          macTopWindowVerdict([overlay, behind, docWindow], point: at, expected: 5, pid: 7) == .covered else {
        throw AxonError("contract_test_failed", "The MenuBarAgent overlay rule passes the wrong windows.")
    }
    // Notification Center's full-display layer is looked through only where the
    // system-wide hit lands in the target; a banner under the point still covers.
    let notice = MacStackRow(number: 8, owner: 9, ownerName: "Notification Center", layer: 21, alpha: 1, bounds: display, own: false, notificationLayer: true)
    let banner = MacStackRow(number: 10, owner: 9, ownerName: "Notification Center", layer: 21, alpha: 1, bounds: CGRect(x: 40, y: 40, width: 30, height: 20), own: false)
    guard macIsNotificationLayer(ownerPath: macNotificationCenterPath, layer: 21, bounds: display, displays: [display]),
          !macIsNotificationLayer(ownerPath: macNotificationCenterPath, layer: 21, bounds: CGRect(x: 40, y: 40, width: 30, height: 20), displays: [display]),
          !macIsNotificationLayer(ownerPath: macNotificationCenterPath, layer: 0, bounds: display, displays: [display]),
          !macIsNotificationLayer(ownerPath: "/Applications/NotificationCenter.app/Contents/MacOS/NotificationCenter", layer: 21, bounds: display, displays: [display]),
          macTopWindowVerdict([notice, docWindow], point: at, expected: 5, pid: 7) == .covered,
          macTopWindowVerdict(macLookThroughNotifications([notice, docWindow], point: at) { true }, point: at, expected: 5, pid: 7) == .target,
          macTopWindowVerdict(macLookThroughNotifications([notice, docWindow], point: at) { false }, point: at, expected: 5, pid: 7) == .covered,
          macTopWindowVerdict(macLookThroughNotifications([notice, behind, docWindow], point: at) { true }, point: at, expected: 5, pid: 7) == .covered,
          macTopWindowVerdict(macLookThroughNotifications([banner, notice, docWindow], point: at) { true }, point: at, expected: 5, pid: 7) == .covered,
          macStrokeVerdict([notice, docWindow], point: at, window: 5, pid: 7, hitIsTarget: { true }) == .target,
          macStrokeVerdict([notice, docWindow], point: at, window: 5, pid: 7, hitIsTarget: { false }) == .covered,
          macStrokeVerdict([banner, notice, docWindow], point: at, window: 5, pid: 7, hitIsTarget: { true }) == .covered else {
        throw AxonError("contract_test_failed", "Notification Center's full-display layer is looked through without a hit in the target, or a banner passes.")
    }
    // #200: the Dock is known by its executable, whatever its localized owner name.
    let dockLayer = MacStackRow(number: 7, owner: 3, ownerName: "程序坞", layer: 20, alpha: 1, bounds: display, own: false, lookThrough: true)
    guard macIsLookThroughSystem(ownerName: "程序坞", ownerPath: macDockPath),
          macIsLookThroughSystem(ownerName: "Dock", ownerPath: macDockPath),
          !macIsLookThroughSystem(ownerName: "Dock", ownerPath: "/Applications/Dock.app/Contents/MacOS/Dock"),
          !macIsLookThroughSystem(ownerName: "Dock", ownerPath: nil),
          macTopWindowVerdict([dockLayer, docWindow], point: at, expected: 5, pid: 7) == .target,
          macTopWindowVerdict([dockLayer, behind, docWindow], point: at, expected: 5, pid: 7) == .covered else {
        throw AxonError("contract_test_failed", "The Dock is looked through by its owner name, or another app passes as the Dock.")
    }
    let cardPanel = MacAccessPrompt.makePanel(NSRect(x: 0, y: 0, width: 100, height: 100))
    guard !cardPanel.hidesOnDeactivate, cardPanel.sharingType == .none, cardPanel.level == .modalPanel,
          cardPanel.collectionBehavior.contains(.canJoinAllSpaces), cardPanel.collectionBehavior.contains(.fullScreenAuxiliary) else {
        throw AxonError("contract_test_failed", "The access card could hide while the helper is inactive, or be captured.")
    }
    guard shortCard.title == "Allow this application for this session?", !shortCard.bodyScrolls, shortCard.body.string == "Calculator",
          longCard.bodyScrolls, longCard.scroll.frame.height == MacDesign.promptBodyMost, longCard.body.frame.height > MacDesign.promptBodyMost,
          longCard.body.string.components(separatedBy: "\n").count == 80,
          untitled.title == "Allow one sensitive action?", untitled.body.string.hasPrefix("no newline"),
          shortCard.card.width == MacDesign.promptWidth, shortCard.deny.keyEquivalent.isEmpty,
          shortCard.deny.nextKeyView === shortCard.allow,
          shortCard.allow.frame.maxX + MacDesign.promptButtonGap - 2 * MacDesign.promptRing <= shortCard.deny.frame.minX + 0.001 else {
        throw AxonError("contract_test_failed", "Access prompt content or layout differs.")
    }
    // The live countdown (DesktopVisuals.cs PromptCountdown): same words, never
    // negative, and a counting card lays out exactly like a still one, with the
    // longest number on one line beside the buttons.
    let counting = MacPromptCardView(message: "Allow this application for this session?\n\nCalculator", fallback: "x")
    counting.secondsLeft = 5
    let widest = NSAttributedString(string: MacDesign.promptCountdown(90), attributes: [.font: MacDesign.promptNoteFont]).size().width
    guard MacDesign.promptCountdown(90) == "Denied automatically in 90 s", MacDesign.promptCountdown(1) == "Denied automatically in 1 s",
          MacDesign.promptCountdown(0) == "Denied automatically in 0 s", MacDesign.promptCountdown(-3) == "Denied automatically in 0 s",
          counting.card == shortCard.card, counting.frame == shortCard.frame, counting.allow.frame == shortCard.allow.frame,
          widest <= counting.noteWidth, shortCard.secondsLeft == -1 else {
        throw AxonError("contract_test_failed", "The access card countdown differs from Windows or moves the card's layout.")
    }
    // record_human is Windows-only: the Mac host refuses it as an unknown operation, without side effects.
    do { _ = try dispatchOp("record_human", [:]); throw AxonError("contract_test_failed", "The Mac host accepted record_human.") }
    catch let error as AxonError where error.code == "unknown_op" {}
    // The window glow's maths (pure; nothing is shown).
    let glowWindow = CGRect(x: 46, y: 46, width: 300, height: 200)
    guard MacGlowShape.alpha(0) > 0.8, MacGlowShape.alpha(MacGlowShape.reach) == 0, MacGlowShape.alpha(-MacGlowShape.lip * 1.6) == 0, MacGlowShape.alpha(-MacGlowShape.lip) < 0.05,
          MacGlowShape.alpha(10) < MacGlowShape.alpha(5), MacGlowShape.alpha(5) < MacGlowShape.alpha(0),
          abs(MacGlowShape.distance(46, 146, glowWindow, 10)) < 0.001, MacGlowShape.distance(0, 146, glowWindow, 10) == 46,
          MacGlowShape.distance(196, 146, glowWindow, 10) < -50,
          MacGlowShape.distance(36, 36, glowWindow, 10) > hypot(10, 10) else {
        throw AxonError("contract_test_failed", "Glow falloff or rounded-edge distance differs.")
    }
    // A full-screen window has no outside: its edges are lit inside, from the
    // edge inward, and its middle stays clear.
    let fullWindow = CGRect(x: 0, y: 0, width: 400, height: 300)
    let allInside = MacGlowShape.inside(window: fullWindow, screen: fullWindow)
    guard allInside == MacGlowShape.Inside(left: true, right: true, bottom: true, top: true),
          MacGlowShape.inside(window: CGRect(x: 100, y: 100, width: 200, height: 100), screen: fullWindow) == MacGlowShape.Inside(),
          let fullMask = MacGlowShape.mask(size: fullWindow.size, window: fullWindow, inside: allInside),
          let fullData = fullMask.dataProvider?.data, let fullBytes = CFDataGetBytePtr(fullData),
          fullBytes[150 * fullMask.bytesPerRow + 2] > 150, fullBytes[150 * fullMask.bytesPerRow + 200] == 0,
          fullBytes[150 * fullMask.bytesPerRow + 30] < fullBytes[150 * fullMask.bytesPerRow + 2],
          MacGlowShape.alpha(30, spread: 0.35) < MacGlowShape.alpha(30) else {
        throw AxonError("contract_test_failed", "Full-screen edges are not lit inside, or the entrance band does not widen.")
    }
    // The glow reaches past a window at the top of the screen; AppKit must not
    // push its panel down under the menu bar, or the band shifts off its window.
    if let screen = NSScreen.main {
        let reach = NSRect(x: screen.frame.minX + 40, y: screen.frame.maxY - 300, width: 400, height: 346)
        let probe = MacGlowPanel(contentRect: reach, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        probe.level = .normal; probe.alphaValue = 0; probe.ignoresMouseEvents = true
        probe.setFrame(reach, display: false); probe.orderFrontRegardless(); probe.setFrame(reach, display: false)
        let kept = probe.frame; probe.orderOut(nil)
        guard kept == reach else { throw AxonError("contract_test_failed", "The glow panel was moved off its window's frame.") }
    }
    guard let glowMask = MacGlowShape.mask(size: CGSize(width: 392, height: 292), window: glowWindow),
          let glowBytes = glowMask.dataProvider?.data as Data?, glowMask.width == 392, glowMask.height == 292 else {
        throw AxonError("contract_test_failed", "Glow mask was not produced.")
    }
    func glowAlpha(_ x: Int, _ y: Int) -> UInt8 { glowBytes[(glowMask.height - 1 - y) * glowMask.bytesPerRow + x] }
    // Transparent centre and outer corner, a lit edge, and no hard step outward.
    guard glowAlpha(196, 146) == 0, glowAlpha(0, 0) <= 1, glowAlpha(46, 146) > 180,
          // Outward from the edge (the peak sits on the window's edge) it only falls.
          (1..<40).allSatisfy({ Int(glowAlpha(46 - $0, 146)) >= Int(glowAlpha(45 - $0, 146)) - 1 }), glowAlpha(0, 146) == 0, glowAlpha(2, 146) <= 1,
          (0..<40).allSatisfy({ abs(Int(glowAlpha(45 - $0, 146)) - Int(glowAlpha(46 - $0, 146))) <= 24 }) else {
        throw AxonError("contract_test_failed", "Glow mask has a hard edge, a lit centre or a visible rectangle.")
    }
    let glowList: [[String: Any]] = [
        [kCGWindowOwnerPID as String: NSNumber(value: 70), kCGWindowLayer as String: NSNumber(value: 0), kCGWindowNumber as String: NSNumber(value: 11),
         kCGWindowBounds as String: ["X": 100, "Y": 100, "Width": 800, "Height": 600]],
        [kCGWindowOwnerPID as String: NSNumber(value: 70), kCGWindowLayer as String: NSNumber(value: 0), kCGWindowNumber as String: NSNumber(value: 12),
         kCGWindowBounds as String: ["X": 300, "Y": 200, "Width": 400, "Height": 300]],
        [kCGWindowOwnerPID as String: NSNumber(value: 71), kCGWindowLayer as String: NSNumber(value: 0), kCGWindowNumber as String: NSNumber(value: 13),
         kCGWindowBounds as String: ["X": 100, "Y": 100, "Width": 800, "Height": 600]],
        [kCGWindowOwnerPID as String: NSNumber(value: 70), kCGWindowLayer as String: NSNumber(value: 25), kCGWindowNumber as String: NSNumber(value: 14),
         kCGWindowBounds as String: ["X": 300, "Y": 200, "Width": 400, "Height": 300]],
    ]
    guard MacWindowGlow.matchWindow(pid: 70, rect: CGRect(x: 301, y: 199, width: 400, height: 301), list: glowList)?.0 == 12,
          MacWindowGlow.matchWindow(pid: 70, rect: CGRect(x: 100, y: 100, width: 800, height: 600), list: glowList)?.0 == 11,
          MacWindowGlow.matchWindow(pid: 72, rect: CGRect(x: 100, y: 100, width: 800, height: 600), list: glowList) == nil,
          MacWindowGlow.matchWindow(pid: 70, rect: CGRect(x: 600, y: 600, width: 100, height: 100), list: glowList) == nil else {
        throw AxonError("contract_test_failed", "Glow window matching differs.")
    }
    guard MacWindowGlow.appKit(CGPoint(x: 120, y: 100), primaryHeight: 900) == CGPoint(x: 120, y: 800),
          MacWindowGlow.appKit(CGRect(x: 10, y: 20, width: 300, height: 200), primaryHeight: 900) == CGRect(x: 10, y: 680, width: 300, height: 200) else {
        throw AxonError("contract_test_failed", "Glow coordinate conversion differs.")
    }
    guard MacGlowLevel.soft.gain < MacGlowLevel.medium.gain, MacGlowLevel.medium.gain < MacGlowLevel.bright.gain,
          MacGlowLevel(rawValue: "soft") == .soft, MacGlowLevel(rawValue: "loud") == nil else {
        throw AxonError("contract_test_failed", "Glow brightness levels differ.")
    }
    // Bar placement: docks, clamp, settle and avoidance (pure; AppKit coordinates).
    let barWork = CGRect(x: 0, y: 0, width: 1440, height: 875), barSize = MacVisuals.barSize
    guard MacBarPlacement.dockOrigin("top-centre", size: barSize, work: barWork) == CGPoint(x: 500, y: 809),
          MacBarPlacement.dockOrigin("bottom-left", size: barSize, work: barWork) == CGPoint(x: 12, y: 18),
          MacBarPlacement.dockOrigin("top-right", size: barSize, work: barWork) == CGPoint(x: 988, y: 809),
          MacBarPlacement.dockOrigin("middle", size: barSize, work: barWork) == nil,
          MacBarPlacement.clamp(CGPoint(x: -500, y: 5000), size: barSize, work: barWork) == CGPoint(x: 12, y: 815),
          MacBarPlacement.settle(CGPoint(x: 510, y: 803), size: barSize, work: barWork).dock == "top-centre",
          MacBarPlacement.settle(CGPoint(x: 510, y: 803), size: barSize, work: barWork).origin == CGPoint(x: 500, y: 809),
          MacBarPlacement.settle(CGPoint(x: 530, y: 803), size: barSize, work: barWork).dock == "free",
          MacBarPlacement.settle(CGPoint(x: 700, y: 400), size: barSize, work: barWork).dock == "free" else {
        throw AxonError("contract_test_failed", "Bar docks, clamp or snapping differ.")
    }
    let freeLanding = MacBarPlacement.settle(CGPoint(x: 700, y: 400), size: barSize, work: barWork)
    let freeHome = MacBarPlacement.home(dock: "free", fraction: freeLanding.fraction, size: barSize, work: barWork)
    guard abs(freeHome.x - 700) < 0.5, abs(freeHome.y - 400) < 0.5,
          MacBarPlacement.home(dock: "free", fraction: CGPoint(x: 9, y: -9), size: barSize, work: barWork) == CGPoint(x: 988, y: 815),
          MacBarPlacement.home(dock: "bottom-centre", fraction: .zero, size: barSize, work: barWork) == CGPoint(x: 500, y: 18) else {
        throw AxonError("contract_test_failed", "Bar home from a free fraction differs.")
    }
    let barAtTop = CGRect(origin: CGPoint(x: 500, y: 809), size: barSize)
    guard MacBarPlacement.avoid(hud: barAtTop, target: CGRect(x: 100, y: 100, width: 10, height: 10), work: barWork) == barAtTop,
          MacBarPlacement.avoid(hud: barAtTop, target: CGRect(x: 700, y: 830, width: 4, height: 4), work: barWork)?.minY == 815,
          MacBarPlacement.avoid(hud: barAtTop, target: CGRect(x: 700, y: 830, width: 4, height: 4), work: barWork)?.minX == 12,
          MacBarPlacement.avoid(hud: barAtTop, target: CGRect(x: 100, y: 830, width: 700, height: 4), work: barWork)?.minX == 988,
          MacBarPlacement.avoid(hud: barAtTop, target: CGRect(x: 0, y: 0, width: 1440, height: 875), work: barWork) == nil,
          MacBarPlacement.avoid(hud: barAtTop, target: CGRect(x: 700, y: 830, width: 0, height: 4), work: barWork) == nil else {
        throw AxonError("contract_test_failed", "Bar avoidance differs from WindowGeometry.AvoidHud.")
    }
    emit(["ok": true, "control_contract": 1, "checks": ["shared state codec", "own HUD chrome excluded from occlusion", "an app's own alert above layer 0 is a valid target", "typed characters carry text without modifiers", "saved approvals expire and are capped", "malformed state refusal", "canonical approval fingerprint", "sensitive action classification", "kernel process birth identity", "native idle/paused/stopped/expired/session/monitor/Stop refusals", "empty cleanup and malformed input-journal refusal", "held keys between calls: kept by cleanup, every release path ends the hold once", "official Phosphor resource rendering", "bar words, states and geometry; menu layout, page timing; drag band and spring", "capture visibility and dismissal lifecycle", "access tier enforcement for target and frontmost app", "conversation-scoped remembered approvals", "confirmed-only Stop clearing", "approval completion fenced by Stop and legacy pause", "shared motion curves", "access prompt layout and placement", "access card stays visible when the helper is inactive", "window glow falloff, mask, matching and levels", "glow lit inside on full-screen edges, entrance widens, panel never moved under the menu bar", "bar docks, drag landing and avoidance", "shared Cmd/Ctrl key rule through ICU", "pixel drags and unreachable click targets stay unnamed", "indexed clicks only where the control shows", "a refusal before the action keeps its code; a partly sent one never claims nothing was sent", "file pickers: exact folder chain and name, refusals before input", "panes scroll a control into view", "polyline stroke hops match Windows", "app rows: tiers, words, heading and scrolling details"], "hud_icon_assets": iconAssets, "hud_material": "ink_surface", "desktop_input_sent": false])
}

func macMoveCursor(_ point: CGPoint, _ args: [String: Any]) throws -> [String: Any] {
    try macCheckTargetPoint(point, args)
    let from = CGEvent(source: nil)?.location ?? point
    let distance = hypot(point.x - from.x, point.y - from.y)
    let duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion || distance < 3 ? 0 : max(120, min(600, 100 + 10 * sqrt(distance)))
    let start = ProcessInfo.processInfo.systemUptime; var frames = 0
    while duration > 0 && (ProcessInfo.processInfo.systemUptime - start) * 1000 < duration {
        try MacFence.check()
        let t = min(1, (ProcessInfo.processInfo.systemUptime - start) * 1000 / duration)
        let eased = t*t*t*(10+t*(-15+6*t))
        let p = CGPoint(x: from.x + (point.x-from.x)*eased, y: from.y + (point.y-from.y)*eased)
        // Travel may cross display gaps without emitting input there. The end
        // point and every button transition still require exact display/window ownership.
        if !macDisplayRects().contains(where: { $0.contains(p) }) { Thread.sleep(forTimeInterval: 0.016); continue }
        try post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
        frames += 1; Thread.sleep(forTimeInterval: 0.016)
    }
    try macCheckTargetPoint(point, args)
    try post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left))
    return ["frames": frames + 1, "duration_ms": Int(duration), "animated": duration > 0]
}

// How far to move a pane, in points, so that an element shows in it: 0 when it
// already does. An element larger than the pane is shown from its start.
func macScrollDelta(itemStart: Double, itemLength: Double, viewStart: Double, viewLength: Double, margin: Double = 8) -> Double {
    let room = max(0, min(margin, (viewLength - itemLength) / 2)), start = itemStart - viewStart, end = start + itemLength
    if start >= 0 && end <= viewLength { return 0 }
    if itemLength >= viewLength || start < 0 { return start - room }
    return end - viewLength + room
}
// Brings a control into view by setting the scroll bars of the panes around it
// through accessibility, for controls with no AXScrollToVisible (ordinary
// AppKit buttons). No pointer and no wheel event is used, and the control's own
// rectangle, read again after each step, decides whether it worked.
func macScrollPanesTo(_ element: AXUIElement) throws -> [String: Any] {
    var panes: [AXUIElement] = [], cursor = axAttr(element, kAXParentAttribute as String)
    for _ in 0..<256 {
        guard let raw = cursor, CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
        let node = raw as! AXUIElement, role = axString(node, kAXRoleAttribute as String) ?? ""
        if role == "AXScrollArea" { panes.append(node) }
        if macEndsClipping(role) { break } // a popover item never moves the page behind it
        cursor = axAttr(node, kAXParentAttribute as String)
    }
    var moved = false
    func settle(_ pane: AXUIElement, vertical: Bool) throws {
        for _ in 0..<12 {
            guard let item = axRect(element), let view = axRect(pane) else { return }
            let axis = vertical ? 1 : 0
            let delta = macScrollDelta(itemStart: Double(item[axis]), itemLength: Double(item[axis + 2]), viewStart: Double(view[axis]), viewLength: Double(view[axis + 2]))
            if abs(delta) < 1 { return }
            guard let raw = axAttr(pane, (vertical ? kAXVerticalScrollBarAttribute : kAXHorizontalScrollBarAttribute) as String), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return }
            let bar = raw as! AXUIElement
            var settable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(bar, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue,
                  let value = (axAttr(bar, kAXValueAttribute as String) as? NSNumber)?.doubleValue else { return }
            // The bar runs 0 to 1 over what the pane hides. The document's length
            // gives the step; without it a small step is taken and measured.
            let document = (axAttr(pane, kAXContentsAttribute as String) as? [AXUIElement])?.compactMap { axRect($0) }.map { Double($0[axis + 2]) }.max() ?? 0
            let hidden = document - Double(view[axis + 2])
            let next = min(1, max(0, value + (hidden > 1 ? delta / hidden : (delta > 0 ? 0.1 : -0.1))))
            if abs(next - value) < 0.00001 { return }
            try MacFence.dispatched()
            guard AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, next as CFNumber) == .success else { return }
            moved = true
            Thread.sleep(forTimeInterval: 0.06)
        }
    }
    // The innermost pane first; an outer pane then shows the inner one's part.
    for pane in panes { try settle(pane, vertical: true); try settle(pane, vertical: false) }
    guard let full = axRect(element), let shown = macVisibleRect(full, clips: macClipRects(element)),
          shown[2] * 2 >= min(full[2], 40), shown[3] * 2 >= min(full[3], 20) else {
        throw AxonError(moved ? "no_click_point" : "unsupported_action", moved ? "The pane around this control moved, but the control still does not show." : "This control cannot be scrolled into view by itself. No scroll was sent.",
                        "Scroll the pane that holds it instead: run scroll with that pane's index (a Pane, List, Table or Tree around it) and amount -5 to go down or 5 to go up, observe, and repeat until it shows.",
                        details: moved ? ["scrolled": true] : nil)
    }
    return ["method": moved ? "ax_scroll_bar" : "already_visible", "visible_rect": shown]
}
func macScrollDeltaContractTest() throws {
    func fail(_ message: String) -> AxonError { AxonError("contract_test_failed", message) }
    func d(_ s: Double, _ l: Double) -> Double { macScrollDelta(itemStart: s, itemLength: l, viewStart: 100, viewLength: 200) }
    guard d(120, 30) == 0, d(100, 200) == 0 else { throw fail("A control in view asked for a scroll.") }
    guard d(400, 30) == 138, d(290, 30) == 28, d(50, 30) == -58 else { throw fail("The distance to a control out of view is wrong.") }
    guard d(400, 500) == 300 else { throw fail("A control taller than its pane is not shown from its start.") }
}

func macScroll(_ args: [String:Any]) throws -> [String:Any] {
    try macBringToFront(args)
    let point: CGPoint
    if let pixels = pair(args["point"]) { point = CGPoint(x:pixels[0],y:pixels[1]) }
    else {
        let (element, _) = try snapshotElement(args)
        if bool(args["into_view"],false) {
            guard axActions(element).contains("AXScrollToVisible") else { return try macScrollPanesTo(element) }
            try MacFence.dispatched()
            guard AXUIElementPerformAction(element,"AXScrollToVisible" as CFString) == .success else { throw AxonError("input_outcome_unknown","The provider did not confirm scrolling. Observe before continuing.") }
            return ["method":"ax_scroll_to_visible"]
        }
        guard axRect(element) != nil else { throw AxonError("no_click_point","The observed scroll target has no rectangle.") }
        guard let shown = macVisibleCentre(element) else { throw AxonError("no_click_point","That control is scrolled out of view, so the wheel would turn over something else. No scroll was sent.","Scroll the pane around it instead, or use into_view where the control supports it.") }
        point = shown
    }
    _ = try macMoveCursor(point,args)
    try macCheckTargetPoint(point,args)
    let amount=Int32(int(args["amount"],-3)), horizontal=bool(args["horizontal"],false)
    try post(CGEvent(scrollWheelEvent2Source:nil,units:.line,wheelCount:2,wheel1:horizontal ? 0 : amount,wheel2:horizontal ? amount : 0,wheel3:0))
    return ["method":"wheel","delta":amount]
}

func macElementInWindow(_ element: AXUIElement, _ window: AXUIElement) -> Bool {
    if CFEqual(element, window) { return true }
    if let winAttr = axAttr(element, kAXWindowAttribute as String),
       CFGetTypeID(winAttr) == AXUIElementGetTypeID(),
       CFEqual(winAttr, window) {
        return true
    }
    var cursor: AXUIElement? = element
    for _ in 0..<256 {
        guard let node = cursor else { break }
        if CFEqual(node, window) { return true }
        if let parent = axAttr(node, kAXParentAttribute as String), CFGetTypeID(parent) == AXUIElementGetTypeID() {
            cursor = (parent as! AXUIElement)
        } else {
            break
        }
    }
    return false
}

func macEnsureTyping(_ args: [String: Any]) throws {
    let (window, pid, _, _) = try resolveWindow(args)
    guard !IsSecureEventInputEnabled(), macFrontmostPid() == pid else {
        throw AxonError("focus_changed", "Keyboard input requires the foreground approved app and nonsecure input.")
    }
    macEnableWebAccessibility(pid)
    let axApp = AXUIElementCreateApplication(pid)
    var requestedTarget: AXUIElement? = nil
    if args["index"] != nil {
        let (target, _) = try snapshotElement(args)
        requestedTarget = target
        try MacFence.approached()
        let outcome = AXUIElementSetAttributeValue(target, kAXFocusedAttribute as CFString, true as CFTypeRef)
        if outcome != .success || axBool(target, kAXFocusedAttribute as String) != true {
            Thread.sleep(forTimeInterval: 0.04)
        }
        if outcome != .success && axBool(target, kAXFocusedAttribute as String) != true {
            if let r = axRect(target), r[2] > 0, r[3] > 0 {
                guard let pt = macVisibleCentre(target) else {
                    throw AxonError("no_click_point", "That control did not take focus and is scrolled out of view, so a click would land on something else. No click and no text were sent.", "Scroll the pane around it until it shows, observe again, then type.")
                }
                _ = try macMoveCursor(pt, args)
                try macCheckTargetPoint(pt, args)
                let src = CGEventSource(stateID: .hidSystemState)
                try post(CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left))
                Thread.sleep(forTimeInterval: 0.012)
                try post(CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left))
                Thread.sleep(forTimeInterval: 0.06)
            } else {
                throw AxonError("input_outcome_unknown", "The accessibility provider did not confirm focus. Observe before continuing.")
            }
        }
    } else if let pixels = pair(args["point"]) {
        let pt = CGPoint(x: Double(pixels[0]), y: Double(pixels[1]))
        _ = try macMoveCursor(pt, args)
        try macCheckTargetPoint(pt, args)
        let src = CGEventSource(stateID: .hidSystemState)
        try post(CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left))
        Thread.sleep(forTimeInterval: 0.012)
        try post(CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left))
        Thread.sleep(forTimeInterval: 0.06)
    }
    if let value = axAttr(axApp, kAXFocusedUIElementAttribute as String),
       CFGetTypeID(value) == AXUIElementGetTypeID() {
        let focused = value as! AXUIElement
        let role = (axString(focused, kAXRoleAttribute as String) ?? "") + (axString(focused, kAXSubroleAttribute as String) ?? "")
        guard !role.lowercased().contains("secure") else { throw AxonError("protected_app", "Secure fields require a human.") }
        let contained = CFEqual(focused, axApp) || macElementInWindow(focused, window)
        guard contained else { throw AxonError("focus_failed", "Keyboard focus is outside the approved window.") }
        if let target = requestedTarget {
            let matched = CFEqual(focused, target) || macElementInWindow(focused, target) || (axBool(target, kAXFocusedAttribute as String) == true)
            guard matched else {
                if macVisibleCentre(target) == nil { throw AxonError("no_click_point", "That control did not take focus and is scrolled out of view, so a click would land on something else. No click and no text were sent.", "Scroll the pane around it until it shows, observe again, then type.") }
                throw AxonError("focus_failed", "The requested editor did not acquire focus.")
            }
        }
    } else {
        if let target = requestedTarget {
            let role = (axString(target, kAXRoleAttribute as String) ?? "") + (axString(target, kAXSubroleAttribute as String) ?? "")
            guard !role.lowercased().contains("secure") else { throw AxonError("protected_app", "Secure fields require a human.") }
            guard axBool(target, kAXFocusedAttribute as String) == true || macElementInWindow(target, window) else {
                throw AxonError("focus_failed", "No actual editable focus was observed.")
            }
        } else {
            let isMainOrFocused = (axBool(window, kAXMainAttribute as String) == true)
                || (axBool(window, kAXFocusedAttribute as String) == true)
                || {
                    if let fw = axAttr(axApp, kAXFocusedWindowAttribute as String), CFGetTypeID(fw) == AXUIElementGetTypeID() {
                        return CFEqual(fw, window)
                    }
                    return false
                }()
            guard isMainOrFocused else { throw AxonError("focus_failed", "No actual editable focus was observed.") }
        }
    }
    MacFence.keyboardPID = pid
    MacFence.keyboardWindow = window
}

func macChord(_ code: CGKeyCode, _ flags: CGEventFlags = []) throws {
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { throw AxonError("event_creation_failed", "Cannot construct the keyboard event.") }
    down.flags = flags; up.flags = flags
    try post(down); try post(up)
}

func macPaste(_ args: [String: Any]) throws -> [String: Any] {
    try macBringToFront(args)
    try macEnsureTyping(args)
    let pasteboard = NSPasteboard.general
    let before = pasteboard.changeCount
    var saved: [[(NSPasteboard.PasteboardType, Data)]] = []
    for item in pasteboard.pasteboardItems ?? [] {
        var formats: [(NSPasteboard.PasteboardType, Data)] = []
        for type in item.types {
            guard let bytes = item.data(forType: type) else { throw AxonError("clipboard_preservation_failed", "A clipboard format cannot be preserved. Nothing was pasted.") }
            formats.append((type, bytes))
        }
        saved.append(formats)
    }
    guard before == pasteboard.changeCount else { throw AxonError("clipboard_changed", "The clipboard changed before preservation.") }
    try MacFence.dispatched(); pasteboard.clearContents()
    guard pasteboard.setString(str(args["text"]) ?? "", forType: .string) else { throw AxonError("clipboard_failed", "Cannot set temporary text.") }
    let ours = pasteboard.changeCount
    func restore() throws -> Bool {
        if pasteboard.changeCount == ours {
            let items = saved.map { formats -> NSPasteboardItem in let item = NSPasteboardItem(); for (type, data) in formats { item.setData(data, forType: type) }; return item }
            pasteboard.clearContents()
            guard items.isEmpty || pasteboard.writeObjects(items) else { throw AxonError("input_cleanup_failed", "The clipboard could not be restored. Inspect before continuing.") }
            return true
        }
        return false
    }
    do { try macChord(9, .maskCommand); Thread.sleep(forTimeInterval: 0.12) }
    catch { _ = try? restore(); throw error }
    return ["method": "clipboard_paste", "clipboard_restored": try restore(), "verification_required": true]
}

// Window state through Accessibility, so a custom title bar makes no
// difference. Maximise fills the display's working area with AXSize and
// AXPosition instead of pressing the zoom button, which can enter full
// screen, a mode this runtime never controls. The frame before maximise is
// kept for this session so restore can put it back.
var macFramesBeforeMaximise: [(window: AXUIElement, frame: CGRect)] = []
func macSavedFrame(_ window: AXUIElement) -> CGRect? { macFramesBeforeMaximise.last(where: { CFEqual($0.window, window) })?.frame }
func macForgetFrame(_ window: AXUIElement) { macFramesBeforeMaximise.removeAll(where: { CFEqual($0.window, window) }) }
func macDisplayFor(_ rect: CGRect) -> CGRect? {
    macDisplayRects().max(by: { $0.intersection(rect).width * $0.intersection(rect).height < $1.intersection(rect).width * $1.intersection(rect).height })
}
func macSetFrame(_ window: AXUIElement, _ frame: CGRect) throws {
    var size = frame.size, point = frame.origin
    guard let sizeValue = AXValueCreate(.cgSize, &size), let pointValue = AXValueCreate(.cgPoint, &point) else { throw AxonError("window_geometry_failed", "Cannot represent window bounds.") }
    guard AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, pointValue) == .success,
          AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, sizeValue) == .success else {
        throw AxonError("input_outcome_unknown", "The app did not confirm its new geometry. Observe before retrying.")
    }
}
func macSizable(_ window: AXUIElement) -> Bool {
    var settable: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(window, kAXSizeAttribute as CFString, &settable) == .success && settable.boolValue
}
func macFrameState(_ window: AXUIElement) -> String {
    if axBool(window, kAXMinimizedAttribute as String) ?? false { return "minimized" }
    guard let r = axRect(window) else { return "normal" }
    let rect = CGRect(x: r[0], y: r[1], width: r[2], height: r[3])
    guard let display = macDisplayFor(rect) else { return "normal" }
    let work = macWorkRect(display)
    return abs(rect.minX-work.minX) <= 2 && abs(rect.minY-work.minY) <= 2 && abs(rect.width-work.width) <= 2 && abs(rect.height-work.height) <= 2 ? "maximized" : "normal"
}
func macWindowState(_ args: [String: Any]) throws -> [String: Any] {
    let want = str(args["state"]) ?? ""
    guard ["minimize", "maximize", "restore"].contains(want) else { throw AxonError("bad_arguments", "state must be minimize, maximize or restore.") }
    let (window, pid, title, _) = try resolveWindow(args)
    let state = macInspectWindowState(window: window, pid: pid, title: title, rect: axRect(window))
    if state.fullscreen { throw AxonError("window_fullscreen", state.errorMessage ?? "Exit macOS full-screen mode yourself first. No Space was switched.") }
    if state.otherDesktop && !state.minimized { throw AxonError("other_desktop", state.errorMessage ?? "Bring the window onto the current Space yourself first. No Space was switched.") }
    if want == "maximize" && !macSizable(window) { throw AxonError("window_not_maximizable", "This window cannot be resized, so it was not maximised. Nothing was changed.") }
    let before = macFrameState(window)
    let target = want == "minimize" ? "minimized" : want == "maximize" ? "maximized" : "normal"
    func waitMinimized(_ value: Bool) {
        let deadline = Date().addingTimeInterval(1.5)
        while Date() < deadline && ((axBool(window, kAXMinimizedAttribute as String) ?? false) != value) { Thread.sleep(forTimeInterval: 0.03) }
    }
    if before != target || (want == "restore" && state.hidden) {
        try MacFence.dispatched()
        if want != "minimize" && state.hidden { _ = NSRunningApplication(processIdentifier: pid)?.unhide() }
        if want == "minimize" {
            _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
            waitMinimized(true)
        } else {
            if before == "minimized" { _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse); waitMinimized(false); Thread.sleep(forTimeInterval: 0.15) }
            if want == "maximize", let r = axRect(window) {
                let rect = CGRect(x: r[0], y: r[1], width: r[2], height: r[3])
                guard let display = macDisplayFor(rect) else { throw AxonError("display_unavailable", "No display is available.") }
                if macFrameState(window) != "maximized" {
                    macForgetFrame(window); macFramesBeforeMaximise.append((window, rect))
                    if macFramesBeforeMaximise.count > 64 { macFramesBeforeMaximise.removeFirst() }
                    try macSetFrame(window, macWorkRect(display))
                }
            } else if want == "restore", macFrameState(window) == "maximized", let saved = macSavedFrame(window) {
                try macSetFrame(window, saved); macForgetFrame(window)
            }
        }
        Thread.sleep(forTimeInterval: 0.12)
    }
    let after = macFrameState(window)
    var result: [String: Any] = ["state_before": before, "state": after, "requested": target, "matched": after == target]
    if want == "restore" && after == "maximized" { result["note"] = "This window was maximised outside this session, so its earlier size is unknown. Use resize_window or fit_window." }
    return result
}

// macOS exposes no content-area size for another app's window, so the size
// applies to the whole window frame in points (logical) or pixels (physical).
func macResizeWindow(_ args: [String: Any]) throws -> [String: Any] {
    let wantW = (args["client_width"] as? NSNumber)?.doubleValue ?? 0, wantH = (args["client_height"] as? NSNumber)?.doubleValue ?? 0
    let units = str(args["units"]) ?? "logical"
    guard ["logical", "physical"].contains(units) else { throw AxonError("bad_arguments", "units must be physical or logical.") }
    guard wantW >= 120, wantH >= 80, wantW <= 16384, wantH <= 16384 else { throw AxonError("bad_arguments", "client_width must be 120 to 16384 and client_height 80 to 16384.") }
    let (window, pid, title, _) = try resolveWindow(args)
    let state = macInspectWindowState(window: window, pid: pid, title: title, rect: axRect(window))
    if state.fullscreen { throw AxonError("window_fullscreen", state.errorMessage ?? "Exit macOS full-screen mode yourself first. No Space was switched.") }
    if state.otherDesktop || state.minimized || state.hidden { throw AxonError("window_minimized", "Restore the window before resizing it. Nothing was changed.") }
    guard macSizable(window) else { throw AxonError("window_not_resizable", "This window cannot be resized. Nothing was changed.") }
    guard let r = axRect(window) else { throw AxonError("window_gone", "The selected window closed.") }
    let rect = CGRect(x: r[0], y: r[1], width: r[2], height: r[3])
    let scale = NSScreen.screens.first(where: { $0.frame.intersects(rect) })?.backingScaleFactor ?? 1
    let size = units == "physical" ? CGSize(width: wantW/Double(scale), height: wantH/Double(scale)) : CGSize(width: wantW, height: wantH)
    try MacFence.dispatched()
    try macSetFrame(window, CGRect(origin: rect.origin, size: size))
    Thread.sleep(forTimeInterval: 0.15)
    guard let a = axRect(window) else { throw AxonError("window_gone", "The window closed while it was resized.") }
    macForgetFrame(window)
    return ["applies_to": "window_frame", "requested": [wantW, wantH], "units": units, "size_logical": [a[2], a[3]], "size_physical": [Int((Double(a[2])*Double(scale)).rounded()), Int((Double(a[3])*Double(scale)).rounded())],
            "rect": a, "scale": scale, "matched": abs(Double(a[2])-size.width) <= 1 && abs(Double(a[3])-size.height) <= 1]
}

func macFitWindow(_ args: [String: Any]) throws -> [String: Any] {
    let (window, pid, title, _) = try resolveWindow(args)
    let state = macInspectWindowState(window: window, pid: pid, title: title, rect: axRect(window))
    if state.fullscreen {
        throw AxonError("window_fullscreen", state.errorMessage ?? "Exit macOS full-screen mode yourself before fitting the window. No Space was switched.")
    }
    if state.otherDesktop {
        throw AxonError("other_desktop", state.errorMessage ?? "Restore the app on the current Space yourself before fitting it. No Space was switched.")
    }
    if state.minimized || state.hidden {
        try MacFence.dispatched()
        if state.hidden { _ = NSRunningApplication(processIdentifier: pid)?.unhide() }
        if state.minimized { _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
        Thread.sleep(forTimeInterval: 0.15)
    }
    guard let r = axRect(window),
          windowNumber(window: window, pid: pid, title: title, rect: r) != nil else {
        throw AxonError("other_desktop", "Restore the app on the current Space yourself before fitting it. No Space was switched.")
    }
    let current = CGRect(x: r[0], y: r[1], width: r[2], height: r[3])
    guard let display = macDisplayRects().max(by: { $0.intersection(current).width * $0.intersection(current).height < $1.intersection(current).width * $1.intersection(current).height }) else {
        throw AxonError("display_unavailable", "No display is available.")
    }
    // Fit to the working area, not the whole display: controls behind the Dock
    // or the menu bar are not visible to the person (#138).
    let screen = macWorkRect(display)
    var size = CGSize(width: min(current.width, screen.width), height: min(current.height, screen.height))
    var point = CGPoint(x: max(screen.minX, min(current.minX, screen.maxX-size.width)), y: max(screen.minY, min(current.minY, screen.maxY-size.height)))
    guard let sizeValue = AXValueCreate(.cgSize, &size), let pointValue = AXValueCreate(.cgPoint, &point) else { throw AxonError("window_geometry_failed", "Cannot represent window bounds.") }
    if !MacFence.didDispatch { try MacFence.dispatched() }
    guard AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, sizeValue) == .success,
          AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, pointValue) == .success else {
        throw AxonError("input_outcome_unknown", "The app did not confirm its new geometry. Observe before retrying.")
    }
    let deadline = Date().addingTimeInterval(0.4)
    repeat {
        try MacFence.check()
        if let actual = axRect(window), screen.contains(CGRect(x:actual[0],y:actual[1],width:actual[2],height:actual[3])) {
            return ["rect":actual,"fully_visible":true]
        }
        Thread.sleep(forTimeInterval:0.02)
    } while Date() < deadline
    throw AxonError("input_outcome_unknown", "The app acknowledged fitting but its bounds are not fully visible. Observe before continuing; do not replay input.")
}

func macLaunch(_ args: [String: Any]) throws -> [String: Any] {
    let url = URL(fileURLWithPath: str(args["app"]) ?? "").standardizedFileURL
    guard url.pathExtension == "app", let bundle = Bundle(url: url), bundle.executableURL != nil else {
        throw AxonError("invalid_application", "Select an existing GUI application bundle.")
    }
    let signal = DispatchSemaphore(value: 0); var running: NSRunningApplication?; var failure: Error?
    let configuration = NSWorkspace.OpenConfiguration(); configuration.arguments = args["args"] as? [String] ?? []
    try MacFence.dispatched()
    NSWorkspace.shared.openApplication(at: url, configuration: configuration) { app, error in running = app; failure = error; signal.signal() }
    guard signal.wait(timeout: .now()+15) == .success, let app = running else {
        throw AxonError("input_outcome_unknown", "Launch was submitted but not confirmed: \(String(describing: failure)). Discover apps; do not relaunch.")
    }
    return ["pid": Int(app.processIdentifier), "path": url.path]
}

// Fractions of the visible frame (x, y, width, height, each 0..1), as the
// server sends them for zoom and region. Mirrors FrameSheet.CropRect.
func macFractions(_ v: Any?) -> [Double]? {
    guard let list = v as? [Any] else { return nil }
    let values = list.compactMap { ($0 as? NSNumber)?.doubleValue }
    return values.count == list.count ? values : []
}

func macCrop(_ image: CGImage, _ f: [Double]) throws -> CGImage {
    guard f.count == 4, f[0] >= 0, f[1] >= 0, f[2] > 0, f[3] > 0, f[0] + f[2] <= 1.0001, f[1] + f[3] <= 1.0001 else {
        throw AxonError("bad_arguments", "zoom must lie inside the image: x, y, width and height in its pixels. No picture was taken.")
    }
    let x = Int((f[0] * Double(image.width)).rounded(.down)), y = Int((f[1] * Double(image.height)).rounded(.down))
    let w = max(1, min(image.width - x, Int((f[2] * Double(image.width)).rounded(.up))))
    let h = max(1, min(image.height - y, Int((f[3] * Double(image.height)).rounded(.up))))
    guard let cut = image.cropping(to: CGRect(x: x, y: y, width: w, height: h)) else {
        throw AxonError("bad_arguments", "zoom must lie inside the image. No picture was taken.")
    }
    return cut
}

func macScaled(_ image: CGImage, maxWidth: Int) -> CGImage {
    guard image.width > maxWidth, maxWidth > 0 else { return image }
    let h = max(1, Int((Double(image.height) * Double(maxWidth) / Double(image.width)).rounded()))
    guard let ctx = CGContext(data: nil, width: maxWidth, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return image }
    ctx.interpolationQuality = .high
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: maxWidth, height: h))
    return ctx.makeImage() ?? image
}

func macJpeg(_ image: CGImage, quality: Int) throws -> Data {
    let factor = Double(max(20, min(95, quality))) / 100.0
    guard let bytes = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: factor]) else {
        throw AxonError("encode_failed", "Screenshot encoding failed.")
    }
    return bytes
}

// A coarse luminance grid for watch: the window at 320 px, optionally cropped,
// one byte per cell. Mirrors FrameSheet.Luma (same weights).
func macLuma(_ args: [String: Any]) throws -> [String: Any] {
    let gw = max(4, min(64, int(args["grid_width"], 32))), gh = max(4, min(64, int(args["grid_height"], 18)))
    var image = try macWindowImage(args, pixelWidth: 320).image
    if let region = macFractions(args["region"]) { image = try macCrop(image, region) }
    let w = image.width, h = image.height
    var pixels = [UInt8](repeating: 0, count: w * h * 4)
    let drawn: Bool = pixels.withUnsafeMutableBytes { raw in
        guard let ctx = CGContext(data: raw.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return true
    }
    guard drawn else { throw AxonError("window_capture_unavailable", "The window could not be captured.") }
    var sum = [Int](repeating: 0, count: gw * gh), count = [Int](repeating: 0, count: gw * gh)
    for y in 0..<h {
        let cy = min(gh - 1, y * gh / h)
        for x in 0..<w {
            let cx = min(gw - 1, x * gw / w), o = (y * w + x) * 4
            sum[cy * gw + cx] += (Int(pixels[o]) * 77 + Int(pixels[o + 1]) * 150 + Int(pixels[o + 2]) * 29) >> 8
            count[cy * gw + cx] += 1
        }
    }
    let grid = (0..<(gw * gh)).map { UInt8(count[$0] == 0 ? 0 : sum[$0] / count[$0]) }
    return ["grid": Data(grid).base64EncodedString(), "grid_width": gw, "grid_height": gh]
}

// Tiles caller-supplied JPEG frames into one labelled, view-only contact
// sheet. Mirrors FrameSheet.Compose: up to three columns, label top-left.
func macComposeSheet(_ args: [String: Any]) throws -> [String: Any] {
    guard let images = args["images"] as? [Any], !images.isEmpty, images.count <= 16 else {
        throw AxonError("bad_arguments", "compose_sheet takes 1 to 16 images.")
    }
    let labels = args["labels"] as? [Any] ?? []
    let cell = max(160, min(800, int(args["cell_width"], 480)))
    var frames: [(CGImage, String)] = []
    for (i, item) in images.enumerated() {
        guard let text = item as? String, let data = Data(base64Encoded: text), let rep = NSBitmapImageRep(data: data), let image = rep.cgImage else { continue }
        frames.append((macScaled(image, maxWidth: cell), i < labels.count ? (labels[i] as? String ?? "\(i + 1)") : "\(i + 1)"))
    }
    return try macComposeImages(frames, quality: int(args["quality"], 70))
}

func macComposeImages(_ frames: [(CGImage, String)], quality: Int) throws -> [String: Any] {
    guard let first = frames.first?.0 else {
        throw AxonError("window_capture_unavailable", "No frame could be captured for the contact sheet.", "Bring the window forward and observe again.")
    }
    let cw = first.width, ch = first.height, gap = 4
    let cols = frames.count <= 3 ? frames.count : frames.count == 4 ? 2 : frames.count <= 9 ? 3 : 4
    let rows = (frames.count + cols - 1) / cols
    let sw = cols * cw + (cols - 1) * gap, sh = rows * ch + (rows - 1) * gap
    guard let ctx = CGContext(data: nil, width: sw, height: sh, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
        throw AxonError("encode_failed", "The contact sheet could not be drawn.")
    }
    ctx.setFillColor(CGColor(red: 40 / 255, green: 40 / 255, blue: 40 / 255, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: sw, height: sh))
    ctx.interpolationQuality = .high
    let previous = NSGraphicsContext.current
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
    defer { NSGraphicsContext.current = previous }
    let font = NSFont.boldSystemFont(ofSize: max(9, CGFloat(cw) / 32))
    let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor.white]
    for (i, frame) in frames.enumerated() {
        // Core Graphics counts rows from the bottom; tile from the top-left.
        let x = (i % cols) * (cw + gap), top = (i / cols) * (ch + gap)
        let y = sh - top - ch
        ctx.draw(frame.0, in: CGRect(x: x, y: y, width: cw, height: ch))
        let label = frame.1 as NSString, size = label.size(withAttributes: attributes)
        ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 200 / 255))
        ctx.fill(CGRect(x: CGFloat(x), y: CGFloat(y + ch) - size.height - 4, width: size.width + 8, height: size.height + 4))
        label.draw(at: NSPoint(x: CGFloat(x) + 4, y: CGFloat(y + ch) - size.height - 2), withAttributes: attributes)
    }
    guard let sheet = ctx.makeImage() else { throw AxonError("encode_failed", "The contact sheet could not be drawn.") }
    let bytes = try macJpeg(sheet, quality: quality)
    return ["data": bytes.base64EncodedString(), "mime": "image/jpeg", "width": sw, "height": sh,
            "cells": frames.count, "columns": cols, "view_only": true]
}

// The approved window as a capture filter, after the same permission and
// Space checks as a screenshot. Resolved once, so a burst recorder can take
// pictures from another thread without touching accessibility.
func macCaptureTarget(_ args: [String: Any]) throws -> (filter: SCContentFilter, rect: [Int], window: AXUIElement, pid: pid_t) {
    let hasPermission = CGPreflightScreenCaptureAccess()
    guard hasPermission else { throw AxonError("mac_permissions_required", "Screen Recording permission needs human setup in System Settings > Privacy & Security, for the app that started Computer Use (for example Antigravity or Terminal).") }
    let (window, pid, title, _) = try resolveWindow(args)
    let r = axRect(window)
    let state = macInspectWindowState(window: window, pid: pid, title: title, rect: r, hasScreenCapturePermission: hasPermission)
    if let code = state.errorCode, let message = state.errorMessage {
        throw AxonError(code, message)
    }
    guard let r = r, let number = state.windowID else {
        throw AxonError("window_capture_unavailable", "The approved window is not unambiguously available on the current Space. No desktop fallback was captured.")
    }
    let signal = DispatchSemaphore(value: 0); var found: SCWindow?; var failure: Error?
    SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, error in
        found = content?.windows.first(where: { $0.windowID == number && $0.owningApplication?.processID == pid })
        failure = error; signal.signal()
    }
    guard signal.wait(timeout: .now()+10) == .success, let target = found else {
        throw AxonError("window_capture_unavailable", "Window capture failed: \(String(describing: failure)). No covering-app pixels were returned.")
    }
    return (SCContentFilter(desktopIndependentWindow: target), r, window, pid)
}

// One picture through a prepared filter, scaled to pixelWidth (never above
// the window's on-screen size, or upscale times it for a zoom). Nil on failure.
func macCaptureConfiguration(rect r: [Int], pixelWidth: Int, upscale: Int = 1) -> SCStreamConfiguration {
    let configuration = SCStreamConfiguration()
    let width = min(max(1, r[2]) * max(1, upscale), max(100, pixelWidth))
    let ratio = Double(width) / Double(max(1, r[2]))
    configuration.width = max(1, Int(Double(r[2]) * ratio)); configuration.height = max(1, Int(Double(r[3]) * ratio))
    configuration.showsCursor = false
    return configuration
}
func macCaptureFiltered(_ filter: SCContentFilter, rect r: [Int], pixelWidth: Int, upscale: Int = 1, timeout: Double = 10) -> CGImage? {
    let configuration = macCaptureConfiguration(rect: r, pixelWidth: pixelWidth, upscale: upscale)
    let signal = DispatchSemaphore(value: 0); var captured: CGImage?
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration) { image, _ in
        captured = image; signal.signal()
    }
    guard signal.wait(timeout: .now() + timeout) == .success else { return nil }
    return captured
}
// The same picture without waiting for it: done runs on a capture thread with
// the image, or nil on failure. A burst asks for its frames on schedule this
// way, so one slow capture does not hold back the next.
func macCaptureFilteredAsync(_ filter: SCContentFilter, rect r: [Int], pixelWidth: Int, done: @escaping (CGImage?) -> Void) {
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: macCaptureConfiguration(rect: r, pixelWidth: pixelWidth)) { image, _ in
        done(image)
    }
}

// The approved window's own pixels with the screenshot's checks, including
// the moved-window check. No covering-app pixels are ever returned.
func macWindowImage(_ args: [String: Any], pixelWidth: Int, upscale: Int = 1) throws -> (image: CGImage, rect: [Int], window: AXUIElement, pid: pid_t) {
    let target = try macCaptureTarget(args)
    guard let image = macCaptureFiltered(target.filter, rect: target.rect, pixelWidth: pixelWidth, upscale: upscale) else {
        throw AxonError("window_capture_unavailable", "Window capture failed. No covering-app pixels were returned.")
    }
    try MacFence.check()
    guard axRect(target.window) == target.rect else { throw AxonError("window_moved", "The window moved during capture. Discard this observation.") }
    return (image, target.rect, target.window, target.pid)
}

func macCapture(_ args: [String: Any]) throws -> [String: Any] {
    let maxWidth = min(1400, max(100, int(args["max_width"], 1400)))
    // zoom: a view-only crop, taken from a sharper capture so the cut keeps
    // detail. Same contract as the Windows host: source is the crop in screen
    // points and the reply says zoom.
    if let zoom = macFractions(args["zoom"]) {
        guard zoom.count == 4, zoom[2] > 0 else { throw AxonError("bad_arguments", "zoom takes x, y, width and height. No picture was taken.") }
        let shot = try macWindowImage(args, pixelWidth: Int(min(4096.0, (Double(maxWidth) / zoom[2]).rounded(.up))), upscale: 2)
        let image = try macScaled(macCrop(shot.image, zoom), maxWidth: maxWidth)
        let r = shot.rect
        let source = [r[0] + Int((zoom[0] * Double(r[2])).rounded(.down)), r[1] + Int((zoom[1] * Double(r[3])).rounded(.down)),
                      max(1, Int((zoom[2] * Double(r[2])).rounded(.up))), max(1, Int((zoom[3] * Double(r[3])).rounded(.up)))]
        let bytes = try macJpeg(image, quality: int(args["quality"], 80))
        return ["mime": "image/jpeg", "width": image.width, "height": image.height, "source": source, "zoom": true,
                "scale": (Double(image.width) / Double(max(1, source[2])) * 10000).rounded() / 10000,
                "window": r, "capture": "window", "data": bytes.base64EncodedString()]
    }
    let shot = try macWindowImage(args, pixelWidth: maxWidth)
    let image = shot.image, r = shot.rect
    let bytes = try macJpeg(image, quality: 80)
    var out: [String: Any] = ["mime": "image/jpeg", "width": image.width, "height": image.height, "source": r,
                              "capture": "window", "data": bytes.base64EncodedString()]
    if bool(args["ocr"], false) {
        out["screen_text"] = macRecognizeText(image)
    }
    return out
}

func macTextRequest() -> VNRecognizeTextRequest {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .fast
    req.usesLanguageCorrection = true
    return req
}

// Vision loads its text models on a process's first recognition, about 0.3 to
// 0.5 s, and a worker lives for one task, so every task's first OCR paid that
// on top of the snapshot. The first snapshot starts the load on a background
// thread while the accessibility walk runs; the OCR waits for it rather than
// loading the models a second time.
enum MacOcrWarmup {
    private static let lock = NSLock(), done = DispatchGroup()
    private static var started = false
    static func start() {
        lock.lock(); defer { lock.unlock() }
        if started { return }
        started = true; done.enter()
        DispatchQueue.global(qos: .utility).async {
            defer { done.leave() }
            guard let ctx = CGContext(data: nil, width: 64, height: 32, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return }
            ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 32))
            guard let blank = ctx.makeImage() else { return }
            try? VNImageRequestHandler(cgImage: blank, options: [:]).perform([macTextRequest()])
        }
    }
    static func wait() {
        lock.lock(); let begun = started; lock.unlock()
        if begun { _ = done.wait(timeout: .now() + 2) }
    }
}

func macRecognizeText(_ image: CGImage) -> [[String: Any]] {
    MacOcrWarmup.wait()
    let req = macTextRequest()
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do { try handler.perform([req]) } catch { return [] }
    guard let observations = req.results else { return [] }
    var items: [[String: Any]] = []
    let w = Double(image.width), h = Double(image.height)
    for obs in observations.prefix(80) {
        guard let candidate = obs.topCandidates(1).first else { continue }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { continue }
        let b = obs.boundingBox
        let cx = max(0, min(image.width - 1, Int(((b.minX + b.width / 2.0) * w).rounded())))
        let cy = max(0, min(image.height - 1, Int(((1.0 - (b.minY + b.height / 2.0)) * h).rounded())))
        items.append(["text": text, "x": cx, "y": cy])
    }
    return items
}

// The folder chain the Save panel's Where menu shows: the folder first, then
// each parent up to the volume, by the names Finder shows.
func macFolderChain(_ folder: String, displayName: (String) -> String = { FileManager.default.displayName(atPath: $0) }, volume: (String) -> String? = { (try? URL(fileURLWithPath: $0).resourceValues(forKeys: [.volumeURLKey]))?.volume?.path }) -> [String] {
    var chain: [String] = [], current = folder
    let root = volume(folder) ?? "/"
    for _ in 0..<128 {
        chain.append(macPlainName(displayName(current)))
        if current == root || current == "/" { break }
        let parent = (current as NSString).deletingLastPathComponent
        if parent == current || parent.isEmpty { break }
        current = parent
    }
    return chain
}
// Names compare in one Unicode form, without the direction marks macOS wraps
// around some of them.
func macPlainName(_ name: String) -> String {
    name.replacingOccurrences(of: "[\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]", with: "", options: .regularExpression).precomposedStringWithCanonicalMapping
}
// Whether the Where menu, read from its first item, spells out exactly this
// folder. A name alone is not proof: two folders can share it.
func macWhereMatches(_ items: [String], chain: [String]) -> Bool {
    guard chain.count >= 1, items.count >= chain.count else { return false }
    return Array(items.prefix(chain.count)).map(macPlainName) == chain
}
// The name field holds the file name, or the name without its extension when
// the panel hides extensions.
func macSaveNameMatches(_ shown: String?, name: String) -> Bool {
    guard let shown, !shown.isEmpty else { return false }
    let a = macPlainName(shown), b = macPlainName(name)
    return a == b || a == macPlainName((name as NSString).deletingPathExtension)
}
// realpath, because Foundation leaves /private out of a resolved /tmp path.
func macRealFolder(_ folder: String) -> String {
    guard let real = realpath(folder, nil) else { return folder }
    defer { free(real) }
    return String(cString: real)
}
func macSamePath(_ url: URL, _ path: String) -> Bool {
    guard url.isFileURL else { return false }
    func form(_ p: String) -> String {
        ((macRealFolder((p as NSString).deletingLastPathComponent) as NSString).appendingPathComponent((p as NSString).lastPathComponent)).precomposedStringWithCanonicalMapping
    }
    return form(url.path) == form(path)
}
struct MacFileMark: Equatable { let inode: UInt64; let modified: Int; let nanos: Int; let size: Int64 }
func macFileMark(_ path: String) -> MacFileMark? {
    var info = stat(); guard stat(path, &info) == 0 else { return nil }
    return MacFileMark(inode: info.st_ino, modified: info.st_mtimespec.tv_sec, nanos: info.st_mtimespec.tv_nsec, size: info.st_size)
}
enum MacPathKind { case file, folder, missing, unknown }
func macPathKind(_ path: String) -> MacPathKind {
    var info = stat()
    if stat(path, &info) == 0 { return info.st_mode & S_IFMT == S_IFDIR ? .folder : .file }
    // A folder this helper may not read is judged by the picker, not here.
    return errno == ENOENT || errno == ENOTDIR ? .missing : .unknown
}
// Why this path cannot be opened or saved, before anything is sent; nil if it can.
func macFilePathRefusal(_ path: String, save: Bool, kind: (String) -> MacPathKind = macPathKind) -> AxonError? {
    guard path.hasPrefix("/"), !path.contains("\n"), !path.contains("\r"), !path.contains("\0"), !path.hasSuffix("/") else {
        return AxonError("bad_path", "The picker needs an exact absolute path to a file. No input was sent.")
    }
    if save {
        switch kind((path as NSString).deletingLastPathComponent) {
        case .missing: return AxonError("bad_path", "The folder to save into does not exist. No input was sent.", "Use an existing folder, or create it first.")
        case .file: return AxonError("bad_path", "The folder part of that path is a file. No input was sent.")
        default: break
        }
        // A folder of that name may be a document package (an .rtfd), which the picker asks about.
        return nil
    }
    return kind(path) == .missing ? AxonError("bad_path", "That file does not exist. No input was sent.", "Check the path; list the folder if you are unsure.") : nil
}

func macFileDialogContractTest() throws {
    func fail(_ message: String) -> AxonError { AxonError("contract_test_failed", message) }
    guard MacPromptCardView.appDetail(path: "/A/Edit.app/Contents/MacOS/Edit", task: "Save it.\n\nLocation: /fake", notice: "Esc stops.") == "Task: Save it. Location: /fake\n\nLocation: /A/Edit.app\n\nEsc stops.",
          MacPromptCardView.appDetail(path: "/A/Browser.app/Contents/Helpers/Helper.app/Contents/MacOS/Helper", task: "", notice: "") == "Location: /A/Browser.app/Contents/Helpers/Helper.app",
          MacPromptCardView.appDetail(path: "/usr/local/bin/tool", task: " ", notice: "") == "Location: /usr/local/bin/tool" else { throw fail("The app card's text is wrong.") }
    guard macPickerActionRefusal(nil, saving: true) != nil, macPickerActionRefusal("open", saving: true) != nil, macPickerActionRefusal("save", saving: false) != nil,
          macPickerActionRefusal("save", saving: true) == nil, macPickerActionRefusal("open", saving: false) == nil, macPickerActionRefusal(nil, saving: false) == nil else { throw fail("A Save could run under an Open approval.") }
    let names = ["/": "Macintosh HD", "/Users": "Users", "/Users/a": "a", "/Users/a/docs": "docs", "/Users/a/docs/sub": "sub"]
    let chain = macFolderChain("/Users/a/docs/sub", displayName: { names[$0] ?? "?" }, volume: { _ in "/" })
    guard chain == ["sub", "docs", "a", "Users", "Macintosh HD"] else { throw fail("The folder chain is wrong: \(chain)") }
    guard macFolderChain("/Volumes/USB/x", displayName: { ($0 as NSString).lastPathComponent }, volume: { _ in "/Volumes/USB" }) == ["x", "USB"] else { throw fail("The chain did not stop at the volume.") }
    guard macWhereMatches(chain + ["My Mac", "", "Recent Places"], chain: chain) else { throw fail("The exact folder was refused.") }
    guard !macWhereMatches(["sub", "other", "a", "Users", "Macintosh HD"], chain: chain) else { throw fail("Another folder of the same name was accepted.") }
    guard !macWhereMatches(["sub"], chain: chain), !macWhereMatches([], chain: []) else { throw fail("A folder name alone was accepted as proof.") }
    guard macPlainName("\u{2068}u\u{308}n\u{2069}") == "\u{fc}n" else { throw fail("Names were not compared in one form.") }
    guard macSaveNameMatches("new name", name: "new name.txt"), macSaveNameMatches("new name.txt", name: "new name.txt"),
          !macSaveNameMatches("Untitled 5", name: "new name.txt"), !macSaveNameMatches("", name: ".txt"), !macSaveNameMatches(nil, name: "a.txt") else { throw fail("The Save name check is wrong.") }
    guard macSamePath(URL(fileURLWithPath: "/tmp/a"), "/private/tmp/a"), !macSamePath(URL(fileURLWithPath: "/tmp/a"), "/tmp/b") else { throw fail("The picked file was compared wrongly.") }
    let now = Date(), new = MacFileMark(inode: 1, modified: Int(now.timeIntervalSince1970), nanos: 0, size: 1), old = MacFileMark(inode: 2, modified: 1, nanos: 0, size: 1)
    func sibling(_ files: [String: MacFileMark]) -> String? { macNewSibling("/d/x.txt", since: now.addingTimeInterval(-1), mark: { files[$0] }) }
    guard sibling(["/d/x.rtf": new]) == "/d/x.rtf", sibling(["/d/x.txt.rtf": new]) == "/d/x.txt.rtf", sibling(["/d/x.rtf": old]) == nil,
          sibling(["/d/x.txt": new]) == nil, sibling(["/d/x.rtf": new, "/d/x.pdf": new]) == nil else { throw fail("The file an app saved under another extension was named wrongly.") }
    let kinds: (String) -> MacPathKind = { ["/d": .folder, "/d/f": .file][$0] ?? .missing }
    guard macFilePathRefusal("/d/new.txt", save: true, kind: kinds) == nil else { throw fail("A new file in a Save panel was refused.") }
    guard macFilePathRefusal("/d/f", save: false, kind: kinds) == nil, macFilePathRefusal("/d/new.txt", save: false, kind: kinds)?.code == "bad_path",
          macFilePathRefusal("/no/new.txt", save: true, kind: kinds)?.code == "bad_path", macFilePathRefusal("/d/f/x", save: true, kind: kinds)?.code == "bad_path",
          macFilePathRefusal("d/f", save: false, kind: kinds)?.code == "bad_path", macFilePathRefusal("/d/", save: true, kind: kinds)?.code == "bad_path" else { throw fail("A path that cannot work was not refused before input.") }
}

// Consent names what happens: without an action the person is asked "Open a
// file?", so a Save panel is confirmed only when the call says save.
func macPickerActionRefusal(_ action: String?, saving: Bool) -> AxonError? {
    if saving && action == nil {
        return AxonError("bad_arguments", "This is a Save picker, but the call does not say so. No input was sent.", "Send it again with action save.")
    }
    guard let action, (action == "save") != saving else { return nil }
    return AxonError("bad_arguments", "This is \(saving ? "a Save" : "an Open") picker, but the action says \(action). No input was sent.")
}

// Fills and confirms an already open Open or Save panel through accessibility.
// Return is pressed once, only while Go to Folder's own field holds the focus
// and reads back the exact path. The panel is confirmed only once it shows the
// exact file (Open) or the exact folder chain and name (Save). A question the
// panel then asks, such as replacing a file, is never answered here.
func macFileDialog(_ args: [String: Any]) throws -> [String: Any] {
    let (owner, pid, _, _) = try resolveWindow(args)
    func id(_ e: AXUIElement) -> String { axString(e, kAXIdentifierAttribute as String) ?? "" }
    func role(_ e: AXUIElement) -> String { axString(e, kAXRoleAttribute as String) ?? "" }
    func sheets(_ e: AXUIElement) -> [AXUIElement] { axChildren(e).filter { role($0) == "AXSheet" } }
    let ownSubrole = axString(owner, kAXSubroleAttribute as String) ?? "", ownId = id(owner)
    var candidates = sheets(owner) + ((role(owner) == "AXSheet" || ownSubrole == "AXDialog" || ownId == "open-panel" || ownId == "save-panel") ? [owner] : [])
    // A panel is known by its identifier; a question sheet on it is not a second panel.
    let named = candidates.filter { ["open-panel", "save-panel"].contains(id($0)) }
    if !named.isEmpty { candidates = named }
    guard candidates.count == 1, macFrontmostPid() == pid else {
        throw AxonError("file_dialog_not_found", "Observe an already-open native file picker attached to this owner. No input was sent.")
    }
    let dialog = candidates[0], path = str(args["path"]) ?? ""
    // The sidebar lists hundreds of rows and never holds the answer.
    func search(_ root: AXUIElement, limit: Int = 4000, _ match: (AXUIElement) -> Bool) -> AXUIElement? {
        var pending = [root], seen = 0; let until = Date().addingTimeInterval(4)
        while !pending.isEmpty && seen < limit && Date() < until {
            let el = pending.removeFirst(); seen += 1
            if match(el) { return el }
            if role(el) == "AXOutline" && axString(el, kAXDescriptionAttribute as String) == "sidebar" { continue }
            pending.append(contentsOf: axChildren(el))
        }
        return nil
    }
    func waitFor<T>(_ seconds: Double, _ body: () throws -> T?) rethrows -> T? {
        let until = Date().addingTimeInterval(seconds)
        repeat { if let value = try body() { return value }; Thread.sleep(forTimeInterval: 0.05) } while Date() < until
        return nil
    }
    let nameField = search(dialog, limit: 400) { id($0) == "saveAsNameTextField" }
    let saving = nameField != nil || id(dialog) == "save-panel"
    if let refusal = macPickerActionRefusal(str(args["action"]), saving: saving) { throw refusal }
    if let refusal = macFilePathRefusal(path, save: saving) { throw refusal }
    guard sheets(dialog).isEmpty else { throw AxonError("file_dialog_question", "The picker already shows a question or its Go to Folder sheet. No input was sent.", "Observe it and close that first.") }
    // From here on nothing is saved or opened until the last press, and every
    // refusal says so: its details keep its own code.
    func unconfirmed(_ code: String, _ message: String, _ hint: String? = nil) -> AxonError {
        AxonError(code, message + " Nothing was \(saving ? "saved" : "opened").", hint, details: ["confirmed": false])
    }
    MacFence.keyboardPID = pid
    MacFence.keyboardWindow = dialog
    let app = AXUIElementCreateApplication(pid)
    try macChord(5, [.maskCommand, .maskShift])
    func goSheet() -> AXUIElement? { sheets(dialog).first { id($0) == "GoToWindow" } }
    let field: AXUIElement? = waitFor(3) {
        guard let sheet = goSheet(), let focused = axAttr(app, kAXFocusedUIElementAttribute as String), CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
        let el = focused as! AXUIElement
        guard ["AXTextField", "AXComboBox"].contains(role(el)), macElementInWindow(el, sheet) else { return nil }
        return el
    }
    func closeGo() {
        guard let sheet = goSheet(), let close = axChildren(sheet).first(where: { id($0) == "CloseButton" }), (try? MacFence.dispatched()) != nil else { return }
        _ = AXUIElementPerformAction(close, kAXPressAction as CFString)
        _ = waitFor(1) { goSheet() == nil ? true : nil }
    }
    // Closing the Go to Folder sheet or the Where menu gives the focus back a
    // moment later. The fence refuses while it is anywhere but in this panel,
    // so wait for it; the fence still decides.
    func focusBack() {
        _ = waitFor(2) { () -> Bool? in
            guard let value = axAttr(app, kAXFocusedUIElementAttribute as String), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            return macElementInWindow(value as! AXUIElement, dialog) ? true : nil
        }
    }
    guard let field else { closeGo(); throw unconfirmed("file_dialog_field_not_found", "The Go to Folder field did not open.") }
    try MacFence.dispatched()
    guard AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, path as CFTypeRef) == .success,
          axString(field, kAXValueAttribute as String) == path else { closeGo(); throw unconfirmed("file_dialog_path_mismatch", "The Go to Folder field did not take the exact path.") }
    Thread.sleep(forTimeInterval: 0.15)
    guard axBool(field, kAXFocusedAttribute as String) == true, axString(field, kAXValueAttribute as String) == path else { closeGo(); throw unconfirmed("file_dialog_path_mismatch", "The Go to Folder field changed before it was submitted.") }
    try macChord(36)
    guard waitFor(3, { goSheet() == nil ? true : nil }) != nil else {
        closeGo()
        throw unconfirmed("file_dialog_path_mismatch", "The picker could not go to that path.", "Check that the path exists and that the app may read it.")
    }
    guard !axWindowGone(dialog, pid: pid) else { return ["dialog_closed": true, "path_verified": false, "verification_required": true] }
    if saving {
        let name = (path as NSString).lastPathComponent, folder = (path as NSString).deletingLastPathComponent
        guard let nameField = search(dialog, limit: 400, { id($0) == "saveAsNameTextField" }),
              waitFor(2, { macSaveNameMatches(axString(nameField, kAXValueAttribute as String), name: name) ? true : nil }) != nil else {
            throw unconfirmed("file_dialog_path_mismatch", "The Save panel did not take the exact file name.")
        }
        focusBack()
        let items = try macWhereItems(dialog, search: { m in search(dialog, limit: 400, m) })
        let real = macRealFolder(folder)
        guard macWhereMatches(items, chain: macFolderChain(folder)) || macWhereMatches(items, chain: macFolderChain(real)) else {
            throw unconfirmed("file_dialog_path_mismatch", "The Save panel did not show the exact folder.", "If its Where menu is open, close it with Esc. Choose the folder in the panel yourself with clicks, observe, then save.")
        }
    } else {
        // Go to Folder leaves the focus on the list that holds the file. Its
        // selection, exactly one item, names the file in every view; searching
        // the whole panel instead took seconds beside a large folder.
        let shown = waitFor(4) { () -> Bool? in
            guard let value = axAttr(app, kAXFocusedUIElementAttribute as String), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            let list = value as! AXUIElement
            guard macElementInWindow(list, dialog) else { return nil }
            for key in [kAXSelectedRowsAttribute as String, kAXSelectedChildrenAttribute as String] {
                guard let picked = axAttr(list, key) as? [AXUIElement], picked.count == 1 else { continue }
                if search(picked[0], limit: 40, { (axAttr($0, kAXURLAttribute as String) as? URL).map { macSamePath($0, path) } ?? false }) != nil { return true }
            }
            return nil
        }
        guard shown != nil else { throw unconfirmed("file_dialog_path_mismatch", "The picker did not show exactly that file as selected.", "The app may not accept this kind of file here. Observe the picker.") }
    }
    func confirmButton() -> AXUIElement? {
        if let named = search(dialog, limit: 1500, { id($0) == "OKButton" && role($0) == "AXButton" }) { return named }
        guard let value = axAttr(dialog, kAXDefaultButtonAttribute as String), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }
    guard let button = confirmButton() else { throw unconfirmed("file_dialog_confirmation_required", "The picker has no button to confirm with.", "Observe it and click its button.") }
    guard waitFor(2, { axBool(button, kAXEnabledAttribute as String) == false ? nil : true }) != nil else { throw unconfirmed("file_dialog_confirmation_required", "The picker's \(saving ? "Save" : "Open") button is switched off for this file.") }
    focusBack()
    let before = macFileMark(path), confirmedAt = Date()
    try MacFence.dispatched()
    // The press can report an error while a question opens, so what the panel
    // does next decides, not the return value.
    let pressed = AXUIElementPerformAction(button, kAXPressAction as CFString) == .success
    var question: AXUIElement?
    let closed = waitFor(8) { () -> Bool? in
        if axWindowGone(dialog, pid: pid) { return true }
        if let sheet = sheets(dialog).first { question = sheet; return false }
        return nil
    }
    if let question {
        let text = axChildren(question).filter { role($0) == "AXStaticText" }.compactMap { axString($0, kAXValueAttribute as String) }.joined(separator: " ")
        throw AxonError("file_dialog_question", "The picker asks before it goes on\(before != nil && saving ? "; that file already exists" : ""). It was not answered and nothing was \(saving ? "saved" : "opened"). It says: \(String(text.prefix(300)))",
                        "Observe it. Replace a file only if the person wants that, with a click on its own button; otherwise choose Cancel.",
                        details: ["confirmed": false, "file_exists": before != nil, "question": String(text.prefix(300))])
    }
    guard closed == true else {
        throw AxonError("input_outcome_unknown", pressed ? "The picker was confirmed but did not close. Inspect before continuing." : "Picker confirmation was not acknowledged. Inspect before continuing.")
    }
    guard saving else { return ["dialog_closed": true, "path_verified": true, "verification_required": true, "method": "accessibility_picker"] }
    // Only the file on disk proves the save: a panel that hides extensions can
    // write another one (a rich text document saved as x.txt became x.rtf).
    if waitFor(4, { () -> Bool? in let now = macFileMark(path); return now != nil && now != before ? true : nil }) != nil {
        return ["dialog_closed": true, "path_verified": true, "file_on_disk": true, "verification_required": true, "method": "accessibility_picker"]
    }
    // A folder this helper may not read proves nothing either way, so the save
    // is reported as done but unseen, never as a file that is missing.
    if macPathKind(path) == .unknown {
        return ["dialog_closed": true, "path_verified": true, "file_on_disk": false, "verification_required": true, "method": "accessibility_picker"]
    }
    let other = macNewSibling(path, since: confirmedAt.addingTimeInterval(-1))
    throw AxonError("file_dialog_other_name", other.map { "The app saved the file as \(($0 as NSString).lastPathComponent) instead, because its document has another format." } ?? "The picker closed, but no new file is at that path yet.",
                    other != nil ? "Use a name with the extension of the document's format, or change the format in the app first. Do not save again until you have looked." : "Observe the app: it may still be saving or may ask something.",
                    details: ["confirmed": true, "path_verified": false, "saved_path": other ?? NSNull()])
}
// A file with the requested name and another extension, written just now. It
// asks for likely names one by one: listing Desktop, Documents or Downloads
// makes macOS ask the person for access and holds this request until they answer.
let macDocumentExtensions = ["rtf", "rtfd", "txt", "md", "html", "webarchive", "doc", "docx", "odt", "pages", "numbers", "key", "xls", "xlsx", "csv", "ppt", "pptx", "pdf", "png", "jpg", "jpeg", "heic", "tiff", "gif", "xml", "json"]
func macNewSibling(_ path: String, since: Date, mark: (String) -> MacFileMark? = macFileMark) -> String? {
    let stem = (path as NSString).deletingPathExtension
    let names = Set([stem, path].flatMap { base in macDocumentExtensions.map { base + "." + $0 } }).subtracting([path])
    let fresh = names.filter { name in mark(name).map { Double($0.modified) >= since.timeIntervalSince1970 } ?? false }
    return fresh.count == 1 ? fresh.first : nil
}
// Opens the Save panel's Where menu, reads the folder chain at its top (up to
// the first separator) and closes the menu again without choosing anything.
func macWhereItems(_ dialog: AXUIElement, search: ((AXUIElement) -> Bool) -> AXUIElement?) throws -> [String] {
    guard let popup = search({ axString($0, kAXIdentifierAttribute as String) == "where popup" }) else { return [] }
    try MacFence.dispatched()
    // Whatever happens, the menu does not stay open: a press that reported an
    // error or a slow app can still show it.
    func openMenu() -> AXUIElement? { axChildren(popup).first { axString($0, kAXRoleAttribute as String) == "AXMenu" } }
    func close(late: Bool = false) throws {
        let from = Date(), until = from.addingTimeInterval(1.5)
        repeat {
            if let menu = openMenu() { _ = AXUIElementPerformAction(menu, kAXCancelAction as CFString) }
            Thread.sleep(forTimeInterval: 0.03)
        } while Date() < until && (late || !axChildren(popup).isEmpty)
        guard axChildren(popup).isEmpty else { throw AxonError("input_outcome_unknown", "The Where menu did not close. Observe before continuing.") }
    }
    let pressed = AXUIElementPerformAction(popup, kAXPressAction as CFString) == .success
    var menu: AXUIElement?; let until = Date().addingTimeInterval(pressed ? 1.5 : 0.5)
    while menu == nil && Date() < until {
        menu = openMenu().flatMap { axChildren($0).isEmpty ? nil : $0 }
        if menu == nil { Thread.sleep(forTimeInterval: 0.03) }
    }
    guard let menu else { try close(late: true); return [] }
    let entries = axChildren(menu)
    let checked = entries.first.map { axString($0, "AXMenuItemMarkChar") == "\u{2713}" } ?? false
    var titles: [String] = []
    for item in entries { guard let title = axString(item, kAXTitleAttribute as String), !title.isEmpty else { break }; titles.append(title) }
    try close()
    return checked ? titles : []
}
