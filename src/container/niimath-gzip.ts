import type { HostCommand, KernelHandle } from "unkernel";

export const niimathBuild = "niimath_arm64_1.0.20261016_20261018";
const directory = "/run/neurodesk-niimath";

/** niimath asks pigz to read stdin and write gzip without a filename or timestamp. */
const gzip: HostCommand = async ({ args, stdin, stdout, signal }) => {
  if (args[0] !== "-n" || args[1] !== "-f" || args[2] !== "-6" ||
      !(args.length === 3 || (args.length === 5 && args[3] === "-p" && /^[1-9]\d*$/.test(args[4])))) {
    throw new Error("Unsupported niimath gzip arguments");
  }
  // kwbox delivers ordinary ArrayBuffer-backed frames over its guest connection.
  const input = stdin as ReadableStream<Uint8Array<ArrayBuffer>>;
  await input.pipeThrough(new CompressionStream("gzip")).pipeTo(stdout, { signal, preventClose: true });
};

/** Register the compressor and install its private launchers in the guest's tmpfs. */
export async function installNiimathGzip(vm: KernelHandle, runtime: "chroot" | "apptainer"): Promise<boolean> {
  if (typeof CompressionStream === "undefined") return false;
  try {
    await vm.addCommand("neurodesk-gzip", gzip);
    const result = await vm.exec("/bin/sh", ["-ec", `
    d=$1
    umask 022
    mkdir -p "$d/bin" "$d/compressor"
    cp /usr/bin/kwbox "$d/kwbox"
    cat > "$d/bin/niimath" <<'WRAPPER'
#!/bin/sh
# Leave explicit compressor settings to niimath. Its pigz writer uses shell
# redirection, so use its internal writer for paths containing backslashes.
if [ -z "\${AFNI_COMPRESSOR+x}\${NIIMATH_GZ_LEVEL+x}" ]; then
  for arg do
    case $arg in *'\\'*) exec /usr/bin/niimath "$@" ;; esac
  done
  export AFNI_COMPRESSOR=PIGZ PATH=${directory}/compressor:$PATH
fi
exec /usr/bin/niimath "$@"
WRAPPER
    cat > "$d/compressor/pigz" <<'COMPRESSOR'
#!/bin/sh
${directory}/kwbox cmd run neurodesk-gzip "$@" || {
  # Let niimath finish writing the pipe so it can retry with its built-in
  # compressor after a failed host command.
  cat >/dev/null
  exit 1
}
COMPRESSOR
    chmod 755 "$d/bin/niimath" "$d/compressor/pigz"
    cat > "$d/activate.sh" <<'ENV'
if [ "$(command -v niimath)" = /usr/bin/niimath ]; then
  export PATH=${directory}/bin:$PATH
fi
ENV
    if [ "$2" = apptainer ]; then
      cat > "$d/apptainer.sh" <<'ENV'
if [ "\${APPTAINER_NAME:-}" = "${niimathBuild}.simg" ]; then . ${directory}/activate.sh; fi
ENV
      # Apply the two read-only binds for this VM session. Keep the image's
      # configuration on disk intact and honor its other site settings.
      config=/etc/apptainer/apptainer.conf
      cp "$config" /run/neurodesk-apptainer.conf
      printf '\\nbind path = %s:%s:ro\\nbind path = %s/apptainer.sh:/.singularity.d/env/99-neurodesk-niimath.sh:ro\\n' "$d" "$d" "$d" >> /run/neurodesk-apptainer.conf
      mount --bind /run/neurodesk-apptainer.conf "$config"
    fi
    `, "sh", directory, runtime], { user: "root" });
    if (result.exitCode !== 0) throw new Error(result.stderr || "Guest setup failed");
    return true;
  } catch (error) {
    console.warn("niimath will use its built-in gzip writer", error);
    return false;
  }
}

/** Mount in the writable root of the supported CVMFS build. */
export const mountNiimathGzip = `
  mkdir -p "$root${directory}"
  mount --bind ${directory} "$root${directory}"
  mount -o remount,bind,ro "$root${directory}"
  ln -s ${directory}/activate.sh "$root/.singularity.d/env/99-neurodesk-niimath.sh"
`;
