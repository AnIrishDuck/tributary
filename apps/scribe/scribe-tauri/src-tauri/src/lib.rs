//! Native shell for Scribe.
//!
//! The app itself is the scribe-react web bundle. This shell only hosts it in
//! the platform webview and provides the two plugins the web side uses to
//! keep data outside the webview's own (evictable) storage:
//!
//! - `fs`: database snapshots, written to the app data directory
//! - `store`: key-value storage (drafts, root seed, auth session)

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .run(tauri::generate_context!())
        .expect("error while running Scribe");
}
