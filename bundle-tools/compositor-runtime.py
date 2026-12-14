#!/usr/bin/env python3
"""Fetch, assemble, and verify the Linux bundle's compositor runtime.

    compositor-runtime.py fetch <Packages.xz> <workdir> <output root>
                              [--lib-package <package>...] <spec...>
    compositor-runtime.py verify <output root>

A spec is "sway=sway,grim" (programs of that package) or
"xkb-data:usr/share/X11/xkb" (a data tree to keep). Starting from the
programs, DT_NEEDED is followed from ELF file to ELF file, and a dependency
package is taken only when it provides a library that is still missing.
"--lib-package <package>" forces a package's libraries into the runtime even
when no DT_NEEDED names them — a dlopen-only dependency, or a soname the
loader would otherwise resolve from the machine. The C library, the graphics
stack and what depends on them stay with the machine (HOST below) — nothing of
the machine's graphics stack is bundled and nothing of the bundle's libraries
reaches the machine: every ELF, soname aliases included, gets a DT_RUNPATH to
its own directory, so the runtime needs no LD_LIBRARY_PATH. Every download is
checked against the index's SHA-256; extraction drops extended attributes, so
no file capability survives. Assembling executes nothing; verify loads the two
programs it ships and audits what the loader opens.

`verify` re-checks a root as laid out for the archive (compositor-runtime/):
every ELF's DT_NEEDED resolves within bin/ or lib/ or names a declared
machine library; every ELF carries its DT_RUNPATH; no graphics-driver library
(mesa/DRI) is inside; every used package's license text is present; the
recorded glibc floor is at or below the allowed floor; the manifest names the
programs the drivers expect; and the programs load: `sway --version` and
`grim -h` exit 0 (grim 1.4.0 has no `--version`), with an LD_DEBUG trace
confirming no bundled object resolves a dependency from outside the runtime
that the manifest does not declare as the machine's.

Layout of <output root>:
    bin/ (programs)   lib/ (libraries, soname aliases flattened)   share/ (data, licenses)
    manifest.json
"""


import hashlib, json, lzma, os, re, shutil, struct, subprocess, sys

# Libraries that belong to the machine.
HOST = re.compile(
    r'^(libc\.so\.6|libm\.so\.6|libpthread\.so\.0|libdl\.so\.2|librt\.so\.1|ld-linux-x86-64\.so\.2'
    # the graphics stack, which must match the kernel and the card
    r'|libdrm\.so\.2|libEGL\.so\.1|libGLESv2\.so\.2|libgbm\.so\.1|libudev\.so\.1'
    # expat: every build in the source distribution needs a newer glibc than the floor allows;
    # fontconfig, which every graphical desktop has, already requires it on the machine
    r'|libexpat\.so\.1'
    # the machine's graphics stack uses the same copy in-process when the desktop runs in a window
    r'|libwayland-client\.so\.0)$')
# Packages that are never taken: daemons, kernels, fonts, documentation and the like.
NEVER = re.compile(r'^(adduser|passwd|debconf|dpkg|libc-bin|init-system-helpers|systemd|systemd-sysv|dbus|dbus-user-session|polkitd|policykit-1|pkexec'
                   r'|util-linux|mount|locales|install-info|gcc-12-base|libc6|libgcc-s1|libstdc\+\+6|shared-mime-info|fontconfig-config'
                   r'|fonts-.*|libgl1-mesa-dri|mesa-.*|wayland-protocols)$')
# The oldest system library version the runtime may require.
FLOOR = 'GLIBC_2.35'
# The C and C++ runtime the loader itself takes from the machine; every ELF may
# depend on these without the manifest declaring them.
C_RUNTIME = {'ld-linux-x86-64.so.2', 'libc.so.6', 'libm.so.6', 'libpthread.so.0', 'libdl.so.2', 'librt.so.1',
             'libgcc_s.so.1', 'libstdc++.so.6'}
