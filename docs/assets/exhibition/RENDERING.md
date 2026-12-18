# Reproduce the SYNAPSE stills

The exhibition uses original procedural Blender scenes, not recorded screen
captures. The files do not read a local checkout, a live repository, or gateway
state. The examples are fictional objects based on the separately linked
qualification records in the README.

## Render

Use Blender 4.3.2 for the closest match. The published plates were rendered on Blender 4.3.2.
Run the commands in this directory. Render into a scratch directory if you want
to preserve the committed PNGs untouched.

```sh
mkdir -p plates-rendered
blender -b -t 4 --python-exit-code 7 --python return_hero.py -- plates-rendered/hero.png
blender -b -t 2 --python-exit-code 1 --python transport.py -- plates-rendered/section.png
blender -b -t 2 --python-exit-code 1 --python job-journal.py -- plates-rendered/workflow.png
blender -b -t 2 --python-exit-code 1 --python records.py -- plates-rendered/specimen.png specimen 80
blender -b -t 2 --python-exit-code 1 --python records.py -- plates-rendered/field-record.png field 80
blender -b -t 2 --python-exit-code 1 --python records.py -- plates-rendered/return-dock.png dock 80
```

`section.png` and `workflow.png` are Blender renders with nonvisual metadata removed in this edition. To reproduce the
web-ready workbench and record palette, run the included script with Pillow:

```sh
mkdir -p plates-ready
python optimize-rgb.py plates-ready plates-rendered/{hero,specimen,field-record,return-dock}.png
```

The contact sheet in the art direction note comes from three experimental
renders built by `directions.py`. It is not part of the README image load.

The scene scripts prefer local fonts (Liberation and DejaVu on Linux and
system serif/mono/sans on Windows) and fall back to Blender's built-in type.
Blender version, render devices, font availability, and optimization can affect
the rendered bytes. Keep the composition, dimensions, and text intact when
regenerating. No motion or scripts execute when the README is opened.

[Art direction and sources](DIRECTION.md) · [Back to the README](../../../README.md)

## The onboarding plates

In the same directory, use Blender 4.3.2 to render the static workflow and three-way comparison:

```sh
blender -b -t 4 --python-exit-code 7 --python explain.py -- ./plates-rendered all 100
```

The web-ready plates use RGB PNGs, downsampled where necessary and saved with an optimized palette. Use the Markdown descriptions in the README as the accessible text equivalent. The figures use fictional project data and do not show a live account or actual test results.
