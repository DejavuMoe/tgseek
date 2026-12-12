#!/bin/sh
# Builds the local fixtures of the in-image sandbox test (scripts/sandbox-test.sh).
# Runs in the image's own `sandbox-exec` build stage (Debian 13 with gcc), so the
# binaries match the runtime's C library. Usage: build-fixtures.sh <source dir> <output dir>
set -eu
src=$1
out=$2
rm -rf "${out:?}/fixtures" "${out:?}/bin"
mkdir -p "$out/fixtures/bin" "$out/fixtures/lib" "$out/bin" /tmp/sb0-stage/pkg/bin
cc -O2 -Wall -Wextra -Werror -o "$out/bin/sb0-probe" "$src/probe.c"

# Row 6: a program linked against a library that is not in the system search path.
cc -O2 -shared -fPIC -o "$out/fixtures/lib/libsb0.so" "$src/fixtures/libsb0.c"
cc -O2 -o "$out/fixtures/bin/sb0-linked" "$src/fixtures/sb0-linked.c" -L"$out/fixtures/lib" -lsb0

# Row 8: a tool larger than a member's 50 MiB workspace (an ELF with 52 MiB of padding).
cc -O2 -o "$out/fixtures/bin/sb0-big" "$src/fixtures/sb0-big.c"
head -c 54525952 /dev/zero >> "$out/fixtures/bin/sb0-big"

# Row 4: a tool installed into the toolbox.
cp "$src/fixtures/sb0-hello" "$out/fixtures/bin/sb0-hello"

# Row 1: an archive that carries an executable mode and an old modification time.
printf '#!/bin/sh\necho tar-tool-ok\n' > /tmp/sb0-stage/pkg/bin/tool
printf 'data\n' > /tmp/sb0-stage/pkg/data.txt
chmod 0755 /tmp/sb0-stage/pkg/bin/tool
chmod 0644 /tmp/sb0-stage/pkg/data.txt
tar --owner=0 --group=0 --numeric-owner --mtime=@1577836800 -cf "$out/fixtures/modes.tar" -C /tmp/sb0-stage pkg

# Row 10: the signed Debian archive tgseek-pkg installs from (made by make-deb-repo.ts; byte-exact).
cp -r "$src/fixtures/deb-repo" "$out/fixtures/deb-repo"

# Rows 5 and 7, and the measurements: scripts run inside the sandbox.
cp "$src/fixtures/svc.pl" "$src/fixtures/work.ts" "$out/fixtures/"
chmod -R a+rX "$out"
chmod 0755 "$out/fixtures/bin/"* "$out/bin/"*
