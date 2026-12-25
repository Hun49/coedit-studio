import Cocoa
import ApplicationServices
import CoreGraphics
import Foundation

func jsonOut(_ obj: Any) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("{\"ok\":false,\"error\":\"json_encode_failed\"}")
    }
}

func fail(_ code: String, _ message: String = "") -> Never {
    var obj: [String: Any] = ["ok": false, "error": code]
    if !message.isEmpty { obj["message"] = message }
    jsonOut(obj)
    exit(0)
}

func runningRegularApps() -> [NSRunningApplication] {
    return NSWorkspace.shared.runningApplications.filter {
        $0.activationPolicy == .regular && !($0.localizedName ?? "").isEmpty
    }
}

func quartzWindows() -> [[String: Any]] {
    let opts: CGWindowListOption = [.optionAll, .excludeDesktopElements]
    guard let infoList = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var out: [[String: Any]] = []
    for w in infoList {
        let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        guard let bounds = w[kCGWindowBounds as String] as? [String: Any] else { continue }
        let x = Int((bounds["X"] as? Double) ?? 0)
        let y = Int((bounds["Y"] as? Double) ?? 0)
        let width = Int((bounds["Width"] as? Double) ?? 0)
        let height = Int((bounds["Height"] as? Double) ?? 0)
        if width <= 20 || height <= 20 { continue }
        let pid = (w[kCGWindowOwnerPID as String] as? Int32) ?? 0
        let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (w[kCGWindowName as String] as? String) ?? ""
        let onscreen = (w[kCGWindowIsOnscreen as String] as? Bool) ?? false
        out.append([
            "pid": Int(pid),
            "name": owner,
            "window_title": title,
            "onscreen": onscreen,
            "rect": [x, y, width, height],
        ])
    }
    return out.sorted { a, b in
        let ao = (a["onscreen"] as? Bool) == true ? 1 : 0
        let bo = (b["onscreen"] as? Bool) == true ? 1 : 0
        if ao != bo { return ao > bo }
        let ar = (a["rect"] as? [Int]) ?? [0, 0, 0, 0]
        let br = (b["rect"] as? [Int]) ?? [0, 0, 0, 0]
        return (ar[2] * ar[3]) > (br[2] * br[3])
    }
}

func findTargetApp(_ query: String) -> NSRunningApplication? {
    let clean = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if clean.isEmpty { return nil }
    let low = clean.lowercased()
    let qPids = Set(quartzWindows().compactMap { $0["pid"] as? Int })
    let matches = runningRegularApps().filter {
        let n = ($0.localizedName ?? "").lowercased()
        let b = ($0.bundleIdentifier ?? "").lowercased()
        return n == low || n.contains(low) || b.contains(low)
    }
    return matches.sorted { a, b in
        let aExact = (a.localizedName ?? "").lowercased() == low ? 1 : 0
        let bExact = (b.localizedName ?? "").lowercased() == low ? 1 : 0
        let aWin = qPids.contains(Int(a.processIdentifier)) ? 1 : 0
        let bWin = qPids.contains(Int(b.processIdentifier)) ? 1 : 0
        let aScore = (a.isActive ? 4 : 0) + aWin * 2 + aExact
        let bScore = (b.isActive ? 4 : 0) + bWin * 2 + bExact
        return aScore > bScore
    }.first
}

func axString(_ el: AXUIElement, _ attr: String) -> String {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let v = ref else {
        return ""
    }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return ""
}

func axBool(_ el: AXUIElement, _ attr: String, defaultVal: Bool = true) -> Bool {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let b = ref as? Bool else {
        return defaultVal
    }
    return b
}

func axRect(_ el: AXUIElement) -> [Int]? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let posVal = posRef, let sizeVal = sizeRef,
          CFGetTypeID(posVal) == AXValueGetTypeID(),
          CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sizeVal as! AXValue, .cgSize, &sz) else {
        return nil
    }
    let w = Int(round(sz.width))
    let h = Int(round(sz.height))
    if w <= 0 || h <= 0 { return nil }
    return [Int(round(pt.x)), Int(round(pt.y)), w, h]
}