# The two programs a runtime is verified by loading, and a flag each accepts.
SMOKE = (('sway', '--version'), ('grim', '-h'))
# A search line's requester, when the object that asks has a DT_RUNPATH.
RUNPATH_FROM = re.compile(r'\(RUNPATH from file (/\S+)\)')
# The path a loader actually opened, from its LD_DEBUG trace.
TRIED = re.compile(r'^\s*(?:\(no such file\)|trying file=(/\S+))$')
# Parts of a data tree that are never read when a keymap is compiled: the keyboard geometry
# (xkbcommon has no parser for it) and the layout catalogs for desktop settings tools.
SKIP_DIRS = {'geometry'}
SKIP_FILES = re.compile(r'\.(xml|lst)$')

MIRROR = os.environ.get('DEB_MIRROR', 'http://deb.debian.org/debian/')
PAGE = 4096


def load(path):
    index = {}
    with lzma.open(path, 'rt', encoding='utf8', errors='replace') as f:
        for block in f.read().split('\n\n'):
            fields, key = {}, None
            for line in block.split('\n'):
                if line.startswith((' ', '\t')):
                    if key: fields[key] += '\n' + line.strip()
                elif ':' in line:
                    key, _, value = line.partition(': ')
                    fields[key] = value
            if 'Package' in fields:
                index[fields['Package']] = fields
    return index


def deps(fields):
    out = []
    for group in re.split(r',\s*', fields.get('Depends', '')):
        first = group.split('|')[0].strip()
        if first: out.append(re.split(r'[\s(\[<]', first)[0])
    return out


def vkey(version):
    return tuple(int(x) for x in version.split('_')[-1].split('.'))


def is_elf(path):
    with open(path, 'rb') as f:
        return f.read(4) == b'\x7fELF'


def readelf(path, *flags):
    return subprocess.run(['readelf', *flags, '--wide', path], capture_output=True, text=True).stdout


def needed(path):
    """DT_NEEDED sonames of one ELF file."""
    return re.findall(r'\(NEEDED\).*?\[(.*?)\]', readelf(path, '-d'))


def versions(path):
    """Versions of the C library an ELF file requires."""
    return set(re.findall(r'Name: (GLIBC_(?:\d+\.)*\d+)', readelf(path, '-V')))


def lower_alignment(path):
    """Brings the alignment of loadable segments down to one page. The linkers of the source
    distribution ask for 2 MB (a portability maximum), which makes patchelf pad each rewritten
    file out by up to 2 MB."""
    with open(path, 'r+b') as f:
        head = f.read(64)
        phoff = struct.unpack_from('<Q', head, 32)[0]
        phentsize, phnum = struct.unpack_from('<HH', head, 54)
        for i in range(phnum):
            f.seek(phoff + i * phentsize)
            entry = bytearray(f.read(phentsize))
            if struct.unpack_from('<I', entry, 0)[0] == 1 and struct.unpack_from('<Q', entry, 48)[0] > PAGE:  # PT_LOAD, p_align
                struct.pack_into('<Q', entry, 48, PAGE)
                f.seek(phoff + i * phentsize)
                f.write(entry)


def copy_tree(src, dst):
    """Copies a directory tree without SKIP_DIRS; returns (file count, bytes)."""
    count = size = 0
    for directory, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        rel = os.path.relpath(directory, src)
        os.makedirs(os.path.join(dst, rel), exist_ok=True)
        for f in files:
            path = os.path.join(directory, f)
            if SKIP_FILES.search(f): continue
            if os.path.islink(path): os.symlink(os.readlink(path), os.path.join(dst, rel, f))
            else:
                shutil.copy2(path, os.path.join(dst, rel, f)); size += os.path.getsize(path)
            count += 1
    return count, size


