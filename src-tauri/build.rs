use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn mime_for_ext(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "json" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.path());
    for entry in entries {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        if p.is_dir() {
            collect_files(root, &p, out);
        } else if p.is_file() {
            if let Ok(rel) = p.strip_prefix(root) {
                let key = rel.to_string_lossy().replace('\\', "/");
                out.push((key, p));
            }
        }
    }
}

fn generate_embedded_www() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let dist_dir = manifest_dir.join("../dist");
    let root_dir = manifest_dir.join("..");
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let dest_file = out_dir.join("embedded_www.rs");

    let mut files: Vec<(String, PathBuf)> = Vec::new();
    let asset_root = if dist_dir.join("index.html").is_file() {
        println!("cargo:rerun-if-changed=../dist");
        collect_files(&dist_dir, &dist_dir, &mut files);
        dist_dir
    } else {
        println!("cargo:rerun-if-changed=../index.html");
        println!("cargo:rerun-if-changed=../css");
        println!("cargo:rerun-if-changed=../js");
        println!("cargo:rerun-if-changed=../icons");
        let idx = root_dir.join("index.html");
        if idx.is_file() {
            files.push(("index.html".to_string(), idx));
        }
        for sub in ["css", "js", "icons"] {
            collect_files(&root_dir, &root_dir.join(sub), &mut files);
        }
        root_dir
    };

    let mut code = String::from(
        "pub const EMBEDDED_FILES: &[(&str, &str, &[u8])] = &[\n",
    );
    for (rel, full) in &files {
        let abs = full.canonicalize().unwrap_or_else(|_| full.clone());
        let abs_str = abs.to_string_lossy();
        // Strip Windows verbatim prefix `\\?\` if canonicalize added it
        let clean_abs = abs_str.strip_prefix(r"\\?\").unwrap_or(&abs_str);
        let mime = mime_for_ext(full);
        code.push_str(&format!(
            "    (\"{rel}\", \"{mime}\", include_bytes!(r##\"{clean_abs}\"##)),\n"
        ));
    }
    code.push_str("];\n");

    if files.is_empty() {
        panic!("No guest UI files found under {}", asset_root.display());
    }
    fs::write(&dest_file, code).expect("failed to write embedded_www.rs");
}

fn main() {
    generate_embedded_www();
    tauri_build::build();
}
