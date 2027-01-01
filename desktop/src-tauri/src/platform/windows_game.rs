use super::*;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc::{Receiver, sync_channel},
};
use windows::{
    Foundation::TypedEventHandler,
    Win32::{
        Foundation::HANDLE,
        Graphics::Gdi::{MONITOR_DEFAULTTONEAREST, MonitorFromWindow},
        System::StationsAndDesktops::{
            CloseDesktop, DESKTOP_READOBJECTS, GetUserObjectInformationW, OpenInputDesktop,
            UOI_NAME,
        },
        UI::WindowsAndMessaging::{GA_ROOTOWNER, GetAncestor, GetForegroundWindow},
    },
    core::IInspectable,
};

const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;
const DEVICE: &str = "device";
const CLOSED: &str = "window_closed";

#[path = "windows_auto.rs"]
mod auto;
pub use auto::{ApprovedClient, AutoTarget, FixtureTarget, approve_client, inspect_foreground};

#[derive(Clone)]
pub struct GameWindow {
    item: GraphicsCaptureItem,
    hwnd: isize,
    pid: u32,
    thread: u32,
    process: Option<Arc<auto::GameProcess>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct GameGeometry {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    monitor: isize,
}

impl GameWindow {
    fn handle(&self) -> HWND {
        HWND(self.hwnd as *mut _)
    }

    fn owner_matches(&self) -> bool {
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(self.handle(), Some(&mut pid)) };
        thread == self.thread && pid == self.pid
            && self.process.as_ref().is_none_or(|process| process.live())
    }

    pub fn foreground_state(&self) -> Result<Option<&'static str>, &'static str> {
        if !input_desktop() {
            return Err("locked");
        }
        if !self.owner_matches() || !unsafe { IsWindowVisible(self.handle()) }.as_bool() {
            return Err(CLOSED);
        }
        if unsafe { IsIconic(self.handle()) }.as_bool() {
            return Ok(Some("window_minimized"));
        }
        let foreground = unsafe { GetForegroundWindow() };
        if foreground != self.handle() && !self.owns_foreground(foreground) {
            return Ok(Some("window_unfocused"));
        }
        Ok(None)
    }

    fn owns_foreground(&self, foreground: HWND) -> bool {
        if foreground.0.is_null()
            || unsafe { GetAncestor(foreground, GA_ROOTOWNER) } != self.handle()
        {
            return false;
        }
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(foreground, Some(&mut pid)) };
        thread != 0 && pid == self.pid
    }

    pub fn geometry(&self, size: SizeInt32) -> Option<GameGeometry> {
        if !valid_size(size) {
            return None;
        }
        let dpi = unsafe { GetDpiForWindow(self.handle()) };
        let monitor = unsafe { MonitorFromWindow(self.handle(), MONITOR_DEFAULTTONEAREST) };
        (dpi > 0 && !monitor.0.is_null()).then_some(GameGeometry {
            width: size.Width as u32,
            height: size.Height as u32,
            dpi,
            monitor: monitor.0 as isize,
        })
    }
}

