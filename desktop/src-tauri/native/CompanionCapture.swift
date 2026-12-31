import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit

// Output is a little-endian Double carrying the source scale followed by a PNG.
@available(macOS 14.0, *)
final class CaptureObserver: NSObject, SCContentSharingPickerObserver {
    private let picker = SCContentSharingPicker.shared
    private let mode: SCContentSharingPickerMode
    private var selected = false
    private var finishing = false

    init(mode: SCContentSharingPickerMode) {
        self.mode = mode
    }

    func run() {
        var options = SCContentSharingPickerConfiguration()
        options.allowedPickerModes = mode
        options.allowsChangingSelectedContent = false
        picker.defaultConfiguration = options
        picker.maximumStreamCount = 1
        picker.add(self)
        picker.isActive = true
        picker.present()
        DispatchQueue.main.asyncAfter(deadline: .now() + 75) { [weak self] in
            if self?.selected == false { self?.finish(4) }
        }
    }

    func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        DispatchQueue.main.async { self.finish(2) }
    }

    func contentSharingPickerStartDidFailWithError(_ error: Error) {
        DispatchQueue.main.async { self.finish(Self.exitCode(for: error)) }
    }

    func contentSharingPicker(
        _ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?
    ) {
        DispatchQueue.main.async {
            guard !self.selected, !self.finishing else { return }
            self.selected = true
            self.takeScreenshot(filter: filter)
        }
    }

    private func takeScreenshot(filter: SCContentFilter) {
        let rect = filter.contentRect
        let scale = Double(filter.pointPixelScale)
        let width = (Double(rect.width) * scale).rounded()
        let height = (Double(rect.height) * scale).rounded()
        guard scale.isFinite, scale > 0, width >= 1, height >= 1, width <= 16_384, height <= 16_384,
              width * height <= 40_000_000 else { finish(1); return }
        let config = SCStreamConfiguration()
        config.width = Int(width)
        config.height = Int(height)
        config.showsCursor = false
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, error in
            DispatchQueue.main.async {
                if let error {
                    self.finish(Self.exitCode(for: error))
                } else if let image {
                    self.finish(0, image: image, scale: scale)
                } else {
                    self.finish(1)
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in self?.finish(4) }
    }

    private static func exitCode(for error: Error) -> Int32 {
        let error = error as NSError
        guard error.domain == SCStreamError.errorDomain else { return 1 }
        switch SCStreamError.Code(rawValue: error.code) {
        case .some(.userDeclined): return 3
        case .some(.userStopped): return 2
        default: return 1
        }
    }

    private func finish(_ code: Int32, image: CGImage? = nil, scale: Double = 0) {
        guard !finishing else { return }
        finishing = true
        picker.remove(self)
        picker.isActive = false
        guard code == 0 else { exit(code) }
        guard let image, image.width <= 16_384, image.height <= 16_384, image.width * image.height <= 40_000_000,
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
              png.count <= 164 * 1024 * 1024 else { exit(1) }
        var metadata = scale.bitPattern.littleEndian
        withUnsafeBytes(of: &metadata) { FileHandle.standardOutput.write(Data($0)) }
        FileHandle.standardOutput.write(png)
        exit(0)
    }
}

@main
struct CompanionCapture {
    static func main() {
        guard #available(macOS 14.0, *) else { exit(1) }
        let arguments = Array(CommandLine.arguments.dropFirst())
        if arguments == ["--probe"] { exit(0) }
        let mode: SCContentSharingPickerMode
        switch arguments {
        case ["window"]: mode = .singleWindow
        case ["display"]: mode = .singleDisplay
        default: exit(1)
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let observer = CaptureObserver(mode: mode)
        DispatchQueue.main.async { observer.run() }
        withExtendedLifetime(observer) { app.run() }
    }
}
