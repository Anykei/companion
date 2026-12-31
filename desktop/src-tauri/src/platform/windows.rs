use super::{CANCELLED, CaptureInfo, Frame, NO_FRAME, encode_frame};
use std::{future::IntoFuture, time::Duration};
use tauri::{AppHandle, Manager};
use tokio::{sync::oneshot, time::timeout};
use windows::{
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
            GraphicsCapturePicker, GraphicsCaptureSession,
        },
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Graphics::{Direct3D::D3D_DRIVER_TYPE_HARDWARE, Direct3D11::*, Dxgi::IDXGIDevice},
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize,
        },
        UI::Shell::IInitializeWithWindow,
    },
    core::Interface,
};

pub fn wayland() -> bool {
    false
}
pub fn session_description() -> String {
    "Win32 · WebView2".into()
}
pub fn click_through_possible(_: &AppHandle) -> bool {
    true
}

pub async fn capture_info() -> CaptureInfo {
    let available = tokio::task::spawn_blocking(|| {
        let Ok(_apartment) = Apartment::new() else {
            return false;
        };
        GraphicsCaptureSession::IsSupported().unwrap_or(false)
    })
    .await
    .unwrap_or(false);
    CaptureInfo {
        available,
        may_save_file: false,
        detail: if available { "Windows.Graphics.Capture · окно или дисплей" } else { "Windows.Graphics.Capture недоступен. Можно импортировать файл или вставить изображение." }.into(),
    }
}

pub async fn capture_once(app: &AppHandle, _: CaptureInfo) -> Result<Frame, String> {
    let handle = app.clone();
    let (send, receive) = oneshot::channel();
    app.run_on_main_thread(move || {
        let start = || {
            let main = handle.get_webview_window("main").ok_or(NO_FRAME)?;
            let hwnd = main.hwnd().map_err(|_| NO_FRAME)?;
            let picker = GraphicsCapturePicker::new().map_err(|_| NO_FRAME)?;
            let init = picker
                .cast::<IInitializeWithWindow>()
                .map_err(|_| NO_FRAME)?;
            // The Tauri window handle stays valid while the system picker is open.
            unsafe { init.Initialize(hwnd) }.map_err(|_| NO_FRAME)?;
            picker.PickSingleItemAsync().map_err(|_| NO_FRAME)
        };
        let _ = send.send(start());
    })
    .map_err(|_| NO_FRAME)?;
    let operation = receive.await.map_err(|_| NO_FRAME)??;
    let item = match timeout(Duration::from_secs(75), operation.clone().into_future()).await {
        Ok(Ok(item)) => item,
        Ok(Err(_)) => return Err(CANCELLED.into()),
        Err(_) => {
            let _ = operation.Cancel();
            return Err("Истекло время выбора источника.".into());
        }
    };
    tokio::task::spawn_blocking(move || capture_item(item))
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

fn capture_item(item: GraphicsCaptureItem) -> Result<Frame, String> {
    let _apartment = Apartment::new().map_err(|_| NO_FRAME)?;
    let size = item.Size().map_err(|_| NO_FRAME)?;
    if !valid_dimensions(size.Width, size.Height) {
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
    let result = read_one(&pool, &item, &device, &context);
    let _ = pool.Close();
    result
}

fn valid_dimensions(width: i32, height: i32) -> bool {
    (1..=8192).contains(&width)
        && (1..=8192).contains(&height)
        && i64::from(width) * i64::from(height) <= 40_000_000
}

fn read_one(
    pool: &Direct3D11CaptureFramePool,
    item: &GraphicsCaptureItem,
    device: &ID3D11Device,
    context: &ID3D11DeviceContext,
) -> Result<Frame, String> {
    let session = pool.CreateCaptureSession(item).map_err(|_| NO_FRAME)?;
    let result = (|| {
        let (notify, arrived) = std::sync::mpsc::sync_channel(1);
        let handler = windows::Foundation::TypedEventHandler::<
            Direct3D11CaptureFramePool,
            windows::core::IInspectable,
        >::new(move |_, _| {
            let _ = notify.try_send(true);
            Ok(())
        });
        let token = pool.FrameArrived(&handler).map_err(|_| NO_FRAME)?;
        let _ = session.SetIsCursorCaptureEnabled(false);
        let frame = (|| {
            session.StartCapture().map_err(|_| NO_FRAME)?;
            arrived
                .recv_timeout(Duration::from_secs(5))
                .map_err(|_| NO_FRAME)?;
            let frame = pool.TryGetNextFrame().map_err(|_| NO_FRAME)?;
            let data = copy_frame(&frame, device, context);
            let _ = frame.Close();
            data
        })();
        let _ = pool.RemoveFrameArrived(token);
        frame
    })();
    let _ = session.Close();
    let (pixels, width, height) = result?;
    encode_frame(&pixels, width, height, image::ExtendedColorType::Rgba8)
}

fn copy_frame(
    frame: &Direct3D11CaptureFrame,
    device: &ID3D11Device,
    context: &ID3D11DeviceContext,
) -> Result<(Vec<u8>, u32, u32), String> {
    let size = frame.ContentSize().map_err(|_| NO_FRAME)?;
    if !valid_dimensions(size.Width, size.Height) {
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
    if !pixels.chunks_exact(4).any(|pixel| pixel[..3] != [0, 0, 0]) {
        return Err(NO_FRAME.into());
    }
    Ok((pixels, width, height))
}
