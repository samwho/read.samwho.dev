use reqwest::{
    Client, Url,
    dns::{Addrs, Name, Resolve, Resolving},
    header, redirect,
};
use std::{net::IpAddr, time::Duration};
use tokio::net::lookup_host;

pub const MAX_BYTES: usize = 100 * 1024 * 1024;
const MAX_REDIRECTS: usize = 4;

// Only accept DNS names on the scheme's default port. Url normalizes numeric
// spellings (including abbreviated IPv4) to IP literals, not domains.
fn allowed(url: &Url) -> bool {
    let Some(name) = url.domain().map(|host| host.trim_end_matches('.')) else {
        return false;
    };
    url.as_str().len() <= 4096
        && matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && name.contains('.')
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
        && !name.ends_with(".localhost")
        && !name.ends_with(".local")
        && !name.ends_with(".internal")
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            !v4.is_private()
                && !v4.is_loopback()
                && !v4.is_link_local()
                && !v4.is_documentation()
                && !matches!(
                    v4.octets(),
                    [0 | 224.., ..]
                        | [100, 64..=127, ..]
                        | [168, 63, 129, 16]
                        | [192, 0, 0, _]
                        | [192, 88, 99, _]
                        | [198, 18..=19, ..]
                )
        }
        IpAddr::V6(v6) => {
            // Global unicast only, excluding special-purpose, documentation
            // and transition networks (including Teredo and 6to4).
            let [a, b, ..] = v6.segments();
            (0x2000..0x4000).contains(&a)
                && !matches!((a, b), (0x2001, 0..=0x1ff | 0xdb8) | (0x2002 | 0x3fff, _))
        }
    }
}

// Check addresses inside the connector, not in a separate DNS preflight.
// No second lookup can change which IP is used. TLS still sees the domain.
struct PublicDns;

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addresses: Vec<_> = lookup_host((name.as_str(), 0)).await?.collect();
            if addresses.is_empty() || addresses.iter().any(|addr| !public(addr.ip())) {
                return Err("not a public destination".into());
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

pub async fn page(input: &str, icon: bool) -> Option<reqwest::Response> {
    let mut url = Url::parse(input).ok()?;
    let client = Client::builder()
        .no_proxy()
        .dns_resolver(PublicDns)
        .redirect(redirect::Policy::none())
        .connect_timeout(Duration::from_secs(4))
        .read_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(180))
        .user_agent("ReadAloud/1.0 (+https://read.samwho.dev)")
        .build()
        .ok()?;
    for hop in 0..=MAX_REDIRECTS {
        url.set_fragment(None);
        if !allowed(&url) {
            return None;
        }
        let response = client
            .get(url.clone())
            .header(
                header::ACCEPT,
                if icon {
                    "image/*"
                } else {
                    "text/html, application/xhtml+xml, application/pdf"
                },
            )
            .send()
            .await
            .ok()?;
        if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) && hop < MAX_REDIRECTS
        {
            let location = response.headers().get(header::LOCATION)?.to_str().ok()?;
            url = url.join(location).ok()?;
            continue;
        }
        return response.status().is_success().then_some(response);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_the_resolved_url_of_every_redirect() {
        let base = Url::parse("https://samwho.dev/memory-allocation").unwrap();
        for target in [
            "../",
            "/article",
            "https://example.org:443/a",
            "http://example.org:80/a",
        ] {
            assert!(allowed(&base.join(target).unwrap()), "{target}");
        }
        for target in [
            "file:///etc/hosts",
            "ftp://example.org",
            "https://user:pass@example.org",
            "//example.org:8443",
            "//127.1",
            "//2130706433",
            "//[::1]",
            "//localhost",
            "//printer.local.",
            "//metadata.google.internal",
            "//intranet",
        ] {
            assert!(!allowed(&base.join(target).unwrap()), "{target}");
        }
    }

    #[test]
    fn public_dns_rejects_private_special_and_transition_networks() {
        for address in [
            "0.0.0.0",
            "10.0.0.1",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.168.0.1",
            "198.18.0.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "64:ff9b::a00:1",
            "2001::1",
            "2001:db8::1",
            "2002:7f00:1::",
            "fd00::1",
            "fe80::1",
            "ff02::1",
        ] {
            assert!(!public(address.parse().unwrap()), "{address}");
        }
        for address in ["1.1.1.1", "2606:4700:4700::1111"] {
            assert!(public(address.parse().unwrap()), "{address}");
        }
    }
}
