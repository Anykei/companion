fn main() {
    let commands = &[
        "get_characters",
        "get_profiles",
        "update_profile",
        "reset_profile",
        "react_profile",
        "get_persona",
        "save_persona",
        "reset_persona",
        "preview_persona",
        "clear_conversation",
        "reset_relationship",
        "get_models",
        "get_model_capability",
        "verify_model_capability",
        "get_settings",
        "update_settings",
        "chat_start",
        "chat_cancel",
        "service_restart",
        "desktop_diagnostics",
        "set_window_mode",
        "publish_overlay",
        "overlay_snapshot",
        "overlay_ready",
        "move_overlay",
        "capture_once",
        "capture_sources",
        "capture_crop",
        "capture_cancel",
        "configure_shortcut",
        "quit_app",
    ];
    let app = tauri_build::AppManifest::new().commands(commands);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(app))
        .expect("Companion Lab application configuration");
}
