use regex::Regex;
use rs_trafilatura::{extract_with_options, Options};
use std::sync::LazyLock;
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

// Read only a bounded prefix for icon hints. The browser resolves and
// checks each URL against the article origin before requesting any image.
fn icon_links(html: &str) -> Vec<String> {
    let prefix = &html[..html.floor_char_boundary(html.len().min(65536))];
    let document = dom_query::Document::from(prefix);
    let mut touch = Vec::new();
    let mut icons = Vec::new();
    for link in document.select("head link[rel][href]").iter() {
        let href = link.attr("href").unwrap();
        if href.trim().is_empty() || href.len() > 4096 {
            continue;
        }
        for rel in link.attr("rel").unwrap().split_ascii_whitespace() {
            if rel.eq_ignore_ascii_case("apple-touch-icon") && touch.len() < 3 {
                touch.push(href.trim().to_owned());
            } else if rel.eq_ignore_ascii_case("icon") && icons.len() < 3 {
                icons.push(href.trim().to_owned());
            }
        }
    }
    touch.extend(icons);
    touch
}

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
        "icons": icon_links(&html),
        "text": text,
    })
    .to_string())
}

#[test]
fn prefers_touch_icons_and_ignores_markup_inside_scripts() {
    assert_eq!(
        icon_links(
            r#"<head><script>'<link rel="icon" href="fake">'</script>
            <link href="icon.png?v=1&amp;s=2" rel="shortcut ICON">
            <link rel="apple-touch-icon" href="/touch.png"></head>"#
        ),
        ["/touch.png", "icon.png?v=1&s=2"]
    );
}