class Assembler:
    def __init__(self, index, work):
        self.index, self.work = index, work
        self.debs = os.path.join(work, 'debs'); self.x = os.path.join(work, 'x')
        os.makedirs(self.debs, exist_ok=True); os.makedirs(self.x, exist_ok=True)
        self.host, self.libs = set(), {}  # package -> {name a library is asked by: real file}
        self.programs, self.data = {}, {}  # package -> programs to keep; package -> directories to keep
        self.needs = {}  # ELF file -> DT_NEEDED names (readelf is slow enough to remember)

    def needed(self, path):
        if path not in self.needs: self.needs[path] = needed(path)
        return self.needs[path]

    def fetch(self, name):
        """Extracted directory of a package (downloaded once, hash-checked)."""
        fields = self.index[name]
        out = os.path.join(self.x, '%s_%s' % (name, re.sub('[:]', '_', fields['Version'])))
        if os.path.isdir(out): return out
        base = os.path.basename(fields['Filename'])
        deb = os.path.join(self.debs, base)
        intact = lambda p: os.path.exists(p) and hashlib.sha256(open(p, 'rb').read()).hexdigest() == fields['SHA256']
        if not intact(deb):
            part = deb + '.part'
            for attempt in range(8):
                r = subprocess.run(['curl', '-sS', '-L', '-C', '-', '-m', '300', '-o', part, MIRROR + fields['Filename']], capture_output=True, text=True)
                if r.returncode == 0 and intact(part):
                    os.replace(part, deb); break
                print('   retry %s (%s)' % (base, r.stderr.strip()[-80:]), flush=True)
            else:
                raise SystemExit('could not download %s' % base)
        os.makedirs(out)
        subprocess.run(['ar', 'x', os.path.abspath(deb)], cwd=out, check=True)
        for member in os.listdir(out):
            if member.startswith('data.tar'):
                subprocess.run(['tar', '-xf', member, '--no-xattrs', '--no-same-owner', '--no-same-permissions'], cwd=out, check=True)
                os.unlink(os.path.join(out, member))
        print('   %s %s' % (name, fields['Version']), flush=True)
        return out

    def libraries(self, name):
        """Shared libraries of a package: every name a program can ask for -> the real file."""
        if name in self.libs: return self.libs[name]
        found, root = {}, self.fetch(name)
        for directory, _, files in os.walk(root):
            for f in files:
                path = os.path.join(directory, f)
                if os.path.islink(path):
                    target = os.path.realpath(path)
                    if os.path.isfile(target) and is_elf(target): found[f] = target
                elif is_elf(path):
                    m = re.search(r'\(SONAME\).*?\[(.*?)\]', readelf(path, '-d'))
                    if m:
                        found.setdefault(m.group(1), path); found.setdefault(f, path)
        self.libs[name] = found
        return found

    def start_files(self, name):
        """The files a program root contributes."""
        return {os.path.join(self.fetch(name), 'usr', 'bin', p) for p in self.programs.get(name, [])}


def resolve(a, roots):
    """The root packages, plus every package that provides a library one of them still lacks."""
    bundled, queue = list(roots), list(roots)
    while queue:
        name = queue.pop()
        need = set()
        for path in a.start_files(name) | set(a.libraries(name).values()): need |= set(a.needed(path))
        have = set()
        for n in bundled: have |= set(a.libraries(n).keys())
        for soname in sorted(need):
            if HOST.match(soname):
                a.host.add(soname)
            elif soname not in have:
                for cand in deps(a.index[name]):
                    if cand in bundled or NEVER.match(cand) or cand not in a.index: continue
                    if soname in a.libraries(cand):
                        bundled.append(cand); queue.append(cand); have |= set(a.libraries(cand).keys()); break
    return bundled


