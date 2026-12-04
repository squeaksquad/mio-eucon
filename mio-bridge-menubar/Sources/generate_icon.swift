import AppKit
import Foundation

let outPath = CommandLine.arguments.dropFirst().first ?? "MIOBridgeIcon.png"
let size = NSSize(width: 1024, height: 1024)
let image = NSImage(size: size)

image.lockFocus()

let rect = NSRect(origin: .zero, size: size)
let bg = NSBezierPath(roundedRect: rect.insetBy(dx: 82, dy: 82), xRadius: 220, yRadius: 220)
NSColor(calibratedRed: 0.055, green: 0.075, blue: 0.105, alpha: 1.0).setFill()
bg.fill()

let shadow = NSShadow()
shadow.shadowColor = NSColor.black.withAlphaComponent(0.35)
shadow.shadowBlurRadius = 30
shadow.shadowOffset = NSSize(width: 0, height: -10)
NSGraphicsContext.current?.saveGraphicsState()
shadow.set()

let circleRect = NSRect(x: 202, y: 202, width: 620, height: 620)
let circle = NSBezierPath(ovalIn: circleRect)
NSColor(calibratedRed: 0.08, green: 0.78, blue: 0.38, alpha: 1.0).setFill()
circle.fill()

NSGraphicsContext.current?.restoreGraphicsState()

NSColor.white.withAlphaComponent(0.94).setStroke()
let ring = NSBezierPath(ovalIn: circleRect.insetBy(dx: 42, dy: 42))
ring.lineWidth = 34
ring.stroke()

let letter = "M" as NSString
let attrs: [NSAttributedString.Key: Any] = [
    .font: NSFont.systemFont(ofSize: 350, weight: .heavy),
    .foregroundColor: NSColor.white,
]
let letterSize = letter.size(withAttributes: attrs)
letter.draw(
    at: NSPoint(
        x: (size.width - letterSize.width) / 2,
        y: (size.height - letterSize.height) / 2 - 24
    ),
    withAttributes: attrs
)

image.unlockFocus()

guard
    let tiff = image.tiffRepresentation,
    let bitmap = NSBitmapImageRep(data: tiff),
    let png = bitmap.representation(using: .png, properties: [:])
else {
    fatalError("Could not render app icon")
}

try png.write(to: URL(fileURLWithPath: outPath))
