import CoreAudio
import Foundation

/// Makes the macOS volume keys and volume slider drive the MIOConsole3d
/// monitor level.
///
/// The MHLink CoreAudio driver mirrors the monitor controller's gain as the
/// device volume, but a volume set from macOS never reaches the monitor
/// controller: the level does not move and macOS is left showing a value that
/// was never applied. This watches the device volume and turns every change
/// that macOS originated into a small relative nudge sent through the bridge
/// (`setLevel`), the same path the Stream Deck dial uses.
///
/// A nudge, not the absolute value: one volume-key press asks the driver for
/// 1/16 of its 80 dB range (5 dB), and the slider can ask for +20 dB in one
/// drag. Only the direction of the request is used; the size is `stepDb`.
///
/// The level being stepped to is also written straight back to the device
/// volume. Without that, macOS shows its own 5 dB request until the driver
/// reseeds from the hardware up to half a second later, and the volume bar
/// overshoots and snaps back on every press.
final class VolumeForwarder {
    var stepDb: Double = 1
    var log: (String) -> Void = { _ in }

    private static let deviceUIDPrefix = "com.mhlabs.mhlink."
    private static let bridgeURL = URL(string: "ws://localhost:57432")!
    // The driver's volume control spans -60...+20 dB; the monitor level goes
    // further both ways and is reported clamped.
    private static let driverRangeDb = -60.0...20.0
    // The driver reseeds its volume from the hardware on a 500 ms tick, and
    // the bridge reports the same level change ~50 ms after it happens, so the
    // bridge normally knows first. When the tick wins, a change made on a knob
    // looks like a macOS request for a moment; wait this long for the bridge
    // to explain a change before treating it as one.
    private static let graceSeconds = 0.2
    private static let recentLevelSeconds = 1.5
    private static let minNudgeInterval = 0.05
    // A run of macOS requests ends this long after the last one; the device
    // volume is then checked against the monitor level one more time.
    private static let settleSeconds = 1.0
    private static let levelRangeDb = -96.0...30.0

    private var running = false
    private var device = AudioObjectID(kAudioObjectUnknown)
    private var socket: URLSessionWebSocketTask?
    private var monitorDb: Double?
    private var recentLevels: [(db: Double, at: Date)] = []
    private var lastNudgeAt = Date.distantPast
    // State of the current run of macOS requests. `targetDb` is the level the
    // run has stepped to so far (nil between runs). The first request of a run
    // is held for the grace period; steps arriving meanwhile are queued.
    private var targetDb: Double?
    private var confirmed = false
    private var queuedDelta = 0
    private var settleWork: DispatchWorkItem?

