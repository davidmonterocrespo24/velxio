#!/usr/bin/env python3
"""Write the Arduino core's component manifest with exact versions.

The core's idf_component.yml asks the registry for ranges (">=1.16.0"), so every new build folder takes whatever is
newest that day. This script writes the same manifest with the versions Espressif built the official core package
with, for the components the manifest asks for and for the ones those bring along, and without the speech component
(esp-sr), which adds a machine learning library to every ESP32-S3 and ESP32-P4 build and needs a model partition that
no partition scheme here has.

Run it when the core's version changes (it needs PyYAML and the network is not used):

    pin_components.py <core>/idf_component.yml <folder> core-idf_component.yml

<folder> holds the files `<chip>/dependencies.lock` of the package esp32-arduino-libs that the core's
package/package_esp32_index.template.json names. The image build copies the result over the core's manifest, and
stops if the manifest it was made from is not the one in the tree (install-toolchain.sh).
"""
import hashlib
import re
import sys
from pathlib import Path

import yaml

LEFT_OUT = {'espressif/esp-sr'}
IDF_VERSION = (6, 1)


def rule_holds(text: str, target: str) -> bool:
    return all(_clause(c.strip(), target) for c in text.split('&&'))


def _clause(clause: str, target: str) -> bool:
    if m := re.fullmatch(r'target (not in|in) \[(.*)\]', clause):
        names = {n.strip() for n in m.group(2).split(',')}
        return (target in names) == (m.group(1) == 'in')
    if m := re.fullmatch(r'target (==|!=) (\w+)', clause):
        return (target == m.group(2)) == (m.group(1) == '==')
    if m := re.fullmatch(r'idf_version (>=|<|>|<=) ?(\d+)\.(\d+)(?:\.\d+)?', clause):
        want = (int(m.group(2)), int(m.group(3)))
        return {'>=': IDF_VERSION >= want, '<': IDF_VERSION < want, '>': IDF_VERSION > want, '<=': IDF_VERSION <= want}[m.group(1)]
    raise SystemExit(f'pin_components: a rule this script does not read: {clause!r}')


def applies(dep: dict, target: str) -> bool:
    return all(rule_holds(r['if'], target) for r in dep.get('rules') or [])


def main() -> None:
    manifest_path, locks_dir, out_path = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    source = manifest_path.read_bytes()
    manifest = yaml.safe_load(source)
    direct = {n: (d if isinstance(d, dict) else {'version': d}) for n, d in manifest['dependencies'].items() if n != 'idf'}

    version: dict[str, str] = {}
    brought: dict[str, set[str]] = {}       # component the manifest does not name -> chips whose build has it
    for lock_path in sorted(locks_dir.glob('*/dependencies.lock')):
        target = lock_path.parent.name
        if target not in manifest['targets']:
            continue
        lock = yaml.safe_load(lock_path.read_text())['dependencies']
        todo = [n for n, d in direct.items() if n not in LEFT_OUT and applies(d, target)]
        seen: set[str] = set()
        while todo:
            name = todo.pop()
            if name in seen or name == 'idf' or name in LEFT_OUT:
                continue
            seen.add(name)
            if name not in lock:
                raise SystemExit(f'pin_components: {name} is not in the official lock for {target}')
            if version.setdefault(name, str(lock[name]['version'])) != str(lock[name]['version']):
                raise SystemExit(f'pin_components: {name} has two versions in the official locks')
            if name not in direct:
                brought.setdefault(name, set()).add(target)
            todo += [d['name'] for d in lock[name].get('dependencies') or [] if applies(d, target)]

    text = source.decode()
    head = text[:text.index('\ndependencies:') + 1]
    lines = [
        '# Written by pin_components.py: the versions of the official package, exact. Do not edit by hand.',
        f'# Made from the manifest with sha256 {hashlib.sha256(source).hexdigest()}',
        'dependencies:',
        f'  idf: "{manifest["dependencies"]["idf"]}"',
    ]
    for name, dep in direct.items():
        if name in LEFT_OUT:
            continue
        if name not in version:
            raise SystemExit(f'pin_components: {name} is in no official lock')
        lines += [f'  {name}:', f'    version: "=={version[name]}"']
        if dep.get('require'):
            lines.append(f'    require: {dep["require"]}')
        if dep.get('rules'):
            lines.append('    rules:')
            lines += [f'      - if: "{r["if"]}"' for r in dep['rules']]
    lines.append('  # Brought along by the ones above. Named here so that their versions are exact too.')
    for name in sorted(brought):
        lines += [f'  {name}:', f'    version: "=={version[name]}"', '    rules:',
                  f'      - if: "target in [{", ".join(sorted(brought[name]))}]"']
    out_path.write_text(head + '\n'.join(lines) + '\n')
    print(f'{len(direct) - len(LEFT_OUT & set(direct))} named, {len(brought)} brought along, {hashlib.sha256(source).hexdigest()}')


if __name__ == '__main__':
    main()
