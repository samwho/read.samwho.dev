#!/bin/sh
# Cloud ships rustc without rustup. Install only the matching Wasm standard library.
set -eu
target=wasm32-unknown-unknown
sysroot=$(rustc --print sysroot)
if [ -d "$sysroot/lib/rustlib/$target/lib" ]; then
    exit 0
fi

version=$(rustc --version | cut -d' ' -f2)
package="rust-std-$version-$target"
url="https://static.rust-lang.org/dist/$package.tar.gz"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
curl -fsSL --retry 3 "$url" -o "$package.tar.gz"
curl -fsSL --retry 3 "$url.sha256" -o checksum
sha256sum -c checksum
tar -xzf "$package.tar.gz" -C "$sysroot" --strip-components=2 "$package/rust-std-$target/lib"