    private var volumeAddress = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyVolumeDecibels,
        mScope: kAudioDevicePropertyScopeOutput,
        mElement: kAudioObjectPropertyElementMain)
    private var devicesAddress = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    private lazy var volumeListener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
        self?.volumeChanged()
    }
    private lazy var devicesListener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
        self?.bindDevice()
    }

    func start() {
        guard !running else { return }
        running = true
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject), &devicesAddress, DispatchQueue.main, devicesListener)
        bindDevice()
        connect()
    }

    func stop() {
        guard running else { return }
        running = false
        AudioObjectRemovePropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject), &devicesAddress, DispatchQueue.main, devicesListener)
        unbindDevice()
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        monitorDb = nil
        recentLevels.removeAll()
        settleWork?.cancel()
        endRun()
    }

    // MARK: CoreAudio

    private func bindDevice() {
        let found = findDevice()
        guard found != device else { return }
        unbindDevice()
        device = found
        guard device != kAudioObjectUnknown else {
            log("volume: no MHLink audio device")
            return
        }
        AudioObjectAddPropertyListenerBlock(device, &volumeAddress, DispatchQueue.main, volumeListener)
        log("volume: watching MHLink device \(device)")
    }

    private func unbindDevice() {
        guard device != kAudioObjectUnknown else { return }
        AudioObjectRemovePropertyListenerBlock(device, &volumeAddress, DispatchQueue.main, volumeListener)
        device = AudioObjectID(kAudioObjectUnknown)
    }

    private func findDevice() -> AudioObjectID {
        var size: UInt32 = 0
        let system = AudioObjectID(kAudioObjectSystemObject)
        guard AudioObjectGetPropertyDataSize(system, &devicesAddress, 0, nil, &size) == noErr else {
            return AudioObjectID(kAudioObjectUnknown)
        }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &devicesAddress, 0, nil, &size, &ids) == noErr else {
            return AudioObjectID(kAudioObjectUnknown)
        }
        var uidAddress = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        for id in ids {
            var uid: Unmanaged<CFString>?
            var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
            guard AudioObjectGetPropertyData(id, &uidAddress, 0, nil, &uidSize, &uid) == noErr,
                  let value = uid?.takeRetainedValue() as String?,
                  value.hasPrefix(Self.deviceUIDPrefix),
                  AudioObjectHasProperty(id, &volumeAddress) else { continue }
            return id
        }
        return AudioObjectID(kAudioObjectUnknown)
    }

    private func readVolumeDb() -> Double? {
        var value: Float32 = 0
        var size = UInt32(MemoryLayout<Float32>.size)
        guard device != kAudioObjectUnknown,
              AudioObjectGetPropertyData(device, &volumeAddress, 0, nil, &size, &value) == noErr else { return nil }
        return Double(value)
    }

    private func writeVolumeDb(_ db: Double) {
        guard device != kAudioObjectUnknown else { return }
        var value = Float32(Self.clamped(db))
        AudioObjectSetPropertyData(device, &volumeAddress, 0, nil, UInt32(MemoryLayout<Float32>.size), &value)
    }

    private func volumeChanged() {
        guard let requested = readVolumeDb() else { return }

        if let target = targetDb {
            // Mid-run. Our own write-back coming round:
            if abs(requested - Self.clamped(target)) < 0.6 { return }
            // The driver reseeding with a level the run has already moved
            // past: keep the bar on the target instead of letting it dip.
            if isMonitorLevel(requested) {
                writeVolumeDb(target)
                return
            }
            let now = Date()
            guard now.timeIntervalSince(lastNudgeAt) >= Self.minNudgeInterval else {
                writeVolumeDb(target)
                return
            }
            lastNudgeAt = now
            let delta = step(toward: requested, from: target)
            if confirmed { send(delta) } else { queuedDelta += delta }
            return
        }

        guard let current = monitorDb, !isMonitorLevel(requested) else { return }
        lastNudgeAt = Date()
        confirmed = false
        queuedDelta = 0
        let delta = step(toward: requested, from: current)
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.graceSeconds) { [weak self] in
            self?.confirmRun(startedAt: current, firstDelta: delta)
        }
    }

    /// Moves the run's target one step toward what macOS asked for, shows it
    /// on the device volume, and returns the step's direction.
    private func step(toward requested: Double, from base: Double) -> Int {
        let delta = requested > Self.clamped(base) ? 1 : -1
        let target = min(Self.levelRangeDb.upperBound, max(Self.levelRangeDb.lowerBound, base + Double(delta) * stepDb))
        targetDb = target
        writeVolumeDb(target)
        scheduleSettle()
        return delta
    }

    private func confirmRun(startedAt: Double, firstDelta: Int) {
        guard running, targetDb != nil, !confirmed else { return }
        guard monitorDb == startedAt else {
            // The monitor level moved during the grace period and nothing was
            // sent yet, so that was a knob: the "request" was the driver
            // mirroring it ahead of the bridge.
            settle()
            return
        }
        confirmed = true
        send(firstDelta + queuedDelta)
        queuedDelta = 0
    }

    private func send(_ delta: Int) {
        guard delta != 0 else { return }
        let message = "{\"type\":\"setLevel\",\"delta\":\(delta),\"stepDb\":\(stepDb),\"ts\":\(Int(Date().timeIntervalSince1970 * 1000))}"
        socket?.send(.string(message)) { [weak self] error in
            if let error { DispatchQueue.main.async { self?.log("volume: send failed: \(error.localizedDescription)") } }
        }
        log("volume: macOS volume request -> nudge \(delta > 0 ? "+" : "")\(Double(delta) * stepDb) dB")
    }

    private func scheduleSettle() {
        settleWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.settle() }
        settleWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.settleSeconds, execute: work)
    }

    /// Ends the run and makes the device volume show the monitor level, in
    /// case a step did not take (level limit, bridge down) or was cancelled.
    private func settle() {
        endRun()
        guard running, let current = monitorDb, let shown = readVolumeDb(),
              abs(shown - Self.clamped(current)) >= 0.6 else { return }
        writeVolumeDb(current)
    }

    private func endRun() {
        targetDb = nil
        confirmed = false
        queuedDelta = 0
    }

    /// True when a device volume is just the driver mirroring the monitor
    /// level (now, or a moment ago: a reseed can lag the bridge by a tick).
    private func isMonitorLevel(_ db: Double) -> Bool {
        let cutoff = Date().addingTimeInterval(-Self.recentLevelSeconds)
        recentLevels.removeAll { $0.at < cutoff }
        let candidates = recentLevels.map(\.db) + (monitorDb.map { [$0] } ?? [])
        return candidates.contains { abs(Self.clamped($0) - db) < 0.6 }
    }

    private static func clamped(_ db: Double) -> Double {
        min(driverRangeDb.upperBound, max(driverRangeDb.lowerBound, db))
    }

    // MARK: Bridge WebSocket

    private func connect() {
        guard running else { return }
        let task = URLSession.shared.webSocketTask(with: Self.bridgeURL)
        socket = task
        task.resume()
        receive(on: task)
    }

    private func receive(on task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.socket === task else { return }
                switch result {
                case .success(let message):
                    if case .string(let text) = message { self.handle(text) }
                    self.receive(on: task)
                case .failure:
                    // Bridge not running (yet) or restarted: the level is
                    // unknown until the next snapshot.
                    self.socket = nil
                    self.monitorDb = nil
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
                        if self?.socket == nil { self?.connect() }
                    }
                }
            }
        }
    }

    private func handle(_ text: String) {
        guard let json = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return }
        var level: Any?
        switch json["type"] as? String {
        case "snapshot":
            level = (json["state"] as? [String: Any])?["level"]
        case "update":
            switch json["field"] as? String {
            case "level": level = json["value"]
            case "levelStep": level = json["level"]
            default: return
            }
        default:
            return
        }
        let parsed = (level as? Double) ?? (level as? String).flatMap { Double($0) }
        guard let db = parsed, db != monitorDb else { return }
        if let previous = monitorDb {
            recentLevels.append((previous, Date()))
        } else if targetDb == nil {
            // First level after (re)connecting: fix a volume macOS changed
            // while nothing was forwarding.
            scheduleSettle()
        }
        monitorDb = db
    }
}