func pickPrimaryAxWindow(_ axApp: AXUIElement) -> AXUIElement? {
    for attr in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
        var wRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, attr as CFString, &wRef) == .success, let w = wRef {
            let win = w as! AXUIElement
            if let r = axRect(win), r[2] > 50, r[3] > 50 {
                return win
            }
        }
    }
    var winsRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
       let wins = winsRef as? [AXUIElement] {
        var best: AXUIElement?
        var bestArea = 0
        for w in wins {
            guard let r = axRect(w), r[2] > 40, r[3] > 40 else { continue }
            var chRef: CFTypeRef?
            let childCount = (AXUIElementCopyAttributeValue(w, kAXChildrenAttribute as CFString, &chRef) == .success ? (chRef as? [AXUIElement])?.count ?? 0 : 0)
            let area = r[2] * r[3] + (childCount > 0 ? 1_000_000 : 0)
            if area > bestArea {
                bestArea = area
                best = w
            }
        }
        return best ?? wins.first
    }
    return nil
}

let interactiveRoles: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox",
    "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXCheckBox", "AXRadioButton",
    "AXSlider", "AXTab", "AXTabGroup", "AXLink", "AXToolbar", "AXDisclosureTriangle"
]

func walkAxElements(root: AXUIElement, maxNodes: Int, maxVisited: Int = 1800) -> [[String: Any]] {
    var results: [[String: Any]] = []
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var idx = 0
    var visited = 0

    while idx < queue.count && results.count < maxNodes && visited < maxVisited {
        let (el, depth) = queue[idx]
        idx += 1
        visited += 1

        let role = axString(el, kAXRoleAttribute)
        let title = axString(el, kAXTitleAttribute)
        let desc = axString(el, kAXDescriptionAttribute)
        let ident = axString(el, kAXIdentifierAttribute)
        let val = axString(el, kAXValueAttribute)
        let rect = axRect(el)

        let hasText = !title.isEmpty || !desc.isEmpty || !ident.isEmpty
        if depth > 0 && rect != nil && (interactiveRoles.contains(role) || (hasText && role != "AXWindow" && role != "AXGroup")) {
            let r = rect!
            let cx = r[0] + r[2] / 2
            let cy = r[1] + r[3] / 2
            let label = !title.isEmpty ? title : (!desc.isEmpty ? desc : ident)
            results.append([
                "depth": depth,
                "role": role,
                "name": label,
                "title": title,
                "description": desc,
                "identifier": ident,
                "value": String(val.prefix(120)),
                "enabled": axBool(el, kAXEnabledAttribute, defaultVal: true),
                "rect": r,
                "center": [cx, cy],
            ])
        }

        if depth < 11 {
            var chRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
               let children = chRef as? [AXUIElement] {
                for ch in children {
                    queue.append((ch, depth + 1))
                }
            }
        }
    }
    return results
}

func pressAxElement(root: AXUIElement, query: String, maxVisited: Int = 2200) -> [String: Any]? {
    let targetLow = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var idx = 0
    var visited = 0
    var fallbackHit: (AXUIElement, String, [Int])? = nil

    while idx < queue.count && visited < maxVisited {
        let (el, depth) = queue[idx]
        idx += 1
        visited += 1

        let role = axString(el, kAXRoleAttribute)
        let title = axString(el, kAXTitleAttribute)
        let desc = axString(el, kAXDescriptionAttribute)
        let ident = axString(el, kAXIdentifierAttribute)
        let rect = axRect(el)

        let candidates = [title, desc, ident].filter { !$0.isEmpty }
        let isExact = candidates.contains { $0.lowercased() == targetLow }
        let isSub = !isExact && candidates.contains { $0.lowercased().contains(targetLow) }

        if depth > 0 && (isExact || isSub) {
            let label = candidates.first ?? query
            if isExact && (interactiveRoles.contains(role) || rect != nil) {
                if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                    let r = rect ?? [0, 0, 0, 0]
                    return [
                        "ok": true,
                        "method": "AXPress",
                        "clicked_element": label,
                        "role": role,
                        "rect": r,
                        "center": r[2] > 0 ? [r[0] + r[2] / 2, r[1] + r[3] / 2] : [],
                    ]
                }
                if let r = rect {
                    return [
                        "ok": true,
                        "method": "bounds_fallback",
                        "clicked_element": label,
                        "role": role,
                        "rect": r,
                        "center": [r[0] + r[2] / 2, r[1] + r[3] / 2],
                    ]
                }
            } else if fallbackHit == nil, let r = rect {
                fallbackHit = (el, label, r)
            }
        }

        if depth < 12 {
            var chRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
               let children = chRef as? [AXUIElement] {
                for ch in children {
                    queue.append((ch, depth + 1))
                }
            }
        }
    }

    if let (el, label, r) = fallbackHit {
        if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
            return [
                "ok": true,
                "method": "AXPress",
                "clicked_element": label,
                "rect": r,
                "center": [r[0] + r[2] / 2, r[1] + r[3] / 2],
            ]
        }
        return [
            "ok": true,
            "method": "bounds_fallback",
            "clicked_element": label,
            "rect": r,
            "center": [r[0] + r[2] / 2, r[1] + r[3] / 2],
        ]
    }
    return nil
}

