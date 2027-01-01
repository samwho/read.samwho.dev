mod fetch;

use futures_util::StreamExt;
use laravel::http::middleware::{LimitBody, LimitUploads, Throttle};
use laravel::http::{Next, middleware};
use laravel::prelude::*;
use std::{process::ExitCode, time::Duration};
use tokio::{sync::Semaphore, time::timeout};

fn main() -> ExitCode {
    reader().run()
}

fn reader() -> laravel::foundation::ApplicationBuilder {
    Application::configure()
        .with_config(|config, _| {
            // HTTP client and TLS diagnostics can disclose upstream hosts and URLs.
            // Keep application and framework logs, not transport-level traces.
            for channel in &mut config.logging.channels {
                let level = channel.level.as_ref().unwrap_or(&config.logging.level);
                // Use the configured base level, never a dependency-specific override.
                let level = level
                    .as_str()
                    .rsplit(',')
                    .find(|directive| !directive.contains('='))
                    .unwrap_or("error");
                channel.level = Some(
                    format!("off,laravel={level},reader={level}")
                        .parse()
                        .expect("valid application log filter"),
                );
            }
        })
        .with_routing(|routing, _| {
            // No sessions, cookies or cross-origin API middleware. Laravel serves
            // the rest of the reader directly from public/.
            routing.health("/up").routes(|route| {
                route
                    .post("/article", read_article)
                    .middleware(LimitBody::bytes(8192))
                    .middleware(LimitUploads::bytes(0))
                    .middleware(Throttle::per_minute(12));
            });
        })
        .with_middleware(|middleware, config| {
            // A local preview can be opened through either loopback name. Do
            // not replace Laravel's host policy for Cloud or public domains.
            if config.server.host == "127.0.0.1"
                && reqwest::Url::parse(&config.app.url)
                    .is_ok_and(|url| matches!(url.host_str(), Some("127.0.0.1" | "localhost")))
            {
                middleware.trust_hosts(["localhost", "127.0.0.1"]);
            }
            middleware.append(reader_headers);
        })
}

#[middleware]
async fn reader_headers(request: Request, next: Next) -> Response {
    let article = request.path() == "/article";
    let response = next.run(request).await.with_headers([
        ("cross-origin-opener-policy", "same-origin"),
        ("cross-origin-embedder-policy", "require-corp"),
        ("cross-origin-resource-policy", "same-origin"),
    ]);
    if article {
        response.with_header("cache-control", "private, no-store")
    } else {
        response
    }
}

#[laravel::input]
struct Link {
    url: String,
    icon: Option<bool>,
}

