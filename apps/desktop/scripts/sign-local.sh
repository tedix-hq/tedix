#!/bin/bash
# Keep the Local Build's designated requirement stable across source changes.
# Never add this developer identity to the trust store or keychain search list.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin
app=$1
id=dev.tedix.desktop.local
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist") == "$id" ]] || exit 1
dir="$HOME/Library/Application Support/Tedix Local Signing"
if [[ ! -d "$dir" ]]; then
    tmp=$(mktemp -d "$dir.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    kc="$tmp/signing.keychain"
    uuidgen > "$tmp/password"
    pw=$(cat "$tmp/password")
    # security create-keychain would also change the user's search list.
    swift -e 'import Security
        var keychain: SecKeychain?
        let password = CommandLine.arguments[2]
        exit(SecKeychainCreate(CommandLine.arguments[1], UInt32(password.utf8.count),
            password, false, nil, &keychain))' "$kc" "$pw"
    openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -sha256 \
        -keyout "$tmp/key" -out "$tmp/cert" -config /dev/stdin <<'CONFIG'
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=Tedix Local Build
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
CONFIG
    openssl pkcs12 -export -in "$tmp/cert" -inkey "$tmp/key" -out "$tmp/local.p12" -passout file:"$tmp/password"
    security unlock-keychain -p "$pw" "$kc"
    security import "$tmp/local.p12" -f pkcs12 -k "$kc" -x -P "$pw" -T /usr/bin/codesign
    security set-key-partition-list -S apple-tool: -s -k "$pw" "$kc" >/dev/null
    security lock-keychain "$kc"
    rm "$tmp/key" "$tmp/cert" "$tmp/local.p12"
    # Publish only a complete identity. A concurrent first build must not replace it.
    mkdir "$dir"
    mv "$kc" "$tmp/password" "$dir/"
    rm -rf "$tmp"
    trap - EXIT
fi
kc="$dir/signing.keychain"
security unlock-keychain -p "$(cat "$dir/password")" "$kc"
trap 'security lock-keychain "$kc"' EXIT
fp=$(security find-certificate -Z "$kc" | awk '/SHA-1 hash:/{print $3}')
[[ "$fp" =~ ^[[:xdigit:]]{40}$ ]] || exit 1
requirement="identifier \"$id\" and certificate leaf = H\"$fp\""
codesign --force --sign "$fp" --keychain "$kc" --timestamp=none \
    --preserve-metadata=entitlements,flags,runtime --requirements "=designated => $requirement" "$app"
codesign --verify --strict -R="$requirement" "$app"
