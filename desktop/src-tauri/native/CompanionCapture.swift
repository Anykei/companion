import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

// Exit codes are consumed by the Tauri capture command. PNG goes exclusively to stdout.
@available(macOS 14.0, *)
final class CaptureObserver: NSObject, SCContentSharingPickerObserver, SCStreamOutput, SCStreamDelegate {
    private let picker = SCContentSharingPicker.shared
    private var stream: SCStream?
    private var selected = false
    private var finishing = false

    func run() {
        var options = SCContentSharingPickerConfiguration()
        options.allowedPickerModes = [.singleWindow, .singleDisplay]
        options.allowsChangingSelectedContent = false
        picker.defaultConfiguration = options
        picker.maximumStreamCount = 1
        picker.add(self)
        picker.isActive = true
        picker.present()
        DispatchQueue.main.asyncAfter(deadline: .now() + 75) { [weak self] in
            self?.finish(4)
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
            // Wait for the picker to disappear from a selected display before taking a frame.
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(250)) {
                self.start(filter: filter)
            }
        }
    }

    private func start(filter: SCContentFilter) {
        guard !finishing else { return }
        let rect = filter.contentRect
        let scale = CGFloat(filter.pointPixelScale)
        let width = (rect.width * scale).rounded()
        let height = (rect.height * scale).rounded()
        guard width >= 1, height >= 1, width <= 8192, height <= 8192,
              width * height <= 40_000_000 else { finish(1); return }

        let config = SCStreamConfiguration()
        config.width = Int(width)
        config.height = Int(height)
        config.showsCursor = false
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.minimumFrameInterval = CMTime(value: 1, timescale: 10)
        let capture = SCStream(filter: filter, configuration: config, delegate: self)
        do {
            try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: .main)
        } catch {
            finish(Self.exitCode(for: error))
            return
        }
        stream = capture
        capture.startCapture { error in
            if let error {
                DispatchQueue.main.async { self.finish(Self.exitCode(for: error)) }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            self?.finish(4)
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard !finishing, type == .screen, sample.isValid,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let status = attachments.first?[.status] as? Int,
              SCFrameStatus(rawValue: status) == .complete,
              let buffer = CMSampleBufferGetImageBuffer(sample) else { return }
        guard let image = Self.copyFrame(buffer) else { finish(1); return }
        finish(0, image: image)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        DispatchQueue.main.async { self.finish(Self.exitCode(for: error)) }
    }

    private static func copyFrame(_ buffer: CVPixelBuffer) -> CGImage? {
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
        guard CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA,
              width > 0, height > 0, width <= 8192, height <= 8192, width * height <= 40_000_000,
              bytesPerRow >= width * 4, bytesPerRow <= 8192 * 4,
              CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let address = CVPixelBufferGetBaseAddress(buffer) else { return nil }

        let bytes = address.assumingMemoryBound(to: UInt8.self)
        let visible = (0..<height).contains { row in
            stride(from: row * bytesPerRow, to: row * bytesPerRow + width * 4, by: 4).contains {
                bytes[$0] != 0 || bytes[$0 + 1] != 0 || bytes[$0 + 2] != 0
            }
        }
        guard visible else { return nil }

        let data = Data(bytes: address, count: bytesPerRow * height)
        guard let provider = CGDataProvider(data: data as CFData) else { return nil }
        let bitmap = CGBitmapInfo.byteOrder32Little.union(CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue))
        return CGImage(
            width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: bytesPerRow,
            space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: bitmap, provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        )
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

    private func finish(_ code: Int32, image: CGImage? = nil) {
        guard !finishing else { return }
        finishing = true
        guard let capture = stream else { terminate(code, image: image) }
        capture.stopCapture { error in
            DispatchQueue.main.async {
                if code == 0, error != nil { self.terminate(1) }
                self.terminate(code, image: image)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
            self.terminate(code == 0 ? 4 : code)
        }
    }

    private func terminate(_ code: Int32, image: CGImage? = nil) -> Never {
        stream = nil
        picker.isActive = false
        picker.remove(self)
        guard code == 0 else { exit(code) }
        guard let image,
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
              png.count <= 24 * 1024 * 1024 else { exit(1) }
        FileHandle.standardOutput.write(png)
        exit(0)
    }
}

@main
struct CompanionCapture {
    static func main() {
        guard #available(macOS 14.0, *) else { exit(1) }
        if Array(CommandLine.arguments.dropFirst()) == ["--probe"] {
            exit(0)
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let observer = CaptureObserver()
        DispatchQueue.main.async { observer.run() }
        withExtendedLifetime(observer) { app.run() }
    }
}
