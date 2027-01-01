use super::{CANCELLED, CaptureInfo, CaptureKind, Frame, NO_FRAME, valid_dimensions};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio_util::sync::CancellationToken;
use windows::{
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
            GraphicsCaptureSession,
        },
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        SizeInt32,
    },
    Win32::{
        Foundation::{HWND, LPARAM, RECT},
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::*,
            Dwm::{DWMWA_CLOAKED, DwmFlush, DwmGetWindowAttribute},
            Dxgi::IDXGIDevice,
            Gdi::{
                CombineRgn, CreateRectRgn, DeleteObject, EnumDisplayMonitors, GetMonitorInfoW, HDC,
                HGDIOBJ, HMONITOR, MONITORINFO, MONITORINFOEXW, RGN_ERROR, RGN_OR, SetWindowRgn,
            },
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
            RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize,
        },
        UI::{
            HiDpi::GetDpiForWindow,
            WindowsAndMessaging::{
                EnumWindows, GWL_EXSTYLE, GetWindowLongPtrW, GetWindowRect, GetWindowTextW,
                GetWindowThreadProcessId, IsIconic, IsWindowVisible, WS_EX_TOOLWINDOW,
            },
        },
    },
    core::{BOOL, Interface, factory},
};

#[path = "windows_game.rs"]
mod game;
pub(crate) use game::input_desktop;
pub use game::{
    ApprovedClient, AutoTarget, FixtureTarget, GameCapture, GameGeometry, GameWindow,
    approve_client, game_preview, inspect_foreground,
};

pub fn wayland() -> bool {
    false
}
pub fn session_description() -> String {
    "Win32 · WebView2".into()
}
pub fn overlay_support(_: &AppHandle) -> super::OverlaySupport {
    use super::{OverlayCapability, OverlaySupport};
    OverlaySupport {
        transparency: OverlayCapability::Supported,
        topmost: OverlayCapability::Supported,
        click_through: OverlayCapability::Supported,
        selective_input: OverlayCapability::Supported,
    }
}

pub fn clear_overlay_input(window: &tauri::WebviewWindow) {
    if let Ok(handle) = window.hwnd() {
        unsafe { SetWindowRgn(HWND(handle.0), None, true) };
    }
}

pub fn set_overlay_input(
    window: &tauri::WebviewWindow,
    rectangles: &[[i32; 4]],
) -> Result<(), String> {
    use windows::Win32::Graphics::Gdi::HRGN;

    struct OwnedRegion(HRGN);
    impl Drop for OwnedRegion {
        fn drop(&mut self) {
            let _ = unsafe { DeleteObject(HGDIOBJ(self.0.0)) };
        }
    }

    fn region(x: i32, y: i32, right: i32, bottom: i32) -> Result<OwnedRegion, String> {
        let native = unsafe { CreateRectRgn(x, y, right, bottom) };
        if native.0.is_null() {
            return Err("Не удалось создать область ввода.".into());
        }
        Ok(OwnedRegion(native))
    }

    let handle = window.hwnd().map_err(|error| error.to_string())?;
    let dpi = unsafe { GetDpiForWindow(HWND(handle.0)) };
    if dpi == 0 {
        return Err("Не удалось определить масштаб окна героини.".into());
    }
    let physical = |value: i32| (f64::from(value) * f64::from(dpi) / 96.0).round() as i32;
    let shape = region(0, 0, 0, 0)?;
    for &[x, y, width, height] in rectangles {
        let clip = region(
            physical(x),
            physical(y),
            physical(x + width),
            physical(y + height),
        )?;
        if unsafe { CombineRgn(Some(shape.0), Some(shape.0), Some(clip.0), RGN_OR) } == RGN_ERROR {
            return Err("Не удалось объединить область ввода.".into());
        }
    }
    if unsafe { SetWindowRgn(HWND(handle.0), Some(shape.0), true) } == 0 {
        return Err("Не удалось применить область ввода окна.".into());
    }
    // On success the operating system owns the region.
    std::mem::forget(shape);
    window
        .set_ignore_cursor_events(false)
        .map_err(|error| error.to_string())?;
    Ok(())
}

