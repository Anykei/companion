#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(all(windows, debug_assertions))]
mod debug_console;
mod desktop;
mod ipc;
mod platform;
mod service;

fn main() {
    desktop::run();
}