async fn read_article(request: Request) -> Response {
    if request.header("origin") != Some(request.origin().as_str())
        || request
            .header("sec-fetch-site")
            .is_some_and(|site| site != "same-origin")
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !request
        .header("content-type")
        .and_then(|value| value.split(';').next())
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
    {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let Ok(link) = request.json::<Link>() else {
        return StatusCode::BAD_REQUEST.into_response();
    };

    // Keep the slot until the body finishes or the downstream client disconnects.
    static SLOTS: Semaphore = Semaphore::const_new(3);
    let Ok(slot) = SLOTS.try_acquire() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let icon = link.icon == Some(true);
    let upstream = match timeout(Duration::from_secs(15), fetch::page(&link.url, icon)).await {
        Ok(Some(response)) => response,
        Ok(None) => return StatusCode::UNPROCESSABLE_ENTITY.into_response(),
        Err(_) => return StatusCode::GATEWAY_TIMEOUT.into_response(),
    };
    stream_article(upstream, slot, icon).await
}

async fn stream_article(
    mut upstream: reqwest::Response,
    slot: tokio::sync::SemaphorePermit<'static>,
    icon: bool,
) -> Response {
    let max = if icon { 512 * 1024 } else { fetch::MAX_BYTES };
    if upstream.content_length().is_some_and(|n| n > max as u64) {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let mime = upstream
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let html = matches!(mime.as_str(), "text/html" | "application/xhtml+xml");
    if icon
        && !matches!(
            mime.as_str(),
            "image/png"
                | "image/jpeg"
                | "image/webp"
                | "image/gif"
                | "image/svg+xml"
                | "image/x-icon"
                | "image/vnd.microsoft.icon"
        )
    {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }

    // Only peek at enough bytes to recognise a PDF, even with a generic MIME type.
    let mut prefix = Vec::new();
    let mut signature = Vec::new();
    while !icon && !html && signature.len() < 5 {
        match upstream.chunk().await {
            Ok(Some(chunk)) => {
                signature.extend_from_slice(&chunk[..chunk.len().min(5 - signature.len())]);
                prefix.push(chunk);
            }
            Ok(None) => break,
            _ => return StatusCode::BAD_GATEWAY.into_response(),
        }
    }
    let kind = if icon {
        mime.as_str()
    } else if signature == b"%PDF-" {
        "pdf"
    } else if html {
        "html"
    } else {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    };

    let mut remaining = max;
    let chunks = futures_util::stream::iter(prefix.into_iter().map(Ok))
        .chain(upstream.bytes_stream())
        .map(move |chunk| {
            let _keep_slot = &slot;
            let bytes = chunk.map_err(|_| std::io::Error::other("Upstream read failed"))?;
            remaining = remaining
                .checked_sub(bytes.len())
                .ok_or_else(|| std::io::Error::other("Response exceeds size limit"))?;
            Ok::<_, std::io::Error>(bytes)
        });

    // Never serve untrusted markup as an active document on the reader origin.
    let mut response = StatusCode::OK.into_response().into_http();
    *response.body_mut() = axum::body::Body::from_stream(chunks);
    Response::from_http(response).with_headers([
        ("content-type", "application/octet-stream"),
        ("x-article-type", kind),
        ("x-content-type-options", "nosniff"),
        ("content-security-policy", "default-src 'none'; sandbox"),
        ("x-accel-buffering", "no"),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http;
    use futures_util::stream;

    #[test]
    fn verbose_logging_stays_scoped_to_the_reader_and_framework() {
        let app = reader()
            .replace_env(laravel::config::Env::from_iter([
                ("RUST_LOG", "trace"),
                ("LOG_CHANNEL", "stderr,stdout"),
                ("LOG_STDOUT_LEVEL", "warn,reqwest::connect=trace"),
            ]))
            .create();
        let channels = &app.config().logging.channels;
        assert_eq!(
            channels[0].level.as_ref().unwrap().as_str(),
            "off,laravel=trace,reader=trace"
        );
        assert_eq!(
            channels[1].level.as_ref().unwrap().as_str(),
            "off,laravel=warn,reader=warn"
        );
    }

    #[tokio::test]
    async fn pdf_prefix_streams_before_eof_and_holds_slot_until_drop() {
        static SLOT: Semaphore = Semaphore::const_new(1);
        let chunks =
            stream::iter([Ok::<_, std::io::Error>("%P"), Ok("DF-1.7")]).chain(stream::pending());
        let upstream = http::Response::new(reqwest::Body::wrap_stream(chunks)).into();
        let response = timeout(
            Duration::from_secs(1),
            stream_article(upstream, SLOT.try_acquire().unwrap(), false),
        )
        .await
        .unwrap();
        assert_eq!(response.headers()["x-article-type"], "pdf");
        assert_eq!(
            response.headers()["content-type"],
            "application/octet-stream"
        );
        let mut body = response.into_http().into_body().into_data_stream();
        assert_eq!(body.next().await.unwrap().unwrap(), "%P");
        assert_eq!(body.next().await.unwrap().unwrap(), "DF-1.7");
        assert_eq!(SLOT.available_permits(), 0);
        drop(body);
        assert_eq!(SLOT.available_permits(), 1);
    }

    #[tokio::test]
    async fn icon_relay_is_bounded_and_never_serves_active_markup() {
        static SLOT: Semaphore = Semaphore::const_new(1);
        for (mime, size, expected) in [
            ("image/svg+xml", 16, StatusCode::OK),
            ("image/png", 524289, StatusCode::PAYLOAD_TOO_LARGE),
            ("text/html", 12, StatusCode::UNSUPPORTED_MEDIA_TYPE),
        ] {
            let upstream = http::Response::builder()
                .header("content-type", mime)
                .header("content-length", size)
                .body(vec![0u8; size])
                .unwrap()
                .into();
            let response = stream_article(upstream, SLOT.try_acquire().unwrap(), true).await;
            assert_eq!(response.status(), expected);
            if expected == StatusCode::OK {
                assert_eq!(
                    response.headers()["content-type"],
                    "application/octet-stream"
                );
                assert_eq!(response.headers()["x-article-type"], mime);
            }
        }
    }

    #[tokio::test]
    async fn rejects_other_formats_and_bounds_unknown_length_bodies() {
        static SLOT: Semaphore = Semaphore::const_new(1);
        let other = http::Response::new("not a PDF").into();
        let response = stream_article(other, SLOT.try_acquire().unwrap(), false).await;
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let chunk = axum::body::Bytes::from(vec![0u8; 1024 * 1024]);
        let body = reqwest::Body::wrap_stream(stream::iter(
            (0..101).map(move |_| Ok::<_, std::io::Error>(chunk.clone())),
        ));
        let upstream = http::Response::builder()
            .header("content-type", "text/html")
            .body(body)
            .unwrap()
            .into();
        let response = stream_article(upstream, SLOT.try_acquire().unwrap(), false).await;
        assert_eq!(response.headers()["x-article-type"], "html");
        let mut body = response.into_http().into_body().into_data_stream();
        for _ in 0..100 {
            assert!(body.next().await.unwrap().is_ok());
        }
        assert!(body.next().await.unwrap().is_err());
    }
}