pub(crate) fn input_desktop() -> bool {
    let Ok(input) = (unsafe { OpenInputDesktop(Default::default(), false, DESKTOP_READOBJECTS) })
    else {
        return false;
    };
    let mut name = [0u16; 64];
    let result = unsafe {
        GetUserObjectInformationW(
            HANDLE(input.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            std::mem::size_of_val(&name) as u32,
            None,
        )
    };
    let _ = unsafe { CloseDesktop(input) };
    let len = name
        .iter()
        .position(|&letter| letter == 0)
        .unwrap_or(name.len());
    result.is_ok() && String::from_utf16_lossy(&name[..len]).eq_ignore_ascii_case("Default")
}

pub fn game_preview(
    candidate: Candidate,
    cancel: &CancellationToken,
) -> Result<(GameWindow, GameGeometry, image::RgbaImage), String> {
    let _apartment = Apartment::new().map_err(|_| NO_FRAME)?;
    if cancel.is_cancelled() || !input_desktop() || !candidate.current() {
        return Err("Выбранное окно изменилось или стало недоступным. Выбери его снова.".into());
    }
    let Candidate::Window {
        hwnd, pid, thread, ..
    } = candidate
    else {
        return Err(NO_FRAME.into());
    };
    let factory =
        factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().map_err(|_| NO_FRAME)?;
    let item = unsafe { factory.CreateForWindow(HWND(hwnd as *mut _)) }.map_err(|_| NO_FRAME)?;
    let window = GameWindow {
        item,
        hwnd,
        pid,
        thread,
        process: None,
    };
    if !window.owner_matches() {
        return Err(NO_FRAME.into());
    }
    let pixels = capture_item(window.item.clone(), cancel)?;
    let size = SizeInt32 {
        Width: pixels.width() as i32,
        Height: pixels.height() as i32,
    };
    let geometry = window.geometry(size).ok_or(NO_FRAME)?;
    Ok((window, geometry, pixels))
}

pub struct GameCapture {
    pub window: GameWindow,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt: IDirect3DDevice,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    size: SizeInt32,
    notices: Receiver<()>,
    closed: Arc<AtomicBool>,
    frame_handler: Option<i64>,
    closed_handler: Option<i64>,
    staging: Option<(u32, u32, ID3D11Texture2D)>,
    _apartment: Apartment,
}

impl GameCapture {
    pub fn start(window: GameWindow, cancel: &CancellationToken) -> Result<Self, &'static str> {
        if cancel.is_cancelled() {
            return Err("cancelled");
        }
        let apartment = Apartment::new().map_err(|_| DEVICE)?;
        let size = window.item.Size().map_err(|_| CLOSED)?;
        if !window.owner_matches() || !valid_size(size) {
            return Err(CLOSED);
        }
        let mut device = None;
        let mut context = None;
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
        .map_err(|_| DEVICE)?;
        let device = device.ok_or(DEVICE)?;
        let context = context.ok_or(DEVICE)?;
        let dxgi = device.cast::<IDXGIDevice>().map_err(|_| DEVICE)?;
        let winrt = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
            .map_err(|_| DEVICE)?
            .cast::<IDirect3DDevice>()
            .map_err(|_| DEVICE)?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&winrt, FORMAT, 1, size)
            .map_err(|_| DEVICE)?;
        let session = match pool.CreateCaptureSession(&window.item) {
            Ok(session) => session,
            Err(_) => {
                let _ = pool.Close();
                return Err("source_denied");
            }
        };
        let (notify, notices) = sync_channel(1);
        let closed = Arc::new(AtomicBool::new(false));
        let mut capture = Self {
            window,
            device,
            context,
            winrt,
            pool,
            session,
            size,
            notices,
            closed,
            frame_handler: None,
            closed_handler: None,
            staging: None,
            _apartment: apartment,
        };
        let flag = capture.closed.clone();
        capture.closed_handler = Some(
            capture
                .window
                .item
                .Closed(
                    &TypedEventHandler::<GraphicsCaptureItem, IInspectable>::new(move |_, _| {
                        flag.store(true, Ordering::Release);
                        Ok(())
                    }),
                )
                .map_err(|_| CLOSED)?,
        );
        capture.frame_handler = Some(
            capture
                .pool
                .FrameArrived(
                    &TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(
                        move |_, _| {
                            let _ = notify.try_send(());
                            Ok(())
                        },
                    ),
                )
                .map_err(|_| DEVICE)?,
        );
        capture
            .session
            .SetIsCursorCaptureEnabled(false)
            .map_err(|_| DEVICE)?;
        if cancel.is_cancelled() {
            return Err("cancelled");
        }
        capture
            .session
            .StartCapture()
            .map_err(|_| "source_denied")?;
        Ok(capture)
    }

    pub fn inspect(&self) -> Result<Option<&'static str>, &'static str> {
        if self.closed.load(Ordering::Acquire) {
            return Err(CLOSED);
        }
        self.window.foreground_state()
    }

    pub fn next_frame(&self) -> Option<Direct3D11CaptureFrame> {
        self.notices.recv_timeout(Duration::from_millis(100)).ok()?;
        self.pool.TryGetNextFrame().ok()
    }

    pub fn resize(&mut self, size: SizeInt32) -> Result<bool, &'static str> {
        if self.size == size {
            return Ok(false);
        }
        self.pool
            .Recreate(&self.winrt, FORMAT, 1, size)
            .map_err(|_| DEVICE)?;
        self.size = size;
        self.staging = None;
        Ok(true)
    }

    pub fn needs_resize(&self, size: SizeInt32) -> bool {
        self.size != size
    }

    pub fn read(
        &mut self,
        frame: &Direct3D11CaptureFrame,
        rect: [u32; 4],
    ) -> Result<Vec<u8>, &'static str> {
        let [left, top, width, height] = rect;
        let right = left.checked_add(width).ok_or(DEVICE)?;
        let bottom = top.checked_add(height).ok_or(DEVICE)?;
        let content = frame.ContentSize().map_err(|_| DEVICE)?;
        if !valid_size(content) || right > content.Width as u32 || bottom > content.Height as u32 {
            return Err(DEVICE);
        }
        let surface = frame.Surface().map_err(|_| DEVICE)?;
        let access = surface
            .cast::<IDirect3DDxgiInterfaceAccess>()
            .map_err(|_| DEVICE)?;
        let texture: ID3D11Texture2D = unsafe { access.GetInterface() }.map_err(|_| DEVICE)?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { texture.GetDesc(&mut desc) };
        if right > desc.Width || bottom > desc.Height || width == 0 || height == 0 {
            return Err(DEVICE);
        }
        if self
            .staging
            .as_ref()
            .is_none_or(|(w, h, _)| *w != width || *h != height)
        {
            desc.Width = width;
            desc.Height = height;
            desc.Usage = D3D11_USAGE_STAGING;
            desc.BindFlags = 0;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            desc.MiscFlags = 0;
            let mut staging = None;
            unsafe { self.device.CreateTexture2D(&desc, None, Some(&mut staging)) }
                .map_err(|_| DEVICE)?;
            self.staging = Some((width, height, staging.ok_or(DEVICE)?));
        }
        let (_, _, staging) = self.staging.as_ref().ok_or(DEVICE)?;
        let area = D3D11_BOX {
            left,
            top,
            front: 0,
            right,
            bottom,
            back: 1,
        };
        let mut map = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            self.context
                .CopySubresourceRegion(staging, 0, 0, 0, 0, &texture, 0, Some(&area));
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut map))
                .map_err(|_| DEVICE)?;
        }
        let stride = map.RowPitch as usize;
        let row_bytes = width as usize * 4;
        let height = height as usize;
        let result = if map.pData.is_null()
            || stride < row_bytes
            || stride.checked_mul(height).is_none()
        {
            Err(DEVICE)
        } else {
            let mut pixels = Vec::with_capacity(row_bytes * height);
            for row in 0..height {
                let row = unsafe {
                    std::slice::from_raw_parts(map.pData.cast::<u8>().add(row * stride), row_bytes)
                };
                pixels.extend_from_slice(row);
            }
            Ok(pixels)
        };
        unsafe { self.context.Unmap(staging, 0) };
        result
    }
}

impl Drop for GameCapture {
    fn drop(&mut self) {
        if let Some(handler) = self.frame_handler.take() {
            let _ = self.pool.RemoveFrameArrived(handler);
        }
        if let Some(handler) = self.closed_handler.take() {
            let _ = self.window.item.RemoveClosed(handler);
        }
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}
