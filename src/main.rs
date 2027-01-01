mod fetch;
mod relay;

use laravel::http::middleware::{LimitBody, LimitUploads, Throttle};
use laravel::http::{Next, middleware};
use laravel::prelude::*;
use std::process::ExitCode;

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
                    .post("/article", relay::read_article)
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