def assemble(a, out, roots, lib_packages=()):
    for name in lib_packages:
        if name not in roots: roots.append(name)
    bundled = resolve(a, roots)
    provider = {}  # name a library is asked by -> (package, real file)
    for name in bundled:
        for alias, real in a.libraries(name).items(): provider.setdefault(alias, (name, real))
    files, queue, unresolved = {}, [], []
    for name in roots: queue += a.start_files(name)
    for name in lib_packages: queue += list(a.libraries(name).values())
    while queue:
        path = queue.pop()
        if path in files: continue
        base = os.path.basename(path)
        files[path] = provider[base][0] if base in provider else next(r for r in roots if path in a.start_files(r))
        for soname in sorted(a.needed(path)):
            if HOST.match(soname): a.host.add(soname)
            elif soname not in provider:
                if soname not in unresolved: unresolved.append(soname)
            elif provider[soname][1] not in files and provider[soname][1] not in queue:
                queue.append(provider[soname][1])
    if unresolved:
        raise SystemExit('nothing provides: %s' % ', '.join(unresolved))

    for sub in ('bin', 'lib', 'share'): os.makedirs(os.path.join(out, sub))
    for real in sorted(files):
        program = '/usr/bin/' in real
        dst = os.path.join(out, 'bin' if program else 'lib', os.path.basename(real))
        shutil.copy2(real, dst)
        lower_alignment(dst)
        for alias, (owner, target) in provider.items():
            if target == real and alias != os.path.basename(real):
                link = os.path.join(out, 'lib', alias)
                if not os.path.exists(link): shutil.copy2(real, link)

    data = []
    for name, paths in a.data.items():
        for rel in paths:
            count, size = copy_tree(os.path.join(a.fetch(name), rel), os.path.join(out, 'share', name, os.path.basename(rel)))
            data.append({'package': name, 'from': rel, 'files': count, 'bytes': size})
    used = sorted({owner for owner in files.values()} | set(a.data))
    for name in used:
        doc = os.path.join(a.fetch(name), 'usr', 'share', 'doc', name, 'copyright')
        if os.path.isfile(doc):
            os.makedirs(os.path.join(out, 'share', 'licenses'), exist_ok=True)
            shutil.copy2(doc, os.path.join(out, 'share', 'licenses', name))

    # The archive format cannot restore symlinks, so the runtime ships
    # flattened: every link becomes a real copy of what it points at. A link
    # whose target has already been materialized under another name is left
    # as the file it now is.
    for directory, _, names in os.walk(out):
        for name in names:
            path = os.path.join(directory, name)
            if not os.path.islink(path): continue
            target = os.path.realpath(path)
            os.unlink(path)
            if os.path.exists(target): shutil.copy2(target, path)
    # One RUNPATH for every ELF, after the soname aliases exist as real files:
    # DT_RUNPATH is not transitive, so an object without it sends the loader to
    # the machine for its own dependencies. That is how the earlier runtime
    # loaded the machine's libgudev (a dt-needed of the bundled libwacom) against
    # the bundle's GLib — the soname alias was a copy that had missed the patch.
    for sub, rpath in (('bin', '$ORIGIN/../lib'), ('lib', '$ORIGIN')):
        for name in sorted(os.listdir(os.path.join(out, sub))):
            path = os.path.join(out, sub, name)
            if not is_elf(path): continue
            subprocess.run(['patchelf', '--set-rpath', rpath, path], check=True)
    real_libs = [os.path.join(out, 'lib', p) for p in os.listdir(os.path.join(out, 'lib')) if not os.path.islink(os.path.join(out, 'lib', p))]
    floor = max((v for p in [os.path.join(out, 'bin', b) for b in os.listdir(os.path.join(out, 'bin'))] + real_libs for v in versions(p)), key=vkey, default='GLIBC_0')
    if vkey(floor) > vkey(FLOOR):
        raise SystemExit('glibc floor %s is above the allowed %s' % (floor, FLOOR))
    manifest = {
        'programs': sorted(os.path.basename(p) for p in files if '/usr/bin/' in p),
        'libraries': [{'file': os.path.basename(p), 'package': o, 'version': a.index[o]['Version']} for p, o in sorted(files.items()) if '/usr/bin/' not in p],
        'data': data,
        'packages': [{'name': n, 'version': a.index[n]['Version'], 'sha256': a.index[n]['SHA256'], 'file': os.path.basename(a.index[n]['Filename'])} for n in used],
        'machine_libraries': sorted(a.host),
        'glibc_floor': floor,
    }
    json.dump(manifest, open(os.path.join(out, 'manifest.json'), 'w'), indent=1)
    print('programs: %s' % ', '.join(manifest['programs']))
    print('libraries: %d from %d packages, %.1f MB' % (len(manifest['libraries']), len({l['package'] for l in manifest['libraries']}),
                                                        sum(os.path.getsize(p) for p in real_libs) / 1e6))
    print('data: %s' % ', '.join('%s %s (%d files, %.2f MB)' % (d['package'], d['from'], d['files'], d['bytes'] / 1e6) for d in data))
    print('machine libraries: %s' % ', '.join(manifest['machine_libraries']))
    print('glibc floor: %s' % floor)
    return manifest


