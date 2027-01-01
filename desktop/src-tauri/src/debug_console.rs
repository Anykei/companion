use std::io;
use tauri::AppHandle;

pub(super) fn watch(app: &AppHandle) {
    if std::env::var("COMPANION_DEBUG_STOP_ON_STDIN").as_deref() != Ok("1") {
        return;
    }

    // The Windows debug launcher owns the other end of this pipe. EOF uses
    // the same exit path as the application menu, including sidecar shutdown.
    let app = app.clone();
    std::thread::spawn(move || {
        if io::copy(&mut io::stdin().lock(), &mut io::sink()).is_ok() {
            app.exit(0);
        }
    });
}
