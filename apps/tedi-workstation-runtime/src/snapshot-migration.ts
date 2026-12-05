// The old root filesystem stays in a disposable container. Only the checkout
// tree (including installed dependencies) and the package cache cross images.
export const EXPORT_WORKSPACE = `
set -eu
cd /workspace
set --
for dir in repos cache cache/package-managers; do
  [ ! -L "$dir" ] || exit 1
done
for dir in repos cache/package-managers; do
  if [ -d "$dir" ]; then set -- "$@" "$dir"; fi
done
exec tar -cf - -T /dev/null "$@"
`;

export const IMPORT_WORKSPACE = `
set -eu
cd /workspace
tar --ignore-zeros -xf -
`;
