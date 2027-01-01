use super::*;
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs::File,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf, Prefix},
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, FILETIME},
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle, GetFileVersionInfoSizeW,
            GetFileVersionInfoW, VerQueryValueW,
        },
        System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        },
    },
    core::{PCWSTR, PWSTR},
};

const WAR_THUNDER_CLIENT: &str = "aces.exe";

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct FileIdentity {
    volume: u32,
    index: u64,
    size: u64,
    created: u64,
    written: u64,
}

impl FileIdentity {
    fn read(path: &Path) -> Option<Self> {
        let file = File::open(path).ok()?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }.ok()?;
        let combine = |high, low| (u64::from(high) << 32) | u64::from(low);
        let size = combine(info.nFileSizeHigh, info.nFileSizeLow);
        let index = combine(info.nFileIndexHigh, info.nFileIndexLow);
        (size > 0 && index != 0).then_some(Self {
            volume: info.dwVolumeSerialNumber,
            index,
            size,
            created: file_time(info.ftCreationTime),
            written: file_time(info.ftLastWriteTime),
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct ApprovedClient {
    identity: FileIdentity,
}

fn file_time(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

fn local_client_name(path: &Path) -> bool {
    path.is_absolute()
        && matches!(path.components().next(), Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        && path
            .file_name()
            .and_then(|value| value.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(WAR_THUNDER_CLIENT))
}

pub fn approve_client(path: &Path) -> Result<ApprovedClient, &'static str> {
    if !local_client_name(path) {
        return Err("Для War Thunder нужен файл aces.exe из подтверждённой локальной установки.");
    }
    let path = path
        .canonicalize()
        .map_err(|_| "Установленный клиент недоступен.")?;
    let identity =
        FileIdentity::read(&path).ok_or("Не удалось проверить файл игрового клиента.")?;
    if !local_client_name(&path)
        || !client_version_matches(&path)
        || FileIdentity::read(&path) != Some(identity)
    {
        return Err(
            "Файл не подтверждён как клиент War Thunder. Выбери проверенную установку игры.",
        );
    }
    Ok(ApprovedClient { identity })
}

fn client_version_matches(path: &Path) -> bool {
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let path = PCWSTR(path.as_ptr());
    let size = unsafe { GetFileVersionInfoSizeW(path, None) };
    if size == 0 || size > 1_048_576 {
        return false;
    }
    let mut buffer = vec![0u8; size as usize];
    if unsafe { GetFileVersionInfoW(path, None, size, buffer.as_mut_ptr().cast()) }.is_err() {
        return false;
    }
    let query = |key: &str| {
        let name: Vec<u16> = key.encode_utf16().chain([0]).collect();
        let mut result = std::ptr::null_mut();
        let mut len = 0u32;
        if !unsafe {
            VerQueryValueW(
                buffer.as_ptr().cast(),
                PCWSTR(name.as_ptr()),
                &mut result,
                &mut len,
            )
        }
        .as_bool()
            || result.is_null()
            || len == 0
        {
            return None;
        }
        let offset = (result as usize).checked_sub(buffer.as_ptr() as usize)?;
        Some((offset, len as usize))
    };
    let Some((offset, len)) = query(r"\VarFileInfo\Translation") else {
        return false;
    };
    let Some(translations) = offset
        .checked_add(len)
        .and_then(|end| buffer.get(offset..end))
    else {
        return false;
    };
    translations.chunks_exact(4).any(|translation| {
        let language = u16::from_le_bytes([translation[0], translation[1]]);
        let encoding = u16::from_le_bytes([translation[2], translation[3]]);
        let field = |key| {
            let (offset, units) = query(&format!(
                r"\StringFileInfo\{language:04x}{encoding:04x}\{key}"
            ))?;
            let range = buffer.get(offset..offset.checked_add(units.checked_mul(2)?)?)?;
            let text: Vec<u16> = range
                .chunks_exact(2)
                .map(|code| u16::from_le_bytes([code[0], code[1]]))
                .take_while(|&code| code != 0)
                .collect();
            Some(String::from_utf16_lossy(&text).trim().to_ascii_lowercase())
        };
        field("ProductName").is_some_and(|name| name == "war thunder")
            && field("CompanyName").is_some_and(|name| {
                [
                    "gaijin entertainment",
                    "gaijin entertainment llc",
                    "gaijin network ltd",
                    "gaijin network ltd.",
                ]
                .contains(&name.as_str())
            })
    })
}

pub(super) struct GameProcess {
    handle: isize,
    created: u64,
}

impl GameProcess {
    fn handle(&self) -> HANDLE {
        HANDLE(self.handle as *mut _)
    }

    fn open(pid: u32) -> Option<Self> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let mut process = Self {
            handle: handle.0 as isize,
            created: 0,
        };
        let (created, exit) = process.times()?;
        if exit != 0 || created == 0 {
            return None;
        }
        process.created = created;
        Some(process)
    }

    fn times(&self) -> Option<(u64, u64)> {
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        unsafe {
            GetProcessTimes(
                self.handle(),
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        }
        .ok()?;
        Some((file_time(creation), file_time(exit)))
    }

    pub(super) fn live(&self) -> bool {
        self.times() == Some((self.created, 0))
    }

    fn path(&self) -> Option<PathBuf> {
        let mut path = vec![0u16; 32_768];
        let mut len = path.len() as u32;
        unsafe {
            QueryFullProcessImageNameW(
                self.handle(),
                Default::default(),
                PWSTR(path.as_mut_ptr()),
                &mut len,
            )
        }
        .ok()?;
        Some(PathBuf::from(OsString::from_wide(
            path.get(..len as usize)?,
        )))
    }
}

impl Drop for GameProcess {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.handle()) };
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FixtureTarget {
    pub pid: u32,
    pub hwnd: u64,
}

pub struct AutoTarget {
    pub game_id: &'static str,
    hwnd: isize,
    pid: u32,
    thread: u32,
    process: Arc<GameProcess>,
    file: FileIdentity,
}

impl AutoTarget {
    pub fn same(&self, other: &Self) -> bool {
        (
            self.hwnd,
            self.pid,
            self.thread,
            self.process.created,
            self.file,
            self.game_id,
        ) == (
            other.hwnd,
            other.pid,
            other.thread,
            other.process.created,
            other.file,
            other.game_id,
        )
    }

    pub fn open(&self) -> Result<GameWindow, &'static str> {
        let _apartment = Apartment::new().map_err(|_| DEVICE)?;
        let hwnd = HWND(self.hwnd as *mut _);
        if owner(hwnd) != Some((self.pid, self.thread))
            || !self.process.live()
            || FileIdentity::read(&self.process.path().ok_or("source_denied")?) != Some(self.file)
        {
            return Err("source_denied");
        }
        let factory =
            factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().map_err(|_| DEVICE)?;
        let item = unsafe { factory.CreateForWindow(hwnd) }.map_err(|_| "source_denied")?;
        let window = GameWindow {
            item,
            hwnd: self.hwnd,
            pid: self.pid,
            thread: self.thread,
            process: Some(self.process.clone()),
        };
        if window.foreground_state()? != None {
            return Err("waiting_game");
        }
        Ok(window)
    }
}

fn owner(hwnd: HWND) -> Option<(u32, u32)> {
    if hwnd.0.is_null() {
        return None;
    }
    let mut pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    (pid != 0 && thread != 0).then_some((pid, thread))
}

pub fn inspect_foreground(
    approved: Option<&ApprovedClient>,
    fixture: Option<&FixtureTarget>,
) -> Result<Option<AutoTarget>, &'static str> {
    if !input_desktop() {
        return Err("locked");
    }
    let foreground = unsafe { GetForegroundWindow() };
    let Some((focus_pid, _)) = owner(foreground) else {
        return Ok(None);
    };
    let root_owner = unsafe { GetAncestor(foreground, GA_ROOTOWNER) };
    let fixture_hwnd = fixture
        .filter(|fixture| fixture.pid == focus_pid)
        .and_then(|fixture| isize::try_from(fixture.hwnd).ok())
        .map(|hwnd| HWND(hwnd as *mut _))
        .filter(|hwnd| *hwnd == foreground || *hwnd == root_owner);
    let hwnd = fixture_hwnd.unwrap_or(root_owner);
    let Some((pid, thread)) = owner(hwnd) else {
        return Ok(None);
    };
    if pid != focus_pid
        || pid == std::process::id()
        || !unsafe { IsWindowVisible(hwnd) }.as_bool()
        || unsafe { IsIconic(hwnd) }.as_bool()
        || (fixture_hwnd.is_none()
            && (unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32 & WS_EX_TOOLWINDOW.0) != 0)
    {
        return Ok(None);
    }
    let fixture = fixture_hwnd.is_some();
    if !fixture && approved.is_none() {
        return Ok(None);
    }
    let process = Arc::new(GameProcess::open(pid).ok_or("source_denied")?);
    let path = process.path().ok_or("source_denied")?;
    if !fixture && !local_client_name(&path) {
        return Ok(None);
    }
    let file = FileIdentity::read(&path).ok_or("source_denied")?;
    if !fixture && approved.is_none_or(|approved| approved.identity != file) {
        return Ok(None);
    }
    if !process.live()
        || owner(hwnd) != Some((pid, thread))
        || unsafe { GetForegroundWindow() } != foreground
    {
        return Ok(None);
    }
    Ok(Some(AutoTarget {
        game_id: if fixture { "synthetic" } else { "war_thunder" },
        hwnd: hwnd.0 as isize,
        pid,
        thread,
        process,
        file,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_local_official_client_path_can_be_enrolled() {
        assert!(local_client_name(Path::new(
            r"C:\Games\War Thunder\aces.exe"
        )));
        assert!(!local_client_name(Path::new(
            r"C:\Games\War Thunder\launcher.exe"
        )));
        assert!(!local_client_name(Path::new(
            r"C:\Games\War Thunder\msedge.exe"
        )));
        assert!(!local_client_name(Path::new(r"\\host\share\aces.exe")));
        assert!(!local_client_name(Path::new(r".\aces.exe")));
    }
}
