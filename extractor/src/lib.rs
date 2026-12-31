use regex::Regex;
use rs_trafilatura::{extract_with_options, Options};
use std::sync::LazyLock;
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

// Return data, never live DOM or HTML from the imported document.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn extract(html: &str, url: Option<String>) -> Result<String, String> {
    let options = Options {
        url,
        include_comments: false,
        ..Options::default()
    };
    // Keep paragraph boundaries and remove standalone section-anchor symbols.
    // Both the browser worker and the server use this exact same extractor.
    static BREAK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)</(?:h[1-6]|p|li)>").unwrap());
    static ANCHOR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)^[ \t]*[#¶][ \t]*$").unwrap());
    let html = BREAK.replace_all(html, "$0\n\n");
    let page = extract_with_options(&html, &options).map_err(|e| e.to_string())?;
    let text = ANCHOR.replace_all(&page.content_text, "");
    if text.trim().is_empty() || text.encode_utf16().count() > 100_000 {
        return Err("No readable article within the size limit".into());
    }
    Ok(serde_json::json!({
        "title": page.metadata.title.map(|t| t.chars().take(250).collect::<String>()),
        "author": page.metadata.author.map(|a| a.chars().take(250).collect::<String>()),
        "text": text,
    })
    .to_string())
}