let args = CommandLine.arguments
let cmd = args.count > 1 ? args[1] : "windows"

switch cmd {
case "permissions":
    jsonOut([
        "ok": true,
        "accessibility": AXIsProcessTrusted(),
        "screen_recording": CGPreflightScreenCaptureAccess(),
    ])
case "windows":
    let qWins = quartzWindows()
    var byPid: [Int: [String: Any]] = [:]
    for w in qWins {
        let pid = (w["pid"] as? Int) ?? 0
        if pid > 0 && byPid[pid] == nil {
            byPid[pid] = w
        }
    }
    var list: [[String: Any]] = []
    for app in runningRegularApps() {
        let pid = Int(app.processIdentifier)
        let qw = byPid[pid]
        list.append([
            "name": app.localizedName ?? "",
            "pid": pid,
            "bundle_id": app.bundleIdentifier ?? "",
            "active": app.isActive,
            "window_title": (qw?["window_title"] as? String) ?? "",
            "rect": qw?["rect"] as Any,
        ])
    }
    jsonOut(["ok": true, "windows": list])
case "rect":
    let target = args.count > 2 ? args[2] : ""
    let low = target.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !low.isEmpty else { fail("window_title_required") }
    let qWins = quartzWindows()
    if let hit = qWins.first(where: {
        (($0["name"] as? String) ?? "").lowercased().contains(low) ||
        (($0["window_title"] as? String) ?? "").lowercased().contains(low)
    }) {
        jsonOut(["ok": true, "name": hit["name"] ?? "", "title": hit["window_title"] ?? "", "rect": hit["rect"] ?? []])
    } else if let app = findTargetApp(target) {
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        if let win = pickPrimaryAxWindow(axApp), let r = axRect(win) {
            jsonOut(["ok": true, "name": app.localizedName ?? target, "title": axString(win, kAXTitleAttribute), "rect": r])
        } else {
            fail("window_not_found")
        }
    } else {
        fail("window_not_found")
    }
case "focus":
    let target = args.count > 2 ? args[2] : ""
    guard let app = findTargetApp(target) else { fail("app_not_running", target) }
    let ok = app.activate(options: [.activateAllWindows])
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    if let win = pickPrimaryAxWindow(axApp) {
        AXUIElementPerformAction(win, kAXRaiseAction as CFString)
    }
    jsonOut(["ok": ok, "name": app.localizedName ?? target, "pid": Int(app.processIdentifier)])
case "tree":
    let target = args.count > 2 ? args[2] : ""
    let maxNodes = args.count > 3 ? max(1, Int(args[3]) ?? 80) : 80
    guard let app = findTargetApp(target) else { fail("app_not_running", target) }
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    usleep(40_000)
    guard let win = pickPrimaryAxWindow(axApp) else { fail("window_not_found", target) }
    let nodes = walkAxElements(root: win, maxNodes: maxNodes)
    jsonOut([
        "ok": true,
        "app_name": app.localizedName ?? target,
        "pid": Int(app.processIdentifier),
        "window_title": axString(win, kAXTitleAttribute),
        "window_rect": axRect(win) ?? [],
        "nodes_count": nodes.count,
        "nodes": nodes,
    ])
case "press":
    let target = args.count > 2 ? args[2] : ""
    let elQuery = args.count > 3 ? args[3] : ""
    guard !elQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { fail("element_name_required") }
    guard let app = findTargetApp(target) else { fail("app_not_running", target) }
    app.activate()
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    usleep(40_000)
    guard let win = pickPrimaryAxWindow(axApp) else { fail("window_not_found", target) }
    if let hit = pressAxElement(root: win, query: elQuery) {
        jsonOut(hit)
    } else {
        fail("element_not_found", elQuery)
    }
default:
    fail("unknown_command", cmd)
}