pub async fn capture_info() -> CaptureInfo {
    let available = tokio::task::spawn_blocking(|| {
        let Ok(_apartment) = Apartment::new() else {
            return false;
        };
        GraphicsCaptureSession::IsSupported().unwrap_or(false)
            && factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().is_ok()
    })
    .await
    .unwrap_or(false);
    CaptureInfo {
        window: available,
        display: available,
        requires_source: true,
        detail: if available { "Windows.Graphics.Capture · окно или дисплей" } else { "Windows.Graphics.Capture недоступен. Можно импортировать файл или вставить изображение." }.into(),
    }
}

#[derive(PartialEq, Eq)]
pub enum Candidate {
    Window {
        hwnd: isize,
        pid: u32,
        thread: u32,
        title: String,
    },
    Display {
        monitor: isize,
        device: String,
        bounds: [i32; 4],
    },
}

impl Candidate {
    pub fn label(&self) -> String {
        match self {
            Self::Window { title, pid, .. } => format!("{title} · PID {pid}"),
            Self::Display {
                device,
                bounds: [l, t, r, b],
                ..
            } => {
                let name = device.trim_start_matches(r"\\.\");
                format!("{name} · {} × {}", r - l, b - t)
            }
        }
    }

    fn kind(&self) -> CaptureKind {
        match self {
            Self::Window { .. } => CaptureKind::Window,
            Self::Display { .. } => CaptureKind::Display,
        }
    }

    fn current(&self) -> bool {
        match self {
            Self::Window { hwnd, .. } => {
                window_candidate(HWND(*hwnd as *mut _)).as_ref() == Some(self)
            }
            Self::Display { monitor, .. } => {
                monitor_candidate(HMONITOR(*monitor as *mut _)).as_ref() == Some(self)
            }
        }
    }
}

fn window_candidate(hwnd: HWND) -> Option<Candidate> {
    let mut pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if thread == 0
        || pid == 0
        || pid == std::process::id()
        || !unsafe { IsWindowVisible(hwnd) }.as_bool()
        || unsafe { IsIconic(hwnd) }.as_bool()
        || (unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32 & WS_EX_TOOLWINDOW.0) != 0
    {
        return None;
    }
    let mut cloaked = 0u32;
    let _ =
        unsafe { DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4) };
    let mut bounds = RECT::default();
    if cloaked != 0
        || unsafe { GetWindowRect(hwnd, &mut bounds) }.is_err()
        || bounds.right <= bounds.left
        || bounds.bottom <= bounds.top
    {
        return None;
    }
    let mut text = [0u16; 512];
    let count = unsafe { GetWindowTextW(hwnd, &mut text) };
    if count <= 0 {
        return None;
    }
    let title: String = String::from_utf16_lossy(&text[..count as usize])
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    if title.trim().is_empty() {
        return None;
    }
    Some(Candidate::Window {
        hwnd: hwnd.0 as isize,
        pid,
        thread,
        title,
    })
}

fn monitor_candidate(monitor: HMONITOR) -> Option<Candidate> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    let pointer = (&mut info as *mut MONITORINFOEXW).cast::<MONITORINFO>();
    if !unsafe { GetMonitorInfoW(monitor, pointer) }.as_bool() {
        return None;
    }
    let info_len = info
        .szDevice
        .iter()
        .position(|&i| i == 0)
        .unwrap_or(info.szDevice.len());
    let device = String::from_utf16_lossy(&info.szDevice[..info_len]);
    let rect = info.monitorInfo.rcMonitor;
    Some(Candidate::Display {
        monitor: monitor.0 as isize,
        device,
        bounds: [rect.left, rect.top, rect.right, rect.bottom],
    })
}

pub fn list_sources(kind: CaptureKind) -> Result<Vec<Candidate>, String> {
    unsafe extern "system" fn window(hwnd: HWND, data: LPARAM) -> BOOL {
        let output = unsafe { &mut *(data.0 as *mut Vec<Candidate>) };
        if output.len() < 128 {
            output.extend(window_candidate(hwnd));
        }
        true.into()
    }
    unsafe extern "system" fn monitor(
        handle: HMONITOR,
        _: HDC,
        _: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        let output = unsafe { &mut *(data.0 as *mut Vec<Candidate>) };
        if output.len() < 32 {
            output.extend(monitor_candidate(handle));
        }
        true.into()
    }
    let mut result = Vec::new();
    // Both Win32 enumeration functions call their callbacks before returning.
    let data = LPARAM((&mut result as *mut Vec<Candidate>) as isize);
    match kind {
        CaptureKind::Window => unsafe { EnumWindows(Some(window), data) }.map_err(|_| NO_FRAME)?,
        CaptureKind::Display => {
            if !unsafe { EnumDisplayMonitors(None, None, Some(monitor), data) }.as_bool() {
                return Err(NO_FRAME.into());
            }
        }
    }
    Ok(result)
}