EXPECTED_PROGRAMS = {'sway', 'grim'}


def parse_specs(a, specs):
    roots = []
    for spec in specs:
        name, sep, what = spec.partition('=')
        if sep: a.programs[name] = what.split(',')
        else:
            name, _, what = spec.partition(':')
            if what: a.data.setdefault(name, []).append(what)
        if name not in roots: roots.append(name)
    return roots


def machine_loads(trace, root):
    """What an LD_DEBUG=libs trace says was opened outside the runtime, with the
    object that asked. Only attributable loads are returned: a search path the
    loader labels "(RUNPATH from file …)" names the requester, and one that names
    none (an object with no RUNPATH) is the shape the RUNPATH check reports."""
    prefix = os.path.abspath(root) + os.sep
    lines, requesters, seeking, result = trace.splitlines(), [], False, []
    for index, raw in enumerate(lines):
        line = re.sub(r'^\s*\d+:\s*', '', raw)
        if re.match(r'^find library=\S+ \[\d+\]; searching', line):
            requesters, seeking = [], True
            continue
        if not seeking: continue
        found = RUNPATH_FROM.search(line)
        if found: requesters.append(found.group(1))
        tried = TRIED.match(line)
        if tried is None or tried.group(1) is None: continue
        after = lines[index + 1].strip() if index + 1 < len(lines) else ''
        if after == '(no such file)': continue
        opened = tried.group(1)
        for who in requesters:
            if who.startswith(prefix) and not opened.startswith(prefix): result.append((opened, who))
        seeking = False
    return result


