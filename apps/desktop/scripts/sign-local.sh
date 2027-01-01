#!/bin/bash
# Keep the designated requirement of Local Build and of Nightly test builds
# stable across source changes, so macOS keeps their permissions. Each has its
# own identity. Never add either to this Mac's trust store or keychain search
# list, and never sign a release with them.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin
app=$1
plist="$app/Contents/Info.plist"
id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")
case "$id" in
    dev.tedix.desktop.local) name='Tedix Local Build' folder='Tedix Local Signing' ;;
    dev.tedix.desktop.nightly)
        # Only `package.ts --test` writes this key. A release has no such key.
        if [[ $(/usr/libexec/PlistBuddy -c 'Print :TedixTestBuild' "$plist" 2>/dev/null) != true ]]; then
            echo 'Refused: this Nightly is not a test build.' >&2
            exit 1
        fi
        name='Tedix Test Build' folder='Tedix Test Signing' ;;
    *) echo "Refused: $id is not a local or test build." >&2; exit 1 ;;
esac
dir="$HOME/Library/Application Support/$folder"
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
        -keyout "$tmp/key" -out "$tmp/cert" -config /dev/stdin <<CONFIG
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=$name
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
# The public certificate, for the test Mac only. It holds no private key.
if [[ $# -gt 1 ]]; then
    security find-certificate -p "$kc" > "$2"
fi
