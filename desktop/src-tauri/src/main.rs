#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod desktop;
mod ipc;
mod platform;
mod service;

fn main() {
    desktop::run();
}