pub async fn capture_once(
    kind: CaptureKind,
    candidate: Option<Candidate>,
    token: CancellationToken,
) -> Result<Frame, String> {
    let candidate = candidate
        .filter(|item| item.kind() == kind)
        .ok_or(NO_FRAME)?;
    tokio::task::spawn_blocking(move || {
        let _apartment = Apartment::new().map_err(|_| NO_FRAME)?;
        if token.is_cancelled() {
            return Err(CANCELLED.into());
        }
        if !candidate.current() {
            return Err("Выбранный источник изменился или исчез. Выбери его снова.".into());
        }
        // Wait for the desktop compositor to apply both window hides before taking a display frame.
        if kind == CaptureKind::Display {
            unsafe { DwmFlush() }.map_err(|_| NO_FRAME)?;
        }
        let factory =
            factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().map_err(|_| NO_FRAME)?;
        let (item, scale): (GraphicsCaptureItem, _) = match candidate {
            Candidate::Window { hwnd, .. } => {
                let handle = HWND(hwnd as *mut _);
                let dpi = unsafe { GetDpiForWindow(handle) };
                (
                    unsafe { factory.CreateForWindow(handle) }.map_err(|_| NO_FRAME)?,
                    (dpi != 0).then(|| f64::from(dpi) / 96.0),
                )
            }
            Candidate::Display { monitor, .. } => (
                unsafe { factory.CreateForMonitor(HMONITOR(monitor as *mut _)) }
                    .map_err(|_| NO_FRAME)?,
                None,
            ),
        };
        let pixels = capture_item(item, &token)?;
        Ok(Frame {
            pixels,
            adapter: "Windows.Graphics.Capture",
            scale,
        })
    })
    .await
    .map_err(|_| NO_FRAME)?
}

struct Apartment;

impl Apartment {
    fn new() -> windows::core::Result<Self> {
        // This runs on a worker thread. Every successful initialization is balanced on that thread.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

fn capture_item(
    item: GraphicsCaptureItem,
    token: &CancellationToken,
) -> Result<image::RgbaImage, String> {
    let size = item.Size().map_err(|_| NO_FRAME)?;
    if !valid_size(size) {
        return Err(NO_FRAME.into());
    }
    let mut device = None;
    let mut context = None;
    // The D3D device and immediate context stay local to the capture worker.
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            Default::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )
    }
    .map_err(|_| NO_FRAME)?;
    let device = device.ok_or(NO_FRAME)?;
    let context = context.ok_or(NO_FRAME)?;
    let dxgi = device.cast::<IDXGIDevice>().map_err(|_| NO_FRAME)?;
    let winrt = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
        .map_err(|_| NO_FRAME)?
        .cast::<IDirect3DDevice>()
        .map_err(|_| NO_FRAME)?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &winrt,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        1,
        size,
    )
    .map_err(|_| NO_FRAME)?;
    let result = read_one(&pool, &item, &device, &context, &winrt, size, token);
    let _ = pool.Close();
    result
}

fn valid_size(size: SizeInt32) -> bool {
    size.Width > 0 && size.Height > 0 && valid_dimensions(size.Width as u32, size.Height as u32)
}

