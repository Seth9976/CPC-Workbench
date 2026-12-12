# Floppy drive recordings

The `35_*.wav` files are from MAME: https://github.com/mamedev/mame/tree/master/samples/floppy
(downloaded 2026-09-28). They are recordings of a real Sony MPF420-1 3.5" drive,
except for `35_seek_2ms.wav`, which MAME built from the others.

MAME is distributed under the GNU General Public License, version 2 (see MAME's
`COPYING`). These recordings are redistributed unmodified under the same license;
its full text is in `COPYING.GPL-2.0` in this directory.

`js/io/disksound.js` plays them (motor start, spin loop and stop, single steps, and
seeks). Its playback logic is modelled on MAME's `src/devices/sound/drivesound.cpp`
by Michael Zapf (BSD-3-Clause), which was read but not copied.

They stand in for the CPC's own 3" drive until there is a recording of one. The same
ten file names (with a different prefix) can replace them.
