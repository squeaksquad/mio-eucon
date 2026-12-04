import AppKit
import Foundation

private let bridgeLabel = "com.bryand.mio-bridge"
private let gridLabel = "com.bryand.mio-grid"
private let menuAppName = "MIO Bridge"

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var menu: NSMenu!
    private var statusMenuItem: NSMenuItem!
    private var gridStatusMenuItem: NSMenuItem!
    private var useGridMenuItem: NSMenuItem!
    private var gridKnobControlMenuItem: NSMenuItem!
    private var gridStepMenuItems: [String: NSMenuItem] = [:]
    private var startOnLoginMenuItem: NSMenuItem!
    private var systemVolumeMenuItem: NSMenuItem!
    private var systemVolumeStepMenuItems: [String: NSMenuItem] = [:]
    private let volumeForwarder = VolumeForwarder()
    private var bridgeDir: String = ""
    private var gridDir: String = ""
    private var menuLogPath: String {
        NSString(string: "~/Library/Logs/mio-bridge/menubar.log").expandingTildeInPath
    }
    private var logDir: String {
        NSString(string: "~/Library/Logs/mio-bridge").expandingTildeInPath
    }
    private var launchAgentPath: String {
        NSString(string: "~/Library/LaunchAgents/\(bridgeLabel).plist").expandingTildeInPath
    }
    private var gridLaunchAgentPath: String {
        NSString(string: "~/Library/LaunchAgents/\(gridLabel).plist").expandingTildeInPath
    }
    private var timer: Timer?
    private var useGrid: Bool {
        UserDefaults.standard.object(forKey: "UseIntechGrid") as? Bool ?? true
    }
    private var gridKnobControlEnabled: Bool {
        UserDefaults.standard.object(forKey: "GridKnobControlEnabled") as? Bool ?? false
    }
    private var gridLevelStepDb: String {
        UserDefaults.standard.string(forKey: "GridLevelStepDb") ?? "1.5"
    }
    private var systemVolumeEnabled: Bool {
        UserDefaults.standard.object(forKey: "SystemVolumeControlEnabled") as? Bool ?? true
    }
    private var systemVolumeStepDb: String {
        UserDefaults.standard.string(forKey: "SystemVolumeStepDb") ?? "1"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        bridgeDir = resolveBridgeDir()
        gridDir = resolveGridDir()
        log("applicationDidFinishLaunching bridgeDir=\(bridgeDir) gridDir=\(gridDir)")

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.isVisible = true
        statusItem.button?.image = makeStatusIcon(running: false)
        statusItem.button?.toolTip = "MIO Bridge"
        statusItem.button?.appearsDisabled = false
        log("statusItem created button=\(statusItem.button != nil)")

        buildMenu()
        volumeForwarder.log = { [weak self] message in self?.log(message) }
        applySystemVolumeSettings()
        refreshStatus()
        timer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            self?.refreshStatus()
        }
    }

    private func buildMenu() {
        menu = NSMenu()
        statusMenuItem = NSMenuItem(title: "Checking bridge...", action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)
        gridStatusMenuItem = NSMenuItem(title: "Checking Grid bridge...", action: nil, keyEquivalent: "")
        gridStatusMenuItem.isEnabled = false
        menu.addItem(gridStatusMenuItem)
        menu.addItem(.separator())

        menu.addItem(NSMenuItem(title: "Start Bridge", action: #selector(startBridge), keyEquivalent: "s"))
        menu.addItem(NSMenuItem(title: "Restart Bridge", action: #selector(restartBridge), keyEquivalent: "r"))
        menu.addItem(NSMenuItem(title: "Stop Bridge", action: #selector(stopBridge), keyEquivalent: ""))
        menu.addItem(.separator())

        systemVolumeMenuItem = NSMenuItem(title: "macOS Volume Controls Monitor Level", action: #selector(toggleSystemVolume), keyEquivalent: "")
        menu.addItem(systemVolumeMenuItem)
        menu.addItem(makeSystemVolumeStepMenu())
        menu.addItem(.separator())

        useGridMenuItem = NSMenuItem(title: "Use Intech Grid", action: #selector(toggleUseGrid), keyEquivalent: "")
        menu.addItem(useGridMenuItem)
        gridKnobControlMenuItem = NSMenuItem(title: "Grid Controls Monitor Level", action: #selector(toggleGridKnobControl), keyEquivalent: "")
        menu.addItem(gridKnobControlMenuItem)
        menu.addItem(makeGridStepMenu())
        menu.addItem(NSMenuItem(title: "Start Grid Bridge", action: #selector(startGridBridge), keyEquivalent: "g"))
        menu.addItem(NSMenuItem(title: "Restart Grid Bridge", action: #selector(restartGridBridge), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Stop Grid Bridge", action: #selector(stopGridBridge), keyEquivalent: ""))
        menu.addItem(.separator())

        menu.addItem(NSMenuItem(title: "Open Logs Folder", action: #selector(openLogsFolder), keyEquivalent: "l"))
        menu.addItem(NSMenuItem(title: "Open stdout.log", action: #selector(openStdoutLog), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Open stderr.log", action: #selector(openStderrLog), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Open grid-stdout.log", action: #selector(openGridStdoutLog), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Open grid-stderr.log", action: #selector(openGridStderrLog), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Tail Logs in Terminal", action: #selector(tailLogs), keyEquivalent: "t"))
        menu.addItem(.separator())

        menu.addItem(NSMenuItem(title: "Install/Reinstall LaunchAgent", action: #selector(installLaunchAgent), keyEquivalent: "i"))
        menu.addItem(NSMenuItem(title: "Install/Reinstall Grid LaunchAgent", action: #selector(installGridLaunchAgent), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Open Bridge Folder", action: #selector(openBridgeFolder), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Open Grid Folder", action: #selector(openGridFolder), keyEquivalent: ""))
        menu.addItem(.separator())

        startOnLoginMenuItem = NSMenuItem(title: "Start on Login", action: #selector(toggleStartOnLogin), keyEquivalent: "")
        menu.addItem(startOnLoginMenuItem)
        menu.addItem(.separator())

        menu.addItem(NSMenuItem(title: "Quit Menu App", action: #selector(quit), keyEquivalent: "q"))
        statusItem.menu = menu
    }

    private func resolveBridgeDir() -> String {
        if let configured = Bundle.main.object(forInfoDictionaryKey: "MIOBridgeDirectory") as? String,
           !configured.isEmpty,
           FileManager.default.fileExists(atPath: "\(configured)/src/index.js") {
            return configured
        }

        let candidates = [
            "\(Bundle.main.bundlePath)/Contents/Resources/mio-bridge",
            NSString(string: "~/Downloads/mio-eucon/mio-bridge").expandingTildeInPath
        ]
        for candidate in candidates where FileManager.default.fileExists(atPath: "\(candidate)/src/index.js") {
            return candidate
        }
        return candidates[0]
    }

    private func resolveGridDir() -> String {
        let candidates = [
            "\(Bundle.main.bundlePath)/Contents/Resources/mio-grid",
            NSString(string: "~/Downloads/mio-eucon/mio-grid").expandingTildeInPath
        ]
        for candidate in candidates where FileManager.default.fileExists(atPath: "\(candidate)/grid-bridge.js") {
            return candidate
        }
        return candidates[0]
    }

    private func refreshStatus() {
        let running = isBridgeRunning()
        let gridRunning = isGridBridgeRunning()
        let gridEnabled = useGrid
        statusItem.button?.title = ""
        statusItem.button?.image = makeStatusIcon(running: running && (!gridEnabled || gridRunning))
        statusItem.button?.toolTip = gridEnabled
            ? "MIO Bridge: \(running ? "Running" : "Stopped")\nGrid Bridge: \(gridRunning ? "Running" : "Stopped")"
            : "MIO Bridge: \(running ? "Running" : "Stopped")\nGrid Bridge: Disabled"
        statusMenuItem.title = running ? "Bridge: Running" : "Bridge: Stopped"
        gridStatusMenuItem.title = gridEnabled
            ? (gridRunning ? "Grid Bridge: Running" : "Grid Bridge: Stopped")
            : "Grid Bridge: Disabled"
        useGridMenuItem?.state = gridEnabled ? .on : .off
        gridKnobControlMenuItem?.state = gridKnobControlEnabled ? .on : .off
        for (value, item) in gridStepMenuItems {
            item.state = value == gridLevelStepDb ? .on : .off
        }
        systemVolumeMenuItem?.state = systemVolumeEnabled ? .on : .off
        for (value, item) in systemVolumeStepMenuItems {
            item.state = value == systemVolumeStepDb ? .on : .off
        }
        startOnLoginMenuItem?.state = isStartOnLoginEnabled() ? .on : .off
    }

    private func makeSystemVolumeStepMenu() -> NSMenuItem {
        let item = NSMenuItem(title: "macOS Volume Step", action: nil, keyEquivalent: "")
        let submenu = NSMenu()
        for value in ["1", "2", "3"] {
            let stepItem = NSMenuItem(title: "\(value) dB", action: #selector(selectSystemVolumeStep(_:)), keyEquivalent: "")
            stepItem.representedObject = value
            submenu.addItem(stepItem)
            systemVolumeStepMenuItems[value] = stepItem
        }
        item.submenu = submenu
        return item
    }

    private func applySystemVolumeSettings() {
        volumeForwarder.stepDb = Double(systemVolumeStepDb) ?? 1
        if systemVolumeEnabled {
            volumeForwarder.start()
        } else {
            volumeForwarder.stop()
        }
    }

    @objc private func toggleSystemVolume() {
        UserDefaults.standard.set(!systemVolumeEnabled, forKey: "SystemVolumeControlEnabled")
        applySystemVolumeSettings()
        refreshStatus()
    }

    @objc private func selectSystemVolumeStep(_ sender: NSMenuItem) {
        guard let value = sender.representedObject as? String else { return }
        UserDefaults.standard.set(value, forKey: "SystemVolumeStepDb")
        applySystemVolumeSettings()
        refreshStatus()
    }

    private func makeGridStepMenu() -> NSMenuItem {
        let item = NSMenuItem(title: "Grid Level Step", action: nil, keyEquivalent: "")
        let submenu = NSMenu()
        let steps = [
            ("0.5", "0.5 dB"),
            ("1", "1 dB"),
            ("1.5", "1.5 dB"),
            ("2", "2 dB"),
            ("3", "3 dB"),
        ]
        for (value, title) in steps {
            let stepItem = NSMenuItem(title: title, action: #selector(selectGridLevelStep(_:)), keyEquivalent: "")
            stepItem.representedObject = value
            submenu.addItem(stepItem)
            gridStepMenuItems[value] = stepItem
        }
        item.submenu = submenu
        return item
    }

    private func log(_ message: String) {
        let line = "\(Date()) \(message)\n"
        try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        if let data = line.data(using: .utf8) {
            if FileManager.default.fileExists(atPath: menuLogPath),
               let handle = try? FileHandle(forWritingTo: URL(fileURLWithPath: menuLogPath)) {
                defer { try? handle.close() }
                try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            } else {
                FileManager.default.createFile(atPath: menuLogPath, contents: data)
            }
        }
    }

    private func makeStatusIcon(running: Bool) -> NSImage {
        let size = NSSize(width: 20, height: 20)
        let image = NSImage(size: size)
        image.lockFocus()

        NSColor.clear.setFill()
        NSRect(origin: .zero, size: size).fill()

        let fillColor = running ? NSColor.systemGreen : NSColor.systemRed
        fillColor.setFill()
        let outer = NSBezierPath(ovalIn: NSRect(x: 1.5, y: 1.5, width: 17.0, height: 17.0))
        outer.fill()

        let letter = "M" as NSString
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11.0, weight: .bold),
            .foregroundColor: NSColor.white,
        ]
        let letterSize = letter.size(withAttributes: attrs)
        letter.draw(
            at: NSPoint(x: (size.width - letterSize.width) / 2.0, y: 4.5),
            withAttributes: attrs
        )

        image.unlockFocus()
        image.isTemplate = false
        return image
    }

    private func isBridgeRunning() -> Bool {
        isLaunchAgentRunning(bridgeLabel)
    }

    private func isGridBridgeRunning() -> Bool {
        isLaunchAgentRunning(gridLabel)
    }

    private func isLaunchAgentRunning(_ label: String) -> Bool {
        let result = run("/bin/launchctl", ["print", "gui/\(getuid())/\(label)"])
        return result.status == 0 && result.output.contains("state = running")
    }

    @objc private func startBridge() {
        if !FileManager.default.fileExists(atPath: launchAgentPath) {
            installLaunchAgent()
            return
        }
        let result = run("/bin/launchctl", ["bootstrap", "gui/\(getuid())", launchAgentPath])
        if result.status != 0 && !result.output.contains("already bootstrapped") {
            showCommandAlert(title: "Could Not Start Bridge", output: result.output)
        }
        _ = run("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/\(bridgeLabel)"])
        refreshStatus()
    }

    @objc private func restartBridge() {
        if !FileManager.default.fileExists(atPath: launchAgentPath) {
            installLaunchAgent()
            return
        }
        let result = run("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/\(bridgeLabel)"])
        if result.status != 0 {
            _ = run("/bin/launchctl", ["bootstrap", "gui/\(getuid())", launchAgentPath])
            _ = run("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/\(bridgeLabel)"])
        }
        refreshStatus()
    }

    @objc private func stopBridge() {
        let result = run("/bin/launchctl", ["bootout", "gui/\(getuid())/\(bridgeLabel)"])
        if result.status != 0 && !result.output.contains("No such process") {
            showCommandAlert(title: "Could Not Stop Bridge", output: result.output)
        }
        refreshStatus()
    }

    @objc private func startGridBridge() {
        if !FileManager.default.fileExists(atPath: gridLaunchAgentPath) {
            installGridLaunchAgent()
            return
        }
        let result = run("/bin/launchctl", ["bootstrap", "gui/\(getuid())", gridLaunchAgentPath])
        if result.status != 0 && !result.output.contains("already bootstrapped") {
            showCommandAlert(title: "Could Not Start Grid Bridge", output: result.output)
        }
        _ = run("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/\(gridLabel)"])
        refreshStatus()
    }

    @objc private func restartGridBridge() {
        if !FileManager.default.fileExists(atPath: gridLaunchAgentPath) {
            installGridLaunchAgent()
            return
        }
        let result = run("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/\(gridLabel)"])
        if result.status != 0 {
            _ = run("/bin/launchctl", ["bootstrap", "gui/\(getuid())", gridLaunchAgentPath])
            _ = run("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/\(gridLabel)"])
        }
        refreshStatus()
    }

    @objc private func stopGridBridge() {
        let result = run("/bin/launchctl", ["bootout", "gui/\(getuid())/\(gridLabel)"])
        if result.status != 0 && !result.output.contains("No such process") {
            showCommandAlert(title: "Could Not Stop Grid Bridge", output: result.output)
        }
        refreshStatus()
    }

    @objc private func toggleUseGrid() {
        let next = !useGrid
        UserDefaults.standard.set(next, forKey: "UseIntechGrid")
        refreshStatus()
    }

    @objc private func toggleGridKnobControl() {
        let next = !gridKnobControlEnabled
        UserDefaults.standard.set(next, forKey: "GridKnobControlEnabled")
        if FileManager.default.fileExists(atPath: gridLaunchAgentPath) {
            installGridLaunchAgent()
        } else {
            refreshStatus()
        }
    }

    @objc private func selectGridLevelStep(_ sender: NSMenuItem) {
        guard let value = sender.representedObject as? String else { return }
        UserDefaults.standard.set(value, forKey: "GridLevelStepDb")
        if FileManager.default.fileExists(atPath: gridLaunchAgentPath) {
            installGridLaunchAgent()
        } else {
            refreshStatus()
        }
    }

    @objc private func installLaunchAgent() {
        let script = "\(bridgeDir)/launchagent/install.sh"
        guard FileManager.default.fileExists(atPath: script) else {
            showCommandAlert(title: "Install Script Missing", output: script)
            return
        }

        let result = run("/bin/bash", [script])
        if result.status != 0 {
            showCommandAlert(title: "LaunchAgent Install Failed", output: result.output)
        }
        refreshStatus()
    }

    @objc private func installGridLaunchAgent() {
        guard FileManager.default.fileExists(atPath: "\(gridDir)/grid-bridge.js") else {
            showCommandAlert(title: "Grid Bridge Missing", output: gridDir)
            return
        }
        guard let node = resolveNodeBinary() else {
            showCommandAlert(title: "Node.js Missing", output: "Install Node.js 20+ and try again.")
            return
        }

        ensureLogDir()
        let plist = gridLaunchAgentPlist(node: node)
        do {
            try FileManager.default.createDirectory(
                atPath: NSString(string: "~/Library/LaunchAgents").expandingTildeInPath,
                withIntermediateDirectories: true
            )
            try plist.write(toFile: gridLaunchAgentPath, atomically: true, encoding: .utf8)
        } catch {
            showCommandAlert(title: "Grid LaunchAgent Install Failed", output: error.localizedDescription)
            return
        }

        if !FileManager.default.fileExists(atPath: "\(gridDir)/node_modules") {
            let npm = node.replacingOccurrences(of: "/node", with: "/npm")
            if FileManager.default.fileExists(atPath: npm) {
                let result = run(npm, ["install"], workingDirectory: gridDir)
                if result.status != 0 {
                    showCommandAlert(title: "Grid npm install Failed", output: result.output)
                    return
                }
            }
        }

        _ = run("/bin/launchctl", ["bootout", "gui/\(getuid())/\(gridLabel)"])
        _ = run("/bin/launchctl", ["bootstrap", "gui/\(getuid())", gridLaunchAgentPath])
        _ = run("/bin/launchctl", ["enable", "gui/\(getuid())/\(gridLabel)"])
        _ = run("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/\(gridLabel)"])
        refreshStatus()
    }

    @objc private func openLogsFolder() {
        ensureLogDir()
        NSWorkspace.shared.open(URL(fileURLWithPath: logDir))
    }

    @objc private func openStdoutLog() {
        openLogFile("stdout.log")
    }

    @objc private func openStderrLog() {
        openLogFile("stderr.log")
    }

    @objc private func openGridStdoutLog() {
        openLogFile("grid-stdout.log")
    }

    @objc private func openGridStderrLog() {
        openLogFile("grid-stderr.log")
    }

    private func openLogFile(_ name: String) {
        ensureLogDir()
        let file = "\(logDir)/\(name)"
        if !FileManager.default.fileExists(atPath: file) {
            FileManager.default.createFile(atPath: file, contents: nil)
        }
        NSWorkspace.shared.open(URL(fileURLWithPath: file))
    }

    @objc private func tailLogs() {
        ensureLogDir()
        let command = "tail -f \(shellQuote("\(logDir)/stdout.log")) \(shellQuote("\(logDir)/stderr.log")) \(shellQuote("\(logDir)/grid-stdout.log")) \(shellQuote("\(logDir)/grid-stderr.log"))"
        let script = """
        tell application "Terminal"
          activate
          do script "\(appleScriptEscaped(command))"
        end tell
        """
        _ = run("/usr/bin/osascript", ["-e", script])
    }

    @objc private func openBridgeFolder() {
        NSWorkspace.shared.open(URL(fileURLWithPath: bridgeDir))
    }

    @objc private func openGridFolder() {
        NSWorkspace.shared.open(URL(fileURLWithPath: gridDir))
    }

    @objc private func toggleStartOnLogin() {
        if isStartOnLoginEnabled() {
            let result = runLoginItemScript("""
            tell application "System Events"
              delete every login item whose path is "\(appleScriptEscaped(Bundle.main.bundlePath))"
              delete every login item whose name is "\(menuAppName)"
            end tell
            """)
            if result.status != 0 {
                showCommandAlert(title: "Could Not Disable Start on Login", output: result.output)
            }
        } else {
            let result = runLoginItemScript("""
            tell application "System Events"
              make login item at end with properties {path:"\(appleScriptEscaped(Bundle.main.bundlePath))", hidden:false}
            end tell
            """)
            if result.status != 0 {
                showCommandAlert(title: "Could Not Enable Start on Login", output: result.output)
            }
        }
        refreshStatus()
    }

    private func isStartOnLoginEnabled() -> Bool {
        let result = runLoginItemScript("""
        tell application "System Events"
          exists login item "\(menuAppName)"
        end tell
        """)
        return result.output.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().contains("true")
    }

    private func resolveNodeBinary() -> String? {
        let candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
            NSString(string: "~/.volta/bin/node").expandingTildeInPath,
            NSString(string: "~/.asdf/shims/node").expandingTildeInPath,
        ]
        for candidate in candidates where FileManager.default.isExecutableFile(atPath: candidate) {
            return candidate
        }
        let which = run("/usr/bin/which", ["node"])
        if which.status == 0 {
            let value = which.output.trimmingCharacters(in: .whitespacesAndNewlines)
            if !value.isEmpty { return value }
        }
        return nil
    }

    private func gridLaunchAgentPlist(node: String) -> String {
        """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
          "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
          <key>Label</key>
          <string>\(gridLabel)</string>
          <key>ProgramArguments</key>
          <array>
            <string>\(xmlEscaped(node))</string>
            <string>\(xmlEscaped("\(gridDir)/grid-bridge.js"))</string>
          </array>
          <key>WorkingDirectory</key>
          <string>\(xmlEscaped(gridDir))</string>
          <key>RunAtLoad</key>
          <true/>
          <key>KeepAlive</key>
          <true/>
          <key>ThrottleInterval</key>
          <integer>5</integer>
          <key>StandardOutPath</key>
          <string>\(xmlEscaped("\(logDir)/grid-stdout.log"))</string>
          <key>StandardErrorPath</key>
          <string>\(xmlEscaped("\(logDir)/grid-stderr.log"))</string>
          <key>EnvironmentVariables</key>
          <dict>
            <key>PATH</key>
            <string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin</string>
            <key>MIO_GRID_ENABLE_KNOB_CONTROL</key>
            <string>\(gridKnobControlEnabled ? "1" : "0")</string>
            <key>MIO_GRID_LEVEL_STEP_DB</key>
            <string>\(xmlEscaped(gridLevelStepDb))</string>
            <key>MIO_GRID_ECHO_GAIN</key>
            <string>1</string>
          </dict>
        </dict>
        </plist>
        """
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }

    private func ensureLogDir() {
        try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
    }

    private func run(_ executable: String, _ arguments: [String], workingDirectory: String? = nil) -> (status: Int32, output: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        if let workingDirectory {
            process.currentDirectoryURL = URL(fileURLWithPath: workingDirectory)
        }

        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe

        do {
            try process.run()
        } catch {
            return (1, error.localizedDescription)
        }
        process.waitUntilExit()

        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        let output = String(data: data, encoding: .utf8) ?? ""
        return (process.terminationStatus, output)
    }

    private func runLoginItemScript(_ source: String) -> (status: Int32, output: String) {
        run("/usr/bin/osascript", ["-e", source])
    }

    private func showCommandAlert(title: String, output: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = output.isEmpty ? "No additional output." : output
        alert.alertStyle = .warning
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    private func shellQuote(_ value: String) -> String {
        return "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    private func appleScriptEscaped(_ value: String) -> String {
        value
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
    }

    private func xmlEscaped(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&apos;")
    }
}

private let app = NSApplication.shared
private let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
