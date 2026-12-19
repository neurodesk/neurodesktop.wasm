ARG DEBIAN=docker.io/library/debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
FROM scratch AS apptainer
# Apptainer's immutable non-setuid arm64 Debian trixie+ release package (GitHub Releases,
# unlike Launchpad PPA which prunes superseded patch builds).
ADD --checksum=sha256:bd7730a236efdb6268464ab96f652b359a768477450b793f34ca94f8be5ebe1a \
    https://github.com/apptainer/apptainer/releases/download/v1.6.0/apptainer_1.6.0-trixie%2B_arm64.deb /apptainer.deb

# Xorg loads Mesa at startup. Build the virgl driver
# from the distro's patched source without the LLVM-backed hardware drivers.
FROM ${DEBIAN} AS desktop-mesa
WORKDIR /build
RUN sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
      build-essential meson ninja-build pkgconf flex bison python3-mako python3-ply python3-yaml python3-packaging \
      libdrm-dev libexpat1-dev libx11-dev libx11-xcb-dev libxxf86vm-dev libxfixes-dev libxext-dev \
      libxcb-glx0-dev libxcb-dri2-0-dev libxcb-dri3-dev libxcb-present-dev libxcb-randr0-dev \
      libxcb-shm0-dev libxcb-sync-dev libxshmfence-dev libxrandr-dev libzstd-dev zlib1g-dev libglvnd-dev \
    && apt-get source mesa && cd mesa-*/ \
    && meson setup build --buildtype=release --prefix=/usr/local/lib/neurodesktop/mesa --libdir=lib \
      -Dplatforms=x11 -Dgallium-drivers=virgl,softpipe -Dvulkan-drivers= -Dllvm=disabled \
      -Dglx=dri -Degl=enabled -Dglvnd=enabled -Dgallium-va=disabled -Dgallium-vdpau=disabled \
    && meson install -C build --strip \
    && rm -rf /usr/local/lib/neurodesktop/mesa/lib/pkgconfig

FROM ${DEBIAN} AS desktop

RUN --mount=from=apptainer,source=/,target=/tmp/packages \
    test "$(dpkg --print-architecture)" = arm64 \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash dbus dbus-x11 desktop-file-utils libglib2.0-bin fonts-dejavu-core fuse-overlayfs libseccomp2 lmod adwaita-icon-theme-legacy \
      lxterminal openbox pcmanfm python3 squashfuse xserver-xorg-core xserver-xorg-input-evdev x11-xserver-utils libegl-mesa0 libgl1-mesa-dri libglx-mesa0 libvulkan1 mesa-utils vulkan-tools x11-utils xauth xdotool \
      /tmp/packages/apptainer.deb \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash --uid 1000 user \
    && mkdir -p /usr/local/libexec /cvmfs/neurodesk.ardc.edu.au \
    && printf '%s\n' neurodesktop >/etc/hostname \
    && printf '%s\n' '127.0.0.1 localhost neurodesktop' '::1 localhost' >/etc/hosts.neurodesktop \
    && printf '%s\n' neurodesktop >/usr/lib/kw-distro \
    && printf '%s\n' '. /usr/local/lib/neurodesktop-profile' >>/home/user/.bashrc \
    && chown 1000:1000 /home/user/.bashrc

COPY --from=desktop-mesa /usr/local/lib/neurodesktop/mesa/lib/ /usr/local/lib/neurodesktop/mesa/lib/
COPY --chmod=0755 kw-init /usr/local/sbin/kw-init
COPY --chmod=0755 session /usr/local/bin/neurodesktop-session
COPY container-env /usr/local/lib/neurodesktop-container-env
COPY --chmod=0755 neurodesk-container /usr/local/libexec/neurodesk-container
COPY --chmod=0755 neurodesk-menu.py /usr/local/libexec/neurodesk-menu
COPY profile /usr/local/lib/neurodesktop-profile
RUN apptainer version && test -x /usr/lib/xorg/Xorg && test -x /usr/bin/openbox \
    && test -s /usr/share/dbus-1/system.conf && test ! -e /usr/bin/Xtigervnc

FROM ${DEBIAN} AS pack
RUN apt-get update && apt-get install -y --no-install-recommends erofs-utils
COPY --from=desktop / /rootfs/
RUN rm -f /rootfs/etc/machine-id /rootfs/var/lib/dbus/machine-id /rootfs/var/cache/debconf/*-old /rootfs/var/log/dpkg.log /rootfs/var/log/alternatives.log /rootfs/var/log/apt/* \
    && (cd /rootfs && find . -type f ! -name kw-image -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-32) \
      | sed 's/^/neurodesktop-/' >/rootfs/usr/lib/kw-image \
    && mkdir /output \
    && mkfs.erofs -d0 -L kwroot -z lzma,level=4 -C262144 -Eztailpacking -T 0 /output/neurodesktop.erofs /rootfs

FROM scratch AS image
COPY --from=pack /output/neurodesktop.erofs /
