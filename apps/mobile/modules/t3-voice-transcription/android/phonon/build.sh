#!/usr/bin/env bash
# Builds libt3phonon.so for 64-bit ARM phones into the folder given as $1. Needs Rust and the NDK.
set -euo pipefail
cd "$(dirname "$0")"
out=$1
target=aarch64-linux-android
ndk=${ANDROID_NDK_HOME:?}/toolchains/llvm/prebuilt/linux-x86_64/bin
export PATH="$ndk:$PATH"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$ndk/${target}26-clang"
export CC_aarch64_linux_android="$ndk/${target}26-clang" AR_aarch64_linux_android="$ndk/llvm-ar"
# Phones with these instructions speak several times faster; 16 KB pages are required by new ones.
export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="-Ctarget-feature=+dotprod,+fp16 --remap-path-prefix=$HOME=. -Clink-arg=-Wl,-z,max-page-size=16384"
cargo build --release --target "$target"
mkdir -p "$out/arm64-v8a"
cp "${CARGO_TARGET_DIR:-target}/$target/release/libt3phonon.so" "$out/arm64-v8a/"
