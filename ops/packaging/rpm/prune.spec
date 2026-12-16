Name:           prune
Version:        0.1.0
Release:        1%{?dist}
Summary:        Linux system maintenance utility built with Electrobun and WebKitGTK
License:        MIT
URL:            https://github.com/prune-linux/prune

Requires:       python3 >= 3.10
Requires:       polkit
Requires:       pkexec
Requires:       libayatana-appindicator-gtk3
Requires:       webkit2gtk4.1
Recommends:     fwupd
Recommends:     snapper

%description
Prune is a native Linux system maintenance utility featuring progressive storage
insights, safe staged cleaning, zero-spawn Linux telemetry, atomic package
updates with pre/post snapshots, and LVFS firmware & driver visibility.

%install
install -d %{buildroot}/usr/lib/prune
install -m 0755 ops/helper/prune-helper-session %{buildroot}/usr/lib/prune/prune-helper-session
install -m 0755 ops/helper/prune-helper-firmware %{buildroot}/usr/lib/prune/prune-helper-firmware
install -m 0644 ops/helper/prune_helper_core.py %{buildroot}/usr/lib/prune/prune_helper_core.py

install -d %{buildroot}/usr/share/polkit-1/actions
install -m 0644 ops/polkit/dev.prune.linux.policy %{buildroot}/usr/share/polkit-1/actions/dev.prune.linux.policy

install -d %{buildroot}/usr/lib/prune/app
cp -a build/stable-linux-x64/Prune/. %{buildroot}/usr/lib/prune/app/

install -d %{buildroot}/usr/bin
cat > %{buildroot}/usr/bin/prune << 'EOF'
#!/bin/sh
exec /usr/lib/prune/app/bin/launcher "$@"
EOF
chmod 0755 %{buildroot}/usr/bin/prune

install -d %{buildroot}/usr/share/applications
install -m 0644 ops/packaging/linux/prune.desktop %{buildroot}/usr/share/applications/prune.desktop

install -d %{buildroot}/usr/share/icons/hicolor
cp -a ops/packaging/linux/hicolor/. %{buildroot}/usr/share/icons/hicolor/
find %{buildroot}/usr/share/icons/hicolor -type d -exec chmod 0755 {} +
find %{buildroot}/usr/share/icons/hicolor -type f -exec chmod 0644 {} +

%files
%attr(0755,root,root) /usr/bin/prune
%attr(0755,root,root) %dir /usr/lib/prune
%attr(0755,root,root) /usr/lib/prune/prune-helper-session
%attr(0755,root,root) /usr/lib/prune/prune-helper-firmware
%attr(0644,root,root) /usr/lib/prune/prune_helper_core.py
/usr/lib/prune/app
%attr(0644,root,root) /usr/share/polkit-1/actions/dev.prune.linux.policy
%attr(0644,root,root) /usr/share/applications/prune.desktop
%attr(0644,root,root) /usr/share/icons/hicolor/*/apps/prune*