def verify(out):
    """Re-checks an assembled runtime: closure, RUNPATH, licenses, floor, no graphics driver, and the programs load."""
    manifest = json.load(open(os.path.join(out, 'manifest.json')))
    failures = []
    programs = set(manifest['programs'])
    missing = EXPECTED_PROGRAMS - programs
    if missing: failures.append('programs missing: %s' % ', '.join(sorted(missing)))
    bundled = {os.path.basename(p) for p in os.listdir(os.path.join(out, 'lib'))}
    machine = set(manifest['machine_libraries'])
    declared = {l['file'] for l in manifest['libraries']}
    for directory in ('bin', 'lib'):
        for name in sorted(os.listdir(os.path.join(out, directory))):
            path = os.path.join(out, directory, name)
            if os.path.islink(path) or not is_elf(path): continue
            for soname in needed(path):
                if HOST.match(soname):
                    if soname not in machine: failures.append('%s asks machine library %s the manifest does not declare' % (name, soname))
                elif soname not in bundled and soname != name:
                    failures.append('%s asks %s: nothing in lib/ provides it' % (name, soname))
    # Every ELF carries its own RUNPATH, soname aliases included: DT_RUNPATH is
    # not transitive, and an object without one leaves the runtime for its own
    # dependencies (how the earlier runtime loaded the machine's libgudev against
    # the bundle's GLib).
    for directory, rpath in (('bin', '$ORIGIN/../lib'), ('lib', '$ORIGIN')):
        for name in sorted(os.listdir(os.path.join(out, directory))):
            path = os.path.join(out, directory, name)
            if not is_elf(path): continue
            found = re.search(r'\(RUNPATH\).*?\[(.*?)\]', readelf(path, '-d'))
            if found is None or rpath not in found.group(1).split(':'):
                failures.append('%s has no %s in its RUNPATH' % (name, rpath))
    # The graphics stack stays with the machine: no library may come from a
    # driver package (libxcb's DRI protocol stubs are protocol libraries, not drivers).
    drivers = sorted({l['package'] for l in manifest['libraries'] if re.search(r'mesa|libgl1|vulkan|gallium', l['package'], re.I)})
    if drivers: failures.append('graphics-driver packages inside: %s' % ', '.join(drivers))
    # The assembler lays each package's copyright text out as share/licenses/<name>.
    for package in manifest['packages']:
        if not os.path.isfile(os.path.join(out, 'share', 'licenses', package['name'])):
            failures.append('no license text for %s' % package['name'])
    if vkey(manifest['glibc_floor']) > vkey(FLOOR):
        failures.append('glibc floor %s above the allowed %s' % (manifest['glibc_floor'], FLOOR))
    undelivered = [l['file'] for l in manifest['libraries'] if l['file'] not in declared and l['file'] not in bundled]
    if undelivered: failures.append('manifest names undelivered libraries: %s' % ', '.join(sorted(undelivered)))
    # Load the runtime once. A load-time symbol error fails the smoke, and no
    # bundled object may resolve a dependency from outside the runtime unless the
    # manifest declares it as the machine's (or it is the C runtime itself).
    for program, flag in SMOKE:
        path = os.path.join(out, 'bin', program)
        if not os.path.isfile(path) or not is_elf(path): continue
        # Production shape: the runtime's own DT_RUNPATHs only. LD_LIBRARY_PATH
        # would force every soname out of lib/ and paper over a missing RUNPATH.
        env = {key: value for key, value in os.environ.items() if key not in ('LD_LIBRARY_PATH', 'LD_PRELOAD', 'LD_AUDIT')}
        result = subprocess.run([path, flag], capture_output=True, text=True, timeout=120,
                                env={**env, 'LD_DEBUG': 'libs'})
        if result.returncode != 0:
            tail = (result.stderr.strip().splitlines() or ['no output'])[-1][:200]
            failures.append('%s %s exits %d: %s' % (program, flag, result.returncode, tail))
            continue
        for opened, requester in machine_loads(result.stderr, out):
            base = os.path.basename(opened)
            if base in machine or base in C_RUNTIME: continue
            failures.append('%s opens %s from the machine (asked by %s); the manifest does not declare it'
                            % (program, opened, os.path.basename(requester)))
    if failures:
        for one in failures: print('compositor-runtime verify: %s' % one, file=sys.stderr)
        raise SystemExit('compositor-runtime verify: %d failure(s)' % len(failures))
    print('compositor-runtime verify: %s passes (%d programs, %d libraries, floor %s)'
          % (out, len(programs), len(declared), manifest['glibc_floor']))


def main():
    argv = sys.argv[1:]
    if not argv:
        raise SystemExit(__doc__.strip())
    if argv[0] == 'verify':
        if len(argv) != 2: raise SystemExit('usage: compositor-runtime.py verify <output root>')
        verify(argv[1])
        return
    if argv[0] == 'fetch':
        rest, lib_packages, awaiting = [], [], False
        for value in argv[1:]:
            if awaiting:
                lib_packages.append(value); awaiting = False
            elif value == '--lib-package':
                awaiting = True
            else:
                rest.append(value)
        if awaiting: raise SystemExit('--lib-package needs a package name')
        if len(rest) < 4: raise SystemExit('usage: compositor-runtime.py fetch <Packages.xz> <workdir> <output root> [--lib-package <package>...] <spec...>')
        index_path, work, out, *specs = rest
        if os.path.exists(out): shutil.rmtree(out)
        a = Assembler(load(index_path), work)
        for name in lib_packages:
            if name not in a.index: raise SystemExit('--lib-package %s is not in the index' % name)
        assemble(a, out, parse_specs(a, specs), lib_packages)
        verify(out)
        return
    raise SystemExit('unknown subcommand %r; expected fetch or verify' % argv[0])


if __name__ == '__main__':
    main()