fn read_one(
    pool: &Direct3D11CaptureFramePool,
    item: &GraphicsCaptureItem,
    device: &ID3D11Device,
    context: &ID3D11DeviceContext,
    winrt: &IDirect3DDevice,
    mut size: SizeInt32,
    cancel: &CancellationToken,
) -> Result<image::RgbaImage, String> {
    let session = pool.CreateCaptureSession(item).map_err(|_| NO_FRAME)?;
    let result = (|| {
        let (notify, arrived) = std::sync::mpsc::sync_channel(1);
        let closed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let changed = closed.clone();
        let closed_handler = windows::Foundation::TypedEventHandler::<
            GraphicsCaptureItem,
            windows::core::IInspectable,
        >::new(move |_, _| {
            changed.store(true, std::sync::atomic::Ordering::Release);
            Ok(())
        });
        let handler = windows::Foundation::TypedEventHandler::<
            Direct3D11CaptureFramePool,
            windows::core::IInspectable,
        >::new(move |_, _| {
            let _ = notify.try_send(true);
            Ok(())
        });
        let token = pool.FrameArrived(&handler).map_err(|_| NO_FRAME)?;
        let source_token = item.Closed(&closed_handler);
        let frame = (|| -> Result<image::RgbaImage, String> {
            if source_token.is_err() {
                return Err(NO_FRAME.into());
            }
            session
                .SetIsCursorCaptureEnabled(false)
                .map_err(|_| NO_FRAME)?;
            if cancel.is_cancelled() {
                return Err(CANCELLED.into());
            }
            session.StartCapture().map_err(|_| NO_FRAME)?;
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if cancel.is_cancelled() {
                    return Err(CANCELLED.into());
                }
                if closed.load(std::sync::atomic::Ordering::Acquire) {
                    return Err("Источник закрылся во время захвата.".into());
                }
                if arrived.recv_timeout(Duration::from_millis(100)).is_err() {
                    continue;
                }
                let Ok(frame) = pool.TryGetNextFrame() else {
                    continue;
                };
                let actual = frame.ContentSize();
                if actual
                    .as_ref()
                    .is_ok_and(|actual| *actual != size && valid_size(*actual))
                {
                    let _ = frame.Close();
                    size = actual.map_err(|_| NO_FRAME)?;
                    pool.Recreate(winrt, DirectXPixelFormat::B8G8R8A8UIntNormalized, 1, size)
                        .map_err(|_| NO_FRAME)?;
                    continue;
                }
                let data = copy_frame(&frame, device, context);
                let _ = frame.Close();
                return data;
            }
            Err("Источник не передал свежий кадр.".into())
        })();
        let _ = pool.RemoveFrameArrived(token);
        if let Ok(source_token) = source_token {
            let _ = item.RemoveClosed(source_token);
        }
        frame
    })();
    let _ = session.Close();
    result
}

fn copy_frame(
    frame: &Direct3D11CaptureFrame,
    device: &ID3D11Device,
    context: &ID3D11DeviceContext,
) -> Result<image::RgbaImage, String> {
    let size = frame.ContentSize().map_err(|_| NO_FRAME)?;
    if !valid_size(size) {
        return Err(NO_FRAME.into());
    }
    let (width, height) = (size.Width as u32, size.Height as u32);
    let surface = frame.Surface().map_err(|_| NO_FRAME)?;
    let access = surface
        .cast::<IDirect3DDxgiInterfaceAccess>()
        .map_err(|_| NO_FRAME)?;
    let texture: ID3D11Texture2D = unsafe { access.GetInterface() }.map_err(|_| NO_FRAME)?;
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    // The frame owns the source texture. D3D validates the staging resource before it is mapped.
    unsafe { texture.GetDesc(&mut desc) };
    if width > desc.Width || height > desc.Height {
        return Err(NO_FRAME.into());
    }
    desc.Width = width;
    desc.Height = height;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
    desc.MiscFlags = 0;
    let mut staging = None;
    unsafe { device.CreateTexture2D(&desc, None, Some(&mut staging)) }.map_err(|_| NO_FRAME)?;
    let staging = staging.ok_or(NO_FRAME)?;
    let region = D3D11_BOX {
        left: 0,
        top: 0,
        front: 0,
        right: width,
        bottom: height,
        back: 1,
    };
    let mut map = D3D11_MAPPED_SUBRESOURCE::default();
    unsafe {
        context.CopySubresourceRegion(&staging, 0, 0, 0, 0, &texture, 0, Some(&region));
        context
            .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut map))
            .map_err(|_| NO_FRAME)?;
    }
    let mut pixels = Vec::new();
    let row_bytes = width as usize * 4;
    let pitch = map.RowPitch as usize;
    if !map.pData.is_null() && pitch >= row_bytes {
        pixels.reserve(row_bytes * height as usize);
        for row in 0..height as usize {
            // A successful Map lends pitch bytes for every row, up to Unmap below.
            let source = unsafe {
                std::slice::from_raw_parts(map.pData.cast::<u8>().add(row * pitch), row_bytes)
            };
            for px in source.chunks_exact(4) {
                pixels.extend_from_slice(&[px[2], px[1], px[0], 255]);
            }
        }
    }
    unsafe { context.Unmap(&staging, 0) };
    image::RgbaImage::from_raw(width, height, pixels).ok_or_else(|| NO_FRAME.into())
}
